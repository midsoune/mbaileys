"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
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
const useSingleFileAuthState = (filename, logger) => {
    // require fs here so that in case "fs" is not available -- the app does not crash
    const { readFileSync, writeFileSync, existsSync, renameSync, unlinkSync, mkdirSync, chmodSync } = require('fs')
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
        const tmpFile = join(dir, `.${basename(filename)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
        try {
            writeFileSync(tmpFile,
            // BufferJSON replacer utility saves buffers nicely
            JSON.stringify({ creds, keys }, generics_1.BufferJSON.replacer, 2),
            { mode: 0o600 })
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
        const result = JSON.parse(readFileSync(filename, { encoding: 'utf-8' }), generics_1.BufferJSON.reviver)
        if (!result?.creds?.noiseKey || !result?.creds?.signedIdentityKey) {
            throw new Error(`Auth state file ${filename} is corrupt (missing creds.noiseKey/signedIdentityKey); refusing to silently generate a new identity over it`)
        }
        creds = result.creds
        keys = result.keys || {}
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
