"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const Utils_1 = require("../Utils")
const logger_1 = __importDefault(require("../Utils/logger"))
const auth_encryption_1 = require("../Utils/auth-encryption")

const makeCacheManagerAuthState = async (store, sessionKey, options) => {
    const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(options)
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
        await databaseConn.set(defaultKey(file), JSON.stringify(
            encryptionKey ? auth_encryption_1.encryptAuthValue(data, defaultKey(file), encryptionKey, Utils_1.BufferJSON.replacer) : data,
            Utils_1.BufferJSON.replacer), ttl)
    }
    const readData = async (file, meta) => {
        // Errors propagate (fail closed): swallowing them made a Redis
        // outage or a corrupt value look like a fresh install, silently
        // generating (and later saving) a new identity over the real one.
        const data = await databaseConn.get(defaultKey(file))
        if (data !== null && data !== undefined) {
            let parsed
            try {
                parsed = JSON.parse(data, Utils_1.BufferJSON.reviver)
            }
            catch (error) {
                throw new Error(`Stored cache-manager value for ${file} is corrupt; refusing to silently treat it as missing`, { cause: error })
            }
            if (meta) { meta.exists = true; meta.encrypted = auth_encryption_1.isEncryptedAuthValue(parsed) }
            return auth_encryption_1.decryptAuthValue(parsed, defaultKey(file), encryptionKey, Utils_1.BufferJSON.reviver)
        }
        return undefined
    }
    const removeData = async (file) => {
        // propagate: a silently failed delete resurrects the key on next read
        return databaseConn.del(defaultKey(file))
    }
    // Key categories this store writes (`${type}-${id}` entries).
    const KNOWN_KEY_TYPES = [
        'session', 'pre-key', 'sender-key', 'sender-key-memory',
        'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
        'tctoken', 'message-secret', 'status-audience', 'retry-audience',
        'baileys-message-security', 'device-list', 'identity-key'
    ]
    const ownKeys = async () => {
        // Scope to this session's own `${sessionKey}:` prefix, filtered
        // client-side (some stores ignore the pattern and return every
        // key). Prefix `a:` also matches session `a:b`'s entries
        // (`a:b:creds`, ...), so a remainder carrying a further
        // namespace separator before a known type is another tenant's.
        const prefix = `${sessionKey}:`
        const escaped = prefix.replace(/[*?[\]\\]/g, '\\$&')
        const result = await databaseConn.store.keys(`${escaped}*`)
        return (result || []).filter((key) => {
            if (typeof key !== 'string' || !key.startsWith(prefix)) return false
            const rest = key.slice(prefix.length)
            return rest === 'creds' ||
                KNOWN_KEY_TYPES.some(type => rest.startsWith(`${type}-`)) ||
                !rest.includes(':')
        })
    }
    // Full clear, including creds (identity is discarded).
    const clearState = async () => {
        const own = await ownKeys()
        await Promise.all(own.map(async (key) => await databaseConn.del(key)))
    }
    const credsMeta = {}
    const storedCreds = await readData('creds', credsMeta)
    const creds = credsMeta.exists
        ? auth_encryption_1.assertValidCreds(storedCreds, 'cache-manager auth store')
        : (0, Utils_1.initAuthCreds)()
    if (encryptionKey && credsMeta.exists && !credsMeta.encrypted) {
        await writeData('creds', creds) // F3 migration
    }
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
                listIds: async function* (type) {
                    const typePrefix = `${sessionKey}:${type}-`
                    const longer = ['sender-key-memory']
                        .filter(other => other !== type && other.startsWith(`${type}-`))
                        .map(other => `${sessionKey}:${other}-`)
                    for (const key of await ownKeys()) {
                        if (!key.startsWith(typePrefix)) continue
                        if (longer.some(p => key.startsWith(p))) continue
                        yield key.slice(typePrefix.length)
                    }
                },
                // clear this session's key entries only, keep creds
                // (identity survives), like the other auth stores
                clear: async () => {
                    const own = (await ownKeys()).filter(key => key !== defaultKey('creds'))
                    await Promise.all(own.map(async (key) => await databaseConn.del(key)))
                },
            }, logger_1.default)
        }
    }
}

module.exports = {
  makeCacheManagerAuthState
}