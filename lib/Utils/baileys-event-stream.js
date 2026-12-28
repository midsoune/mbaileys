"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const events_1 = __importDefault(require("events"))
const fs_1 = require("fs")
const promises_1 = require("fs/promises")
const readline_1 = require("readline")
const generics_1 = require("./generics")
const make_mutex_1 = require("./make-mutex")
const logger_1 = require("./logger")

// Field names whose values must never land in a capture file: private
// keys, session secrets and tokens. creds.update carries the whole
// creds object (noiseKey/signedIdentityKey private halves included),
// so it is redacted wholesale unless explicitly opted out below.
// F24: same list as the logger -- the capture file must not keep
// what the log would have redacted (appStateSyncKeys, qr, creds...)
const SENSITIVE_KEY = logger_1.SENSITIVE_KEY
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024

const sanitizeForCapture = (value, seen = new WeakSet()) => {
    if (typeof value === 'bigint') {
        return value.toString()
    }
    if (!value || typeof value !== 'object') {
        if (typeof value === 'function') return undefined
        return typeof value === 'string' ? logger_1.sanitizeLogText(value) : value
    }
    if (value instanceof Date) {
        return value.toISOString()
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        // raw bytes in events are keys/ciphertext; keep only the size
        return { type: 'Buffer', byteLength: value.byteLength }
    }
    if (seen.has(value)) {
        return '[Circular]'
    }
    seen.add(value)
    try {
        if (Array.isArray(value)) {
            return value.map(item => sanitizeForCapture(item, seen))
        }
        const out = {}
        for (const key of Object.keys(value)) {
            out[key] = SENSITIVE_KEY.test(key)
                ? '[redacted]'
                : sanitizeForCapture(value[key], seen)
        }
        return out
    }
    finally {
        seen.delete(value)
    }
}

/**
 * Captures events from a baileys event emitter & stores them in a file
 * @param ev The event emitter to read events from
 * @param filename File to save to
 * @param options { maxBytes, includeSecrets, onError }
 *   Secrets are redacted and the file is rotated (one `.1` generation)
 *   at maxBytes by default; includeSecrets: true opts out of redaction
 *   and writes raw events, private keys included -- only for a local,
 *   short-lived debug capture you delete afterwards.
 */
const captureEventStream = (ev, filename, options = {}) => {
    const maxBytes = options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES
    const includeSecrets = options.includeSecrets === true
    if (includeSecrets) {
        // F22: runtime warning, not just a doc comment -- this writes
        // private keys to disk in plaintext
        process.emitWarning(
            'captureEventStream includeSecrets: true writes raw events (private keys included) to ' + filename,
            { code: 'BAILEYS_EVENT_STREAM_SECRETS' })
    }
    const onError = typeof options.onError === 'function' ? options.onError : () => {}
    const oldEmit = ev.emit
    // write mutex so data is appended in order
    const writeMutex = make_mutex_1.makeMutex()
    let bytesWritten = null // lazy: size of any pre-existing file
    const append = async (content) => {
        if (bytesWritten === null) {
            // F22: refuse a planted symlink and tighten a pre-existing
            // file (mode on append only applies at creation)
            const info = await promises_1.lstat(filename).catch(() => null)
            if (info?.isSymbolicLink()) {
                throw new Error(`Refusing to append event capture through symlink ${filename}`)
            }
            if (info?.isFile()) {
                await promises_1.chmod(filename, 0o600).catch(() => {})
            }
            bytesWritten = info?.size || 0
        }
        if (bytesWritten > 0 && bytesWritten + content.length > maxBytes) {
            // rotate instead of growing without bound; the rotated
            // generation keeps 0600 (it was created that way, but a
            // pre-existing .1 symlink must not be followed by chmod)
            await promises_1.rename(filename, `${filename}.1`).catch(() => {})
            const rotated = await promises_1.lstat(`${filename}.1`).catch(() => null)
            if (rotated?.isFile()) {
                await promises_1.chmod(`${filename}.1`, 0o600).catch(() => {})
            }
            bytesWritten = 0
        }
        await promises_1.writeFile(filename, content, { flag: 'a', mode: 0o600 })
        bytesWritten += content.length
    }
    // monkey patch eventemitter to capture all events
    ev.emit = function (...args) {
        // Capture must never break the emit itself: stringifying used to
        // run first and throw on BigInt/circular data, so the event
        // never reached its listeners at all.
        let content
        try {
            const data = includeSecrets
                ? args[1]
                : (args[0] === 'creds.update' ? { redacted: true } : sanitizeForCapture(args[1]))
            content = JSON.stringify({ timestamp: Date.now(), event: args[0], data }, (key, value) =>
                typeof value === 'bigint' ? value.toString() : value) + '\n'
        }
        catch (error) {
            onError(error)
            content = undefined
        }
        const result = oldEmit.apply(ev, args)
        if (content) {
            writeMutex.mutex(async () => {
                try {
                    await append(content)
                }
                catch (error) {
                    onError(error)
                }
            })
        }
        return result
    }
}

/**
 * Read event file and emit events from there
 * @param filename filename containing event data
 * @param delayIntervalMs delay between each event emit
 */
const readAndEmitEventStream = (filename, delayIntervalMs = 0) => {
    const ev = new events_1.default()
    const fireEvents = async () => {
        // from: https://stackoverflow.com/questions/6156501/read-a-file-one-line-at-a-time-in-node-js
        const fileStream = fs_1.createReadStream(filename)
        const rl = readline_1.createInterface({
            input: fileStream,
            crlfDelay: Infinity
        })
        // Note: we use the crlfDelay option to recognize all instances of CR LF
        // ('\r\n') in input.txt as a single line break.
        for await (const line of rl) {
            if (line) {
                const { event, data } = JSON.parse(line)
                ev.emit(event, data)
                delayIntervalMs && await generics_1.delay(delayIntervalMs)
            }
        }
        fileStream.close()
    }
    return {
        ev,
        task: fireEvents()
    }
}

module.exports = {
  captureEventStream,
  readAndEmitEventStream
}
