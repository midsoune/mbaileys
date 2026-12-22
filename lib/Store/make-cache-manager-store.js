"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const Utils_1 = require("../Utils")
const logger_1 = __importDefault(require("../Utils/logger"))

const makeCacheManagerAuthState = async (store, sessionKey) => {
    let cacheManager
    try {
        cacheManager = require("cache-manager")
    } catch (error) {
        if (error.code === 'MODULE_NOT_FOUND' && error.message.includes("'cache-manager'")) {
            throw new Error('makeCacheManagerAuthState requires the optional "cache-manager" package. Install it with "npm install cache-manager".')
        }
        throw error
    }

    if (typeof sessionKey !== 'string' || !sessionKey) {
        // an empty/missing session key would make clearState's prefix
        // match every session sharing the cache
        throw new Error('makeCacheManagerAuthState requires a non-empty string sessionKey')
    }
    const defaultKey = (file) => `${sessionKey}:${file}`
    const databaseConn = await cacheManager.caching(store)
    const writeData = async (file, data) => {
        let ttl = undefined
        if (file === 'creds') {
            // cache-manager v5 (the peer range in package.json) takes the
            // TTL in milliseconds: 63115200 was ~17.5 hours, so creds
            // silently expired and the next start minted a new identity
            ttl = 63115200000 // 2 years in ms
        }
        await databaseConn.set(defaultKey(file), JSON.stringify(data, Utils_1.BufferJSON.replacer), ttl)
    }
    const readData = async (file) => {
        // Errors propagate (fail closed): swallowing them made a Redis
        // outage or a corrupt value look like a fresh install, silently
        // generating (and later saving) a new identity over the real one.
        const data = await databaseConn.get(defaultKey(file))
        if (data) {
            try {
                return JSON.parse(data, Utils_1.BufferJSON.reviver)
            }
            catch (error) {
                throw new Error(`Stored cache-manager value for ${file} is corrupt; refusing to silently treat it as missing`, { cause: error })
            }
        }
        return null
    }
    const removeData = async (file) => {
        // propagate: a silently failed delete resurrects the key on next read
        return databaseConn.del(defaultKey(file))
    }
    const clearState = async () => {
        // Scope to this session's own `${sessionKey}:` prefix. The old
        // `${sessionKey}*` glob (no colon) also matched other sessions
        // whose key merely starts with ours (session 'bot' wiped
        // 'bot2:...'), and some stores ignore the pattern entirely and
        // return every key -- so filter client-side as well, and never
        // swallow failures.
        const prefix = `${sessionKey}:`
        const escaped = prefix.replace(/[*?[\]\\]/g, '\\$&')
        const result = await databaseConn.store.keys(`${escaped}*`)
        const own = (result || []).filter((key) => typeof key === 'string' && key.startsWith(prefix))
        await Promise.all(own.map(async (key) => await databaseConn.del(key)))
    }
    const storedCreds = await readData('creds')
    if (storedCreds && (!storedCreds.noiseKey || !storedCreds.signedIdentityKey)) {
        throw new Error('Stored cache-manager creds are corrupt (missing noiseKey/signedIdentityKey); refusing to silently generate a new identity over them')
    }
    const creds = storedCreds || (0, Utils_1.initAuthCreds)()
    return {
        clearState,
        saveCreds: () => writeData('creds', creds),
        state: {
            creds,
            // wrapped so keys.transaction exists for direct Signal use;
            // without it any transaction() call threw TypeError (the
            // socket wraps again, which composes fine)
            keys: (0, Utils_1.addTransactionCapability)({
                get: async (type, ids) => {
                    // get contract (all stores): missing ids are OMITTED,
                    // never present-with-null. Null-prototype so an id of
                    // '__proto__' is stored, not written to the prototype.
                    const data = Object.create(null)
                    await Promise.all(ids.map(async (id) => {
                        let value = await readData(`${type}-${id}`)
                        if (value === null || value === undefined) {
                            return
                        }
                        if (type === 'app-state-sync-key') {
                            value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
                        }
                        data[id] = value
                    }))
                    return data
                },
                set: async (data) => {
                    const tasks = []
                    for (const category of Object.keys(data)) {
                        for (const id of Object.keys(data[category])) {
                            const value = data[category][id]
                            const key = `${category}-${id}`
                            // only null/undefined deletes; falsy values are values
                            tasks.push(value === null || value === undefined ? removeData(key) : writeData(key, value))
                        }
                    }
                    await Promise.all(tasks)
                },
            }, logger_1.default)
        }
    }
}

module.exports = {
  makeCacheManagerAuthState
}