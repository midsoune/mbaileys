"use strict"

var __createBinding = (this && this.__createBinding) || (Object.create ? (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    var desc = Object.getOwnPropertyDescriptor(m, k)
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
        desc = { enumerable: true, get: function () { return m[k] } }
    }
    Object.defineProperty(o, k2, desc)
}) : (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    o[k2] = m[k]
}))

var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function (o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v })
}) : function (o, v) {
    o["default"] = v
})

var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod
    var result = {}
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k)
    __setModuleDefault(result, mod)
    return result
}

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const crypto_2 = require("./crypto")
const os_1 = require("os")
const WAProto_1 = require("../../WAProto")
const baileys_version_json_1 = require("../Defaults/baileys-version.json")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const protobuf_1 = require("protobufjs/minimal")

// WAProto's generated decode() calls r.size() for the length prefix; protobufjs Reader has no
// size(), the length is a uint32 varint. Patch the shared Reader class here (generics loads
// before any message decode) so nested messages decode instead of throwing 'r.size is not a function'.
if (!protobuf_1.Reader.prototype.size) {
    protobuf_1.Reader.prototype.size = protobuf_1.Reader.prototype.uint32
}

const PLATFORM_MAP = {
    'aix': 'AIX',
    'darwin': 'Mac OS',
    'win32': 'Windows',
    'android': 'Android',
    'freebsd': 'FreeBSD',
    'openbsd': 'OpenBSD',
    'sunos': 'Solaris',
    'linux': 'Linux',
    'ubuntu': 'Ubuntu',
    'ios': 'iOS',
    'baileys': 'Baileys',
    'chromeos': 'Chrome OS',
    'tizen': 'Tizen',
    'watchos': 'watchOS',
    'wearos': 'Wear OS',
    'harmonyos': 'HarmonyOS',
    'kaios': 'KaiOS',
    'smarttv': 'Smart TV',
    'raspberrypi': 'Raspberry Pi OS',
    'symbian': 'Symbian',
    'blackberry': 'Blackberry OS',
    'windowsphone': 'Windows Phone'
}

const PLATFORM_VERSIONS = {
    'ubuntu': '22.04.4',
    'darwin': '18.5',
    'win32': '10.0.22631',
    'android': '14.0.0',
    'freebsd': '13.2',
    'openbsd': '7.3',
    'sunos': '11',
    'linux': '6.5',
    'ios': '18.2',
    'baileys': '6.5.0',
    'chromeos': '117.0.5938.132',
    'tizen': '6.5',
    'watchos': '10.1',
    'wearos': '4.1',
    'harmonyos': '4.0.0',
    'kaios': '3.1',
    'smarttv': '23.3.1',
    'raspberrypi': '11 (Bullseye)',
    'symbian': '3',
    'blackberry': '10.3.3',
    'windowsphone': '8.1'
}

/**
 * Android companion identity mapping (preserved): Android 13 is the personal
 * WhatsApp identity, Android 14 is WhatsApp Business (SMB). Other Android
 * releases map to the personal identity unless an explicit SMB/business
 * marker is present, so e.g. Android 15/16 never fall through to a malformed
 * WEB-platform payload with an Android device. API levels are accepted too:
 * API 33 = Android 13, API 34 = Android 14, API 35 = Android 15, ...
 * @param value Android release ('13', '14.0') or API level (33, 'api-34')
 * @returns the Android release number, or undefined if none is present
 */
const parseAndroidVersion = (value) => {
    if (value === null || value === undefined) {
        return undefined
    }
    const match = String(value).match(/\d+/)
    if (!match) {
        return undefined
    }
    const parsed = parseInt(match[0], 10)
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return undefined
    }
    // API level -> release (API 28 = Android 9, so release = api - 20)
    return parsed >= 26 ? parsed - 20 : parsed
}

/**
 * Recognises an Android browser tuple in either shape:
 * Browsers.android(...) -> [version, 'Android', ''] and
 * Browsers.custom('android', name, version) -> ['Android', name, version].
 * @param browser browser tuple [os, browser, version]
 * @returns { version, isBusiness } or null for non-Android tuples
 */
const getAndroidBrowserInfo = (browser) => {
    browser = resolveBrowser(browser)
    if (!Array.isArray(browser)) {
        return null
    }
    const slots = [browser[0], browser[1], browser[2]].map(v => v == null ? '' : String(v))
    const [os, name, version] = slots
    const osIsAndroid = /(^|[^a-z])android([^a-z]|$)/i.test(os)
    const nameIsAndroid = name.toLowerCase().includes('android')
    if (!osIsAndroid && !nameIsAndroid) {
        return null
    }
    const androidVersion = nameIsAndroid
        ? (parseAndroidVersion(os) ?? parseAndroidVersion(name) ?? parseAndroidVersion(version))
        : (parseAndroidVersion(os) ?? parseAndroidVersion(version) ?? parseAndroidVersion(name))
    const businessMarker = slots.some(slot => /(^|[^a-z])(smb|smba|business)([^a-z]|$)/i.test(slot))
    return {
        version: androidVersion,
        // Android 14 is the SMB identity; an explicit marker wins over release
        isBusiness: businessMarker || androidVersion === 14
    }
}

/** Recognises an iPhone/iOS browser tuple. */
const getIosBrowserInfo = (browser) => {
    browser = resolveBrowser(browser)
    if (!Array.isArray(browser)) return null
    const slots = [browser[0], browser[1], browser[2]].map(v => v == null ? '' : String(v))
    const joined = slots.join(' ').toLowerCase()
    if (!/(^|[^a-z])(iphone|ios)([^a-z]|$)/.test(joined)) return null
    const version = slots.find(v => /^\d+(\.\d+)*$/.test(v)) || '18.2'
    return { version, isBusiness: /(smbi|business)/.test(joined) }
}

const Browsers = {
    ubuntu: (browser) => {
        return [PLATFORM_MAP['ubuntu'], browser, PLATFORM_VERSIONS['ubuntu']]
    },
    macOS: (browser) => {
        return [PLATFORM_MAP['darwin'], browser, PLATFORM_VERSIONS['darwin']]
    },
    windows: (browser) => {
        return [PLATFORM_MAP['win32'], browser, PLATFORM_VERSIONS['win32']]
    },
    linux: (browser) => {
        return [PLATFORM_MAP['linux'], browser, PLATFORM_VERSIONS['linux']]
    },
    solaris: (browser) => {
        return [PLATFORM_MAP['sunos'], browser, PLATFORM_VERSIONS['sunos']]
    },
    baileys: (browser) => {
        return [PLATFORM_MAP['baileys'], browser, PLATFORM_VERSIONS['baileys']]
    },
    /** Android companion device: isBusiness true/'smba' = SMBA, else personal. */
    android: (isBusiness) => {
        // No 13/14 anymore: just Android, SMBA marker when Business.
        // Legacy inputs: 'smba'/14/true = Business, anything else personal.
        const business = isBusiness === true || isBusiness === 'smba' || String(isBusiness) === '14'
        return ['Android', business ? 'SMBA' : 'Android', '']
    },
    /** Short identity names: 'chrome' | 'android' | 'iphone'. Android follows
     * creds.platform: 'smba'/'smbi' = WhatsApp Business (android(true)),
     * anything else = personal WhatsApp (android(false)). The android()
     * argument is the isBusiness boolean, NOT an Android version; legacy
     * '14'/14 still means Business and '13'/13 personal for old configs. */
    chrome: () => Browsers.ubuntu('Chrome'),
    /** iPhone companion device: [device, os, osVersion]. */
    iphone: (version = '18.2') => ['iPhone', 'iOS', String(version)],
    iOS: (browser) => {
        return [PLATFORM_MAP['ios'], browser, PLATFORM_VERSIONS['ios']]
    },
    kaiOS: (browser) => {
        return [PLATFORM_MAP['kaios'], browser, PLATFORM_VERSIONS['kaios']]
    },
    chromeOS: (browser) => {
        return [PLATFORM_MAP['chromeos'], browser, PLATFORM_VERSIONS['chromeos']]
    },
    appropriate: (browser) => {
        const platform = os_1.platform()
        const platformName = PLATFORM_MAP[platform] || 'Unknown OS'
        return [platformName, browser, PLATFORM_VERSIONS[platform] || 'latest']
    },
    custom: (platform, browser, version) => {
        const platformName = PLATFORM_MAP[platform.toLowerCase()] || platform
        return [platformName, browser, version || PLATFORM_VERSIONS[platform] || 'latest']
    }
}

/** Resolve a short identity name ('chrome' | 'android' | 'iphone') to its browser
 * tuple. Tuples pass through unchanged. Fallback: a missing identity or a
 * name that is not one of the three resolves to Chrome, so a connection
 * without a chosen identity still opens as Chrome instead of failing. */
const resolveBrowser = (browser, platform, isBusiness) => {
    if (Array.isArray(browser)) {
        return browser
    }
    const name = typeof browser === 'string' ? browser.trim().toLowerCase() : ''
    if (name === 'android' || name === 'wa' || name === 'wab' || name === 'whatsapp' || name === 'wa-business') {
        return Browsers.android(isBusiness !== undefined ? isBusiness : platform === 'smba' || platform === 'smbi')
    }
    if (name === 'iphone' || name === 'ios') {
        return Browsers.iphone()
    }
    return Browsers.chrome()
}

const isByteArray = (value) => {
    return Array.isArray(value) && value.every(v => Number.isInteger(v) && v >= 0 && v <= 255)
}

/** Strict base64/base64url decode; returns null instead of silently dropping invalid characters. */
const decodeBase64Strict = (value) => {
    if (typeof value !== 'string') {
        return null
    }
    if (value === '') {
        return Buffer.alloc(0)
    }
    const compact = value.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) || compact.replace(/=+$/, '').length % 4 === 1) {
        return null
    }
    const unpadded = compact.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
    const decoded = Buffer.from(unpadded + '='.repeat((4 - unpadded.length % 4) % 4), 'base64')
    return decoded.toString('base64').replace(/=+$/, '') === unpadded ? decoded : null
}

