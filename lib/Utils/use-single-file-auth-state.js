"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const auth_encryption_1 = require("./auth-encryption")
const generics_1 = require("./generics")

// useless key map only there to maintain backwards compatibility
// do not use in your own systems please
const KEY_MAP = {
    'pre-key': 'preKeys',
    'session': 'sessions',
    'sender-key': 'senderKeys',
    'app-state-sync-key': 'appStateSyncKeys',
    'app-state-sync-version': 'appStateVersions',
    'sender-key-memory': 'senderKeyMemory'
}

/**
 * @deprecated use multi file auth state instead please
 * stores the full authentication state in a single JSON file
 *
 * DO NOT USE IN A PROD ENVIRONMENT, only meant to serve as an example
 * */
const useSingleFileAuthState = (filename, logger, options) => {
    // logger may be omitted and options passed in its place
    if (logger && typeof logger === 'object' && !logger.trace && !logger.debug) {
        options = logger
        logger = undefined
    }
    const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(options)
    // require fs here so that in case "fs" is not available -- the app does not crash
    const { readFileSync, existsSync, renameSync, unlinkSync, mkdirSync, chmodSync, lstatSync, openSync, writeSync, fsyncSync, closeSync } = require('fs')
    const { randomBytes } = require('crypto')
    const { dirname, join, basename } = require('path')
    let creds
    let keys = {}
    // Types added after KEY_MAP was frozen (lid-mapping, tctoken,
    // message-secret, baileys-message-security, ...) used to map to
    // undefined, so they all collided in keys[undefined] and overwrote
    // each other. Unknown types now store under their own name; the legacy
    // mapped names stay for backwards compatibility with existing files.
    const keyForType = (type) => KEY_MAP[type] || type
    // clone across the boundary like the serializing stores do: handing
    // out (or keeping) live references lets callers mutate stored state
    // without a set(), and a later set() mutate what a caller still holds
    const cloneValue = (value) => value === null || value === undefined || typeof value !== 'object'
        ? value
        : JSON.parse(JSON.stringify(value, generics_1.BufferJSON.replacer), generics_1.BufferJSON.reviver)
    // save the authentication state to a file: atomic tmp+rename so a crash
    // mid-write cannot truncate the only copy of the identity, and 0600
    // because the file holds private keys
    const saveState = () => {
        logger && logger.trace('saving auth state')
        const dir = dirname(filename)
        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true, mode: 0o700 })
        }
        // F22: a planted symlink at the target must not redirect the
        // creds write (rename would replace the link itself, but then
        // the real file the user pointed at silently stops updating)
        try {
            if (lstatSync(filename).isSymbolicLink()) {
                throw new Error(`Refusing to write auth state through symlink ${filename}`)
            }
        } catch (err) {
            if (err?.code !== 'ENOENT') throw err
        }
        const tmpFile = join(dir, `.${basename(filename)}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
        try {
            const payload = encryptionKey
                ? auth_encryption_1.encryptAuthValue({ creds, keys }, 'single-file-auth-state', encryptionKey, generics_1.BufferJSON.replacer)
                : { creds, keys }
            // 'wx': never follow a pre-planted symlink at the tmp path;
            // fsync before rename so a crash cannot leave an empty file
            const fd = openSync(tmpFile, 'wx', 0o600)
            try {
                writeSync(fd, JSON.stringify(payload, generics_1.BufferJSON.replacer, 2))
                fsyncSync(fd)
            } finally {
                closeSync(fd)
            }
            renameSync(tmpFile, filename)
            try { chmodSync(filename, 0o600) } catch {}
        } catch (err) {
            try { unlinkSync(tmpFile) } catch {}
            throw err
        }
    }
    if (existsSync(filename)) {
        // corrupt JSON throws here on purpose: silently starting fresh
        // would overwrite the real identity on the next save
        const parsed = JSON.parse(readFileSync(filename, { encoding: 'utf-8' }), generics_1.BufferJSON.reviver)
        const wasEncrypted = auth_encryption_1.isEncryptedAuthValue(parsed)
        const result = auth_encryption_1.decryptAuthValue(parsed, 'single-file-auth-state', encryptionKey, generics_1.BufferJSON.reviver)
        // F16: null/123/[] file content is corruption, not a fresh start
        if (!auth_encryption_1.isPlainAuthObject(result)) {
            throw new Error(`Auth state file ${filename} is corrupt (not an object); refusing to silently generate a new identity over it`)
        }
        creds = auth_encryption_1.assertValidCreds(result.creds, filename)
        if (result.keys !== undefined && !auth_encryption_1.isPlainAuthObject(result.keys)) {
            throw new Error(`Auth state file ${filename} is corrupt (keys is not an object); refusing to silently drop stored keys`)
        }
        keys = result.keys || {}
        if (encryptionKey && !wasEncrypted) {
            saveState() // F3 migration: rewrite plaintext encrypted now
        }
    }
    else {
        creds = auth_utils_1.initAuthCreds()
        keys = {}
    }
    return {
        state: {
            creds,
            keys: {
                get: (type, ids) => {
                    const key = keyForType(type)
                    // get contract (all stores): missing ids are OMITTED
                    return ids.reduce((dict, id) => {
                        let value = keys[key]?.[id]
                        if (value !== null && value !== undefined) {
                            value = type === 'app-state-sync-key'
                                ? WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(cloneValue(value))
                                : cloneValue(value)
                            dict[id] = value
                        }
                        return dict
                    }, {})
                },
                set: (data) => {
                    for (const _key in data) {
                        const key = keyForType(_key)
                        keys[key] = keys[key] || {}
                        for (const id in data[_key]) {
                            if (data[_key][id] === null || data[_key][id] === undefined) {
                                delete keys[key][id]
                            }
                            else {
                                keys[key][id] = cloneValue(data[_key][id])
                            }
                        }
                    }
                    saveState()
                },
                listIds: async function* (type) {
                    for (const id of Object.keys(keys[keyForType(type)] || {})) {
                        yield id
                    }
                },
                // clear all keys, keep creds (identity survives)
                clear: () => {
                    keys = {}
                    saveState()
                }
            }
        },
        saveState
    }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.useSingleFileAuthState = useSingleFileAuthState