/**
 * Legacy numeric-key byte objects ({"0":1,"1":2}) only revive as a Buffer when
 * the keys are exactly the contiguous indexes 0..n-1 and every value is a
 * byte. Normal data such as {0: 300}, {2024: 5} or {1: 10, 3: 20} is left
 * untouched instead of being truncated into a Buffer.
 */
const numericKeyBuffer = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null
    }
    const keys = Object.keys(value)
    if (keys.length === 0) {
        return null
    }
    const bytes = new Array(keys.length)
    for (let i = 0; i < keys.length; i++) {
        const byte = value[String(i)]
        if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
            return null
        }
        bytes[i] = byte
    }
    return Buffer.from(bytes)
}

const BufferJSON = {
    // A plain function (not an arrow) so `this` is the holder object: Buffer's
    // toJSON() runs before the replacer, so the value seen here for a Buffer
    // is already { type: 'Buffer', data: [...] } and only the holder still
    // has the real Buffer. A normal object that merely looks like
    // { type: 'Buffer', data: ... } is preserved as-is.
    replacer: function (k, value) {
        const original = this?.[k]
        const raw = (Buffer.isBuffer(original) || original instanceof Uint8Array) ? original : value
        if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
            return {
                type: 'Buffer',
                data: Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('base64')
            }
        }
        return value
    },
    reviver: (_, value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
            return value
        }
        if (value.type === 'Buffer' || value.buffer === true) {
            // Only the exact serialized shapes revive; an object carrying
            // extra fields is normal data and must not lose them.
            const allowed = value.type === 'Buffer' ? ['type', 'data'] : ['buffer', 'data', 'value']
            if (!Object.keys(value).every(key => allowed.includes(key))) {
                return value
            }
            const data = value.data !== undefined ? value.data : value.value
            if (typeof data === 'string') {
                return decodeBase64Strict(data) ?? value
            }
            if (isByteArray(data)) {
                return Buffer.from(data)
            }
            return numericKeyBuffer(data) ?? value
        }
        return numericKeyBuffer(value) ?? value
    }
}

const getPlatformId = (browser) => {
    const name = String(browser ?? '').toUpperCase()
    const platformType = WAProto_1.proto.DeviceProps.PlatformType[name]
    if (platformType !== undefined) {
        return platformType.toString()
    }

    // 'ANDROID' is not in the PlatformType enum — map to ANDROID_PHONE
    if (name.includes('ANDROID')) {
        const androidPhone = WAProto_1.proto.DeviceProps.PlatformType['ANDROID_PHONE']
        if (androidPhone !== undefined) {
            return androidPhone.toString()
        }
    }

    return '1' // Chrome
}

/**
 * Checks if the browser tuple represents an Android companion device.
 * @param browser - Browser tuple [os, platform, version]
 * @returns True if platform is 'Android' (case-insensitive)
 */
const isAndroidBrowser = (browser) => {
    return String(resolveBrowser(browser)?.[1] ?? '').toUpperCase() === 'ANDROID'
}

const isIosBrowser = (browser) => !!getIosBrowserInfo(browser)

const getKeyAuthor = (key, meId = 'me') => {
    return (key?.fromMe ? meId : key?.participantAlt || key?.participant || key?.remoteJidAlt || key?.remoteJid) || ''
}

const isStringNullOrEmpty = (value) => {
    return value == null || value === ''
}

const writeRandomPadMax16 = (msg) => {
    const pad = crypto_1.randomBytes(1)
    const padLength = (pad[0] & 0x0f) + 1

    return Buffer.concat([msg, Buffer.alloc(padLength, padLength)])
}

const unpadRandomMax16 = (e) => {
    const t = new Uint8Array(e)
    if (0 === t.length) {
        throw new Error('unpadPkcs7 given empty bytes')
    }
    var r = t[t.length - 1]
    if (r === 0 || r > 16 || r > t.length || t.slice(t.length-r).some(v=>v!==r)) {
        throw new Error('unpad invalid padding')
    }
    if (r > t.length) {
        throw new Error(`unpad given ${t.length} bytes, but pad is ${r}`)
    }
    return new Uint8Array(t.buffer, t.byteOffset, t.length - r)
}

const encodeWAMessage = (message) => {
    return writeRandomPadMax16(WAProto_1.proto.Message.encode(message).finish())
}

const encodeNewsletterMessage = (message) => {
    return WAProto_1.proto.Message.encode(message).finish()
}

/**
 * The message carries a `conversation` text. A protobufjs `proto.Message` instance answers `""` for an unset
 * `conversation` (prototype default), so `message.conversation != null` is true for every decoded/created message.
 */
const hasConversation = (message) => Boolean(message && Object.prototype.hasOwnProperty.call(message, 'conversation') && message.conversation != null)

const generateRegistrationId = () => {
    // Uint16Array.from(bytes)[0] only kept the first byte, so ids never went above 255
    return crypto_1.randomBytes(2).readUInt16BE(0) & 16383
}

const encodeBigEndian = (e, t = 4) => {
    let r = e
    const a = new Uint8Array(t)
    for (let i = t - 1; i >= 0; i--) {
        a[i] = 255 & r
        r >>>= 8
    }
    return a
}

// Long values that round-tripped through JSON (store/cache) lose their
// toNumber() method and arrive as { low, high, unsigned } — recombine both
// halves instead of returning low alone, which truncated e.g. ms timestamps
// into negative numbers (original PR #3338).
const toNumber = (t) => {
    if (typeof t === 'object' && t) {
        if ('toNumber' in t) return t.toNumber()
        if (typeof t.low === 'number') return (t.high || 0) * 4294967296 + (t.low >>> 0)
        return 0
    }
    return t || 0
}

/** unix timestamp of a date in seconds */
const unixTimestampSeconds = (date = new Date()) => Math.floor(date.getTime() / 1000)

const debouncedTimeout = (intervalMs = 1000, task) => {
    let timeout
    return {
        start: (newIntervalMs, newTask) => {
            task = newTask || task
            intervalMs = newIntervalMs || intervalMs
            timeout && clearTimeout(timeout)
            timeout = setTimeout(() => task?.(), intervalMs)
        },
        cancel: () => {
            timeout && clearTimeout(timeout)
            timeout = undefined
        },
        setTask: (newTask) => task = newTask,
        setInterval: (newInterval) => intervalMs = newInterval
    }
}

const delay = (ms) => {
    return delayCancellable(ms).delay
}

const delayCancellable = (ms) => {
    const stack = new Error().stack
    let timeout
    let rejectDelay
    let settled = false
    const delay = new Promise((resolve, _reject) => {
        rejectDelay = _reject
        const numeric = Number(ms)
        // NaN/negative/Infinity would warn or overflow setTimeout into ~1ms
        const wait = Number.isFinite(numeric) ? Math.min(Math.max(numeric, 0), 2147483647) : 0
        timeout = setTimeout(() => {
            settled = true
            resolve()
        }, wait)
    })
    // A cancelled delay nobody awaits must not surface as an unhandled
    // rejection; awaiters of `delay` still see the rejection.
    delay.catch(() => {})
    const cancel = () => {
        if (settled) {
            return
        }
        settled = true
        clearTimeout(timeout)
        rejectDelay(new boom_1.Boom('Cancelled', {
            statusCode: 500,
            data: {
                stack
            }
        }))
    }
    return { delay, cancel }
}

/**
 * Runs an executor with an optional timeout. A non-positive, NaN or infinite
 * `ms` means no timeout (existing callers rely on 0/undefined for that).
 * A synchronous throw or a rejected promise returned by an async executor
 * rejects promptly instead of hanging until the timeout or escaping as an
 * unhandled rejection; late settle attempts after a timeout are ignored
 * but still handled.
 */
async function promiseTimeout(ms, promise) {
    if (typeof promise !== 'function') {
        throw new TypeError('promiseTimeout requires an executor function')
    }
    const stack = new Error().stack
    return new Promise((resolve, reject) => {
        let settled = false
        let timeout
        const settle = (fn, value) => {
            if (settled) {
                return
            }
            settled = true
            if (timeout) {
                clearTimeout(timeout)
            }
            fn(value)
        }
        const resolveOnce = (value) => settle(resolve, value)
        const rejectOnce = (err) => settle(reject, err)
        const wait = Number(ms)
        if (Number.isFinite(wait) && wait > 0) {
            timeout = setTimeout(() => rejectOnce(new boom_1.Boom('Timed Out', {
                statusCode: Types_1.DisconnectReason.timedOut,
                data: {
                    stack
                }
            })), Math.min(wait, 2147483647))
        }
        try {
            const result = promise(resolveOnce, rejectOnce)
            if (result && typeof result.then === 'function') {
                result.then(undefined, rejectOnce)
            }
        }
        catch (err) {
            rejectOnce(err)
        }
    })
}

const generateMessageID = (userId, sendAs) => {
    const hex = (n) => crypto_1.randomBytes(Math.ceil(n / 2)).toString('hex').toUpperCase().slice(0, n)
    // ID shape per sendAs, matching getDevice(): iPhone 3A+18, Web/PC 3E+20,
    // Android 32 hex, Baileys AC...ME2 (default).
    if (sendAs === 'iphone' || sendAs === 'ios') return '3A' + hex(18)
    if (sendAs === 'web' || sendAs === 'pc' || sendAs === 'chrome') return '3E' + hex(20)
    if (sendAs === 'android') return '4' + hex(31)
    const data = Buffer.alloc(8 + 20 + 16)
    data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)))
    if (userId) {
        const id = WABinary_1.jidDecode(userId)
        if (id?.user) {
            const user = String(id.user).slice(0, 15)
            data.write(user, 8)
            data.write('@c.us', 8 + user.length)
        }
    }
    const random = crypto_1.randomBytes(20)
    random.copy(data, 28)
    const sha = "AC" || asciiDecode([77, 73, 68, 79])
    const hash = crypto_1.createHash('sha256').update(data).digest()
    return sha + hash.toString('hex').toUpperCase().substring(0, 23) + "ME2"
}

// code is inspired by whatsmeow
const generateParticipantHashV2 = (participants) => {
    participants = [...participants].sort()
    const sha256Hash = crypto_2.sha256(Buffer.from(participants.join(''))).toString('base64')
    return '2:' + sha256Hash.slice(0, 6)
};

function bindWaitForEvent(ev, event) {
    return async (check, timeoutMs) => {
        if (!ev || typeof ev.on !== 'function' || typeof ev.off !== 'function') {
            throw new TypeError('bindWaitForEvent requires an event emitter')
        }
        if (typeof check !== 'function') {
            throw new TypeError('bindWaitForEvent requires a check function')
        }
        if (!event || typeof event !== 'string') {
            throw new TypeError('bindWaitForEvent requires an event name')
        }
        let listener
        let closeListener
        let done = false
        try {
            await promiseTimeout(timeoutMs, (resolve, reject) => {
                const resolveOnce = () => {
                    if (!done) {
                        done = true
                        resolve()
                    }
                }
                const rejectOnce = (err) => {
                    if (!done) {
                        done = true
                        reject(err)
                    }
                }
                const rejectClosed = (update) => rejectOnce(update?.lastDisconnect?.error
                    || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                listener = async (update) => {
                    if (done) {
                        return
                    }
                    let matched
                    try {
                        matched = await check(update)
                    }
                    catch (err) {
                        // a throwing check rejects the wait instead of
                        // hanging it and escaping as an unhandled rejection
                        rejectOnce(err)
                        return
                    }
                    if (done) {
                        return
                    }
                    if (matched) {
                        resolveOnce()
                    }
                    else if (event === 'connection.update' && update?.connection === 'close') {
                        // waiting on connection.update itself: check gets
                        // first say (waiting for 'close' resolves), an
                        // unmatched close still rejects instead of hanging
                        rejectClosed(update)
                    }
                }
                ev.on(event, listener)
                if (event !== 'connection.update') {
                    closeListener = (update) => {
                        if (update?.connection === 'close') {
                            rejectClosed(update)
                        }
                    }
                    ev.on('connection.update', closeListener)
                }
            })
        }
        finally {
            done = true
            if (listener) {
                try { ev.off(event, listener) } catch {}
            }
            if (closeListener) {
                try { ev.off('connection.update', closeListener) } catch {}
            }
        }
    }
}

const bindWaitForConnectionUpdate = (ev) => {
    return bindWaitForEvent(ev, 'connection.update')
}

const printQRIfNecessaryListener = (ev, logger) => {
    let warnedAboutTerminalQR = false
    ev.on('connection.update', async ({ qr }) => {
        if (qr) {
            const QR = await Promise.resolve().then(() => __importStar(require('qrcode-terminal'))).then(m => m.default || m)
                .catch(error => {
                    if (!warnedAboutTerminalQR) {
                        warnedAboutTerminalQR = true
                        const missingDependency = error.code === 'MODULE_NOT_FOUND' &&
                            error.message.includes("'qrcode-terminal'")
                        const message = missingDependency
                            ? 'Terminal QR output requires the optional qrcode-terminal dependency. Install it with "npm install qrcode-terminal".'
                            : `Failed to load qrcode-terminal for terminal QR output: ${error.message}`
                        logger?.error?.({ err: error }, message)
                        process.emitWarning(message, { code: 'BAILEYS_QR_TERMINAL' })
                    }
                    return null
                })
            QR?.generate(qr, { small: true })
        }
    })
}

/**
 * utility that fetches latest baileys version from the master branch.
 * Use to ensure your WA connection is always on the latest version
 */

const VERSION_FETCH_TIMEOUT_MS = 10_000

/**
 * F23: read a fetch Response body with a hard byte cap. response.json()
 * / response.text() buffer without limit, so one hostile or broken
 * server response is a memory DoS. Streams and cancels past the cap;
 * a declared Content-Length over the cap fails before reading.
 */
const readResponseTextBounded = async (response, maxBytes = 5 * 1024 * 1024) => {
    const declared = Number(response?.headers?.get?.('content-length'))
    if (Number.isFinite(declared) && declared > maxBytes) {
        try { await response.body?.cancel?.() } catch { }
        throw new boom_1.Boom(`HTTP response exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
    }
    if (!response?.body || typeof response.body.getReader !== 'function') {
        const text = await response.text()
        if (Buffer.byteLength(text) > maxBytes) {
            throw new boom_1.Boom(`HTTP response exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        return text
    }
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > maxBytes) {
                try { await reader.cancel() } catch { }
                throw new boom_1.Boom(`HTTP response exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
            }
            chunks.push(Buffer.from(value))
        }
    }
    finally {
        try { reader.releaseLock() } catch { }
    }
    return Buffer.concat(chunks).toString('utf-8')
}

const fetchLatestBaileysVersion = async (options = {}) => {
    const URL = 'https://raw.githubusercontent.com/midsoune/mbaileys/main/lib/Defaults/baileys-version.json'
    try {
        const result = await fetch(URL, {
            ...options,
            method: 'GET',
            signal: options.signal ?? AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS)
        })
        if (!result.ok) throw new Error(`version fetch ${result.status}`)
        const json = JSON.parse(await readResponseTextBounded(result, 1024 * 1024))
        if (!Array.isArray(json.version) || json.version.length < 3) throw new Error('invalid version payload')
        return {
            version: json.version,
            isLatest: true
        }
    }
    catch (error) {
        return {
            version: baileys_version_json_1.version,
            isLatest: false,
            error
        }
    }
}

/**
 * A utility that fetches the latest web version of whatsapp.
 * Use to ensure your WA connection is always on the latest version
 */
const fetchLatestWaWebVersion = async (options = {}) => {
    try {
        // Absolute minimal headers required to bypass anti-bot detection
        const defaultHeaders = {
            'sec-fetch-site': 'none',
            'user-agent':
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }

        const headers = { ...defaultHeaders, ...options.headers }

        const response = await fetch('https://web.whatsapp.com/sw.js', {
            ...options,
            method: 'GET',
            headers,
            signal: options.signal ?? AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS)
        })

        if (!response.ok) {
            throw new boom_1.Boom(`Failed to fetch sw.js: ${response.statusText}`, { statusCode: response.status })
        }

        const data = await readResponseTextBounded(response, 5 * 1024 * 1024)

        const regex = /\\?"client_revision\\?":\s*(\d+)/
        const match = data.match(regex)

        if (!match?.[1]) {
            return {
                version: baileys_version_json_1.version,
                isLatest: false,
                error: {
                    message: 'Could not find client revision in the fetched content'
                }
            }
        }

        const clientRevision = match[1]

        return {
            version: [2, 3000, +clientRevision],
            isLatest: true
        }
    } catch (error) {
        return {
            version: baileys_version_json_1.version,
            isLatest: false,
            error
        }
    }
}

/**
 * Equivalent of the WhatsApp Web "Click here to update" banner check:
 * the web client polls its service worker (sw.js); when a new
 * client_revision is served, the banner appears and clicking it reloads
 * the page onto the new client. Here we only check: fetch the latest
 * WA Web version and compare it with the current one.
 * Never throws; network/parse failures return updateAvailable: false
 * with the error attached.
 */
const checkForWaWebUpdate = async (currentVersionOrOptions, maybeOptions = {}) => {
    const options = Array.isArray(currentVersionOrOptions)
        ? { ...maybeOptions, currentVersion: currentVersionOrOptions }
        : { ...(currentVersionOrOptions || {}) }
    const { currentVersion, ...fetchOptions } = options
    const current = Array.isArray(currentVersion) && currentVersion.length >= 3
        ? currentVersion
        : baileys_version_json_1.version
    const latest = await fetchLatestWaWebVersion(fetchOptions)
    if (!latest.isLatest || latest.error) {
        return {
            updateAvailable: false,
            currentVersion: current,
            latestVersion: latest.version,
            isLatest: false,
            error: latest.error
        }
    }
    const cmp = (a, b) => {
        for (let i = 0; i < 3; i++) {
            if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0)
        }
        return 0
    }
    const updateAvailable = cmp(latest.version, current) > 0
    return {
        updateAvailable,
        currentVersion: current,
        latestVersion: latest.version,
        isLatest: !updateAvailable
    }
}

/** unique message tag prefix for MD clients */
const generateMdTagPrefix = () => {
    const bytes = crypto_1.randomBytes(4)
    return `${bytes.readUInt16BE()}.${bytes.readUInt16BE(2)}-`
}

const STATUS_MAP = {
    'sender': WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK,
    // delivery receipt from a recipient not active in the chat (we send it too when !sendActiveReceipts)
    'inactive': WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK,
    'played': WAProto_1.proto.WebMessageInfo.Status.PLAYED,
    'read': WAProto_1.proto.WebMessageInfo.Status.READ,
    'read-self': WAProto_1.proto.WebMessageInfo.Status.READ
}

/**
 * Given a type of receipt, returns what the new status of the message should be
 * @param type type from receipt
 */
const getStatusFromReceiptType = (type) => {
    const status = STATUS_MAP[type]
    if (typeof type === 'undefined') {
        return WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK
    }
    return status
}

/**
 * Maps a `<stream:error>` node to a Baileys `DisconnectReason`, following WhatsApp Web
 * (`WAWebHandleStreamError`). The checks run in this order:
 * 1. a `<conflict>` child, wherever it is among the children: 440 (`connectionReplaced`).
 *    FORK ADAPTATION (user rule): upstream maps any non-`replaced` conflict to 401
 *    (`loggedOut`); the fork keeps 440 for every conflict type, so a removed device
 *    stops reconnecting WITHOUT wiping credentials. Do NOT map a conflict to 401 here.
 * 2. the `code` attribute, passed through as-is — including 516.
 *    FORK ADAPTATION (user rule): upstream maps 516 to 401 (`loggedOut`); the fork
 *    keeps 516 as 516 (reconnect-only). Do NOT re-add the 516 -> 401 mapping.
 * 3. no `code` and no `<conflict>`: 408 (`connectionLost`). WA Web only closes the
 *    socket and reconnects; the credentials are fine.
 * @param node the `<stream:error>` node
 */
const getErrorCodeFromStreamError = (node) => {
    const conflictNode = WABinary_1.getBinaryNodeChild(node, 'conflict')
    const [firstChild] = WABinary_1.getAllBinaryNodeChildren(node)
    const reasonNode = conflictNode || firstChild
    let reason = reasonNode?.tag || 'unknown'
    let statusCode
    if (conflictNode) {
        statusCode = Types_1.DisconnectReason.connectionReplaced
    }
    else if (node.attrs.code) {
        statusCode = +node.attrs.code
    }
    else {
        statusCode = Types_1.DisconnectReason.connectionLost
    }
    if (statusCode === Types_1.DisconnectReason.restartRequired) {
        reason = 'restart required'
    }
    return {
        reason,
        statusCode
    }
}

const getCallStatusFromNode = ({ tag, attrs }) => {
    let status
    switch (tag) {
        case 'offer':
        case 'offer_notice':
            status = 'offer'
            break
        case 'terminate':
            if (attrs.reason === 'timeout') {
                status = 'timeout'
            }
            else {
                //fired when accepted/rejected/timeout/caller hangs up
                status = 'terminate'
            }
            break
        case 'reject':
            status = 'reject'
            break
        case 'accept':
            status = 'accept'
            break
        case 'preaccept':
            status = 'preaccept'
            break
        case 'transport':
            status = 'transport'
            break
        case 'relaylatency':
            status = 'relaylatency'
            break
        case 'group_update':
            status = 'group_update'
            break
        case 'reminder':
            status = 'reminder'
            break
        case 'heartbeat':
            status = 'heartbeat'
            break
        case 'mute_v2':
            status = 'mute_v2'
            break
        case 'enc_rekey':
            status = 'enc_rekey'
            break
        case 'video':
            status = 'video'
            break
        case 'relay':
            status = 'relay'
            break
        case 'user_action':
            status = attrs.action === 'raise_hand' ? 'raise_hand' : 'user_action'
            break
        case 'screen_share':
            status = 'screen_share'
            break
        case 'duration':
            status = 'duration'
            break
        default:
            status = 'ringing'
            break
    }
    return status
}

// Call signaling shapes from WA Web capture (2026-12-24). Signaling only:
// accepting/muting/reporting duration does not carry VoIP audio.
const callDurationAttrs = ({ durationMs, audioDurationMs } = {}) => {
    const attrs = {}
    const duration = durationMs ?? audioDurationMs
    const audioDuration = audioDurationMs ?? durationMs
    if (duration !== undefined) attrs.duration = String(Math.max(0, Math.round(duration)))
    if (audioDuration !== undefined) attrs.audio_duration = String(Math.max(0, Math.round(audioDuration)))
    return attrs
}

const buildAcceptCallNode = (callId, creator, { audioRates = [16000], medium = 2, keygen = 2 } = {}) => ({
    tag: 'accept',
    attrs: { 'call-id': callId, 'call-creator': creator },
    content: [
        ...audioRates.map(rate => ({ tag: 'audio', attrs: { enc: 'opus', rate: String(rate) } })),
        { tag: 'net', attrs: { medium: String(medium) } },
        { tag: 'encopt', attrs: { keygen: String(keygen) } }
    ]
})

const buildMuteCallNode = (callId, creator, muted = true) => ({
    tag: 'mute_v2',
    attrs: { 'call-id': callId, 'call-creator': creator, 'mute-state': muted ? '1' : '0' }
})

const buildTerminateCallNode = (callId, creator, { reason, durationMs, audioDurationMs } = {}) => ({
    tag: 'terminate',
    attrs: {
        'call-id': callId,
        'call-creator': creator,
        ...(reason !== undefined ? { reason } : {}),
        ...callDurationAttrs({ durationMs, audioDurationMs })
    }
})

const buildCallDurationNode = (callId, creator, peer, { durationMs, audioDurationMs, type = '1x1' } = {}) => {
    const durations = callDurationAttrs({ durationMs, audioDurationMs })
    return {
        tag: 'duration',
        attrs: {
            'call-id': callId,
            'call-creator': creator,
            peer,
            type,
            ...(durations.audio_duration !== undefined ? { audio_duration: durations.audio_duration } : {})
        }
    }
}

const parseCallSignalingDetails = (node) => {
    const attrs = node?.attrs || {}
    const details = {}
    if (node?.tag === 'mute_v2' && attrs['mute-state'] !== undefined) {
        details.muteState = Number(attrs['mute-state'])
        details.muted = attrs['mute-state'] === '1'
    }
    if (attrs.duration !== undefined) details.durationMs = Number(attrs.duration)
    if (attrs.audio_duration !== undefined) details.audioDurationMs = Number(attrs.audio_duration)
    if (node?.tag === 'duration') {
        if (attrs.peer) details.peer = attrs.peer
        if (attrs.type) details.callType = attrs.type
    }
    if (node?.tag === 'accept' && Array.isArray(node.content)) {
        const audioRates = node.content.filter(child => child.tag === 'audio').map(child => Number(child.attrs?.rate)).filter(Number.isFinite)
        if (audioRates.length) details.audioRates = audioRates
        const net = node.content.find(child => child.tag === 'net')
        if (net?.attrs?.medium !== undefined) details.medium = Number(net.attrs.medium)
        const encopt = node.content.find(child => child.tag === 'encopt')
        if (encopt?.attrs?.keygen !== undefined) details.keygen = Number(encopt.attrs.keygen)
    }
    return details
}

const getCodeFromWSError = (error) => {
    let statusCode = 500
    if (error?.message?.includes('Unexpected server response: ')) {
        const code = +(error?.message.slice('Unexpected server response: '.length))
        if (!Number.isNaN(code) && code >= 400) {
            statusCode = code
        }
    }
    else if (error?.code?.startsWith('E') || error?.message?.includes('time out')) {
        statusCode = 408
    }
    return statusCode
}

/**
 * Is the given platform WA business
 * @param platform AuthenticationCreds.platform
 */
const isWABusinessPlatform = (platform) => {
    return platform === 'smbi' || platform === 'smba'
}

function trimUndefined(obj) {
    for (const key in obj) {
        if (typeof obj[key] === 'undefined') {
            delete obj[key]
        }
    }
    return obj
}

function bytesToCrockford(buffer) {
    let value = 0
    let bitCount = 0
    const crockford = []
    for (const element of buffer) {
        value = (value << 8) | (element & 0xff)
        bitCount += 8
        while (bitCount >= 5) {
            crockford.push('123456789ABCDEFGHJKLMNPQRSTVWXYZ'.charAt((value >>> (bitCount - 5)) & 31))
            bitCount -= 5
        }
    }
    if (bitCount > 0) {
        crockford.push('123456789ABCDEFGHJKLMNPQRSTVWXYZ'.charAt((value << (5 - bitCount)) & 31))
    }
    return crockford.join('')
}

const toUnicodeEscape = (text) => {
    return text.split("").map(char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("")
}

const fromUnicodeEscape = (escapedText) => {
    return escapedText.replace(/\\u[\dA-Fa-f]{4}/g, match => String.fromCharCode(parseInt(match.slice(2), 16)))
}

const asciiEncode = (text) => {
    var encoded = text.split("").map(c => c.charCodeAt(0))
    return encoded
}

const asciiDecode = (...codes) => {
    var codeArray = Array.isArray(codes[0]) ? codes[0] : codes
    return codeArray.map(c => String.fromCharCode(c)).join("")
}

/**
 * Schedule an async function on the microtask queue.
 *
 * Catches synchronous throws and promise rejections from the function.
 * When the logger supplies an `error` method, reports failures there with
 * the supplied context.
 *
 * @param work the async work to run detached
 * @param logger child logger to use for error reporting
 * @param context structured context attached to the log entry (operation
 *                name, ids, etc.) so operators can correlate the failure
 *                with the call site
 */
const runDetached = (work, logger, context = {}) => {
    // Schedule `work()` on a microtask rather than calling it inline. An
    // `async` function still runs its synchronous prologue (variable
    // initialization, the first chunk before any await) in the caller's
    // tick when invoked directly, which defeats the "detached" name: a
    // caller firing many runDetached calls in a hot loop would still feel
    // the prologue cost on its own clock. Scheduling via
    // `Promise.resolve().then(work)` defers the entire body — sync
    // prologue included — to the microtask queue, and additionally folds
    // synchronous throws from `work` into the same rejection-handling
    // path as async rejections (the `.catch` below handles both
    // uniformly, so the previous try/catch around the synchronous call
    // is no longer needed).
    //
    // `err` goes LAST in the log spread so a caller-supplied `context.err`
    // can't shadow the actual exception in the structured log.
    Promise.resolve()
        .then(work)
        .catch((err) => {
        try { logger?.error?.({ ...context, err }, 'runDetached: detached work rejected') } catch {}
    })
}

module.exports = {
    Browsers,
    resolveBrowser,
    BufferJSON,
    parseAndroidVersion,
    getAndroidBrowserInfo,
    getIosBrowserInfo,
    getPlatformId,
    isAndroidBrowser,
    isIosBrowser,
    getKeyAuthor,
    isStringNullOrEmpty,
    writeRandomPadMax16,
    unpadRandomMax16,
    encodeWAMessage,
    encodeNewsletterMessage,
    hasConversation,
    generateRegistrationId,
    encodeBigEndian,
    toNumber,
    unixTimestampSeconds,
    debouncedTimeout,
    delay,
    delayCancellable,
    promiseTimeout,
    generateMessageID,
    generateParticipantHashV2,
    bindWaitForEvent,
    bindWaitForConnectionUpdate,
    printQRIfNecessaryListener,
    readResponseTextBounded,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    checkForWaWebUpdate,
    generateMdTagPrefix,
    getStatusFromReceiptType,
    getErrorCodeFromStreamError,
    runDetached,
    getCallStatusFromNode,
    buildAcceptCallNode,
    buildMuteCallNode,
    buildTerminateCallNode,
    buildCallDurationNode,
    parseCallSignalingDetails,
    getCodeFromWSError,
    isWABusinessPlatform,
    trimUndefined,
    bytesToCrockford,
    toUnicodeEscape,
    fromUnicodeEscape,
    asciiEncode,
    asciiDecode
}