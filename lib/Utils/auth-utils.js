"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const crypto_1 = require("crypto")
const async_hooks_1 = require("async_hooks")
const node_cache_1 = __importDefault(require("@cacheable/node-cache"))
const Defaults_1 = require("../Defaults")
const LRUCache_1 = require("lru-cache") 
const crypto_2 = require("./crypto")
const generics_1 = require("./generics")
const mutex_1 = require("async-mutex") 
const boom_1 = require("@hapi/boom")

/**
 * #3373: locks/cache shared by every wrapper of one key store. After a
 * reconnect the old socket may still be saving a session that the new one
 * already uses; with locks (and a cache) of its own, its late save would
 * bring back an older ratchet and the new socket would encrypt with the
 * same message keys again.
 */
const sharedStoreState = new WeakMap()
const getSharedStoreState = (store) => {
    let shared = sharedStoreState.get(store)
    if (!shared) {
        shared = {
            txContext: new async_hooks_1.AsyncLocalStorage(),
            // plain Map + refcount in getMutex: an LRU/TTL eviction could
            // drop a locked mutex and hand out a second one for the same
            // key, breaking mutual exclusion
            mutexCache: new Map(),
            commitMutex: new mutex_1.Mutex(),
            cache: undefined,
            cacheMutex: undefined
        }
        sharedStoreState.set(store, shared)
    }
    return shared
}

/**
 * F7: values crossing the cache/transaction boundary are cloned.
 * The cache runs with useClones:false and transaction caches hand out
 * the very objects they will later commit, so a caller mutating what
 * get() returned (or what it passed to set()) silently rewrote stored
 * ratchet state before -- or without -- any persist. Buffers and
 * class instances (proto objects) keep their type/prototype.
 */
const cloneAuthValue = (value, seen = new WeakMap()) => {
    if (!value || typeof value !== 'object') return value
    if (Buffer.isBuffer(value)) return Buffer.from(value)
    if (value instanceof Uint8Array) return new value.constructor(value)
    if (value instanceof ArrayBuffer) return value.slice(0)
    if (value instanceof Date) return new Date(value.getTime())
    if (seen.has(value)) return seen.get(value)
    if (Array.isArray(value)) {
        const out = []
        seen.set(value, out)
        for (const item of value) out.push(cloneAuthValue(item, seen))
        return out
    }
    const out = Object.create(Object.getPrototypeOf(value))
    seen.set(value, out)
    for (const key of Object.keys(value)) {
        out[key] = cloneAuthValue(value[key], seen)
    }
    return out
}

/**
 * Adds caching capability to a SignalKeyStore
 * @param store the store to add caching to
 * @param logger to log trace events
 * @param _cache cache store to use
 */
function makeCacheableSignalKeyStore(store, logger, _cache) {
    const shared = getSharedStoreState(store)
    const cache = _cache || shared.cache || (shared.cache = new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.SIGNAL_STORE,
        useClones: false,
        deleteOnExpire: true,
        // bounded: an unbounded signal cache grows with every session /
        // sender-key / message-secret id ever seen. Evict oldest manually
        // below instead of node-cache maxKeys, which throws on overflow.
        checkperiod: 60,
    }))
    // the expiry sweep must not pin the event loop of short-lived processes
    try { cache.intervalId?.unref?.() } catch { }
    const MAX_CACHE_KEYS = 10000
    const cacheSet = (key, value) => {
        if (value === null || value === undefined) {
            // deletion: evict, do not cache a null tombstone (get() would
            // hand it back as a present-but-null value, unlike other stores)
            cache.del?.(key)
            return
        }
        if (typeof cache.keys === 'function' && !cache.has?.(key)) {
            const keys = cache.keys()
            if (keys.length >= MAX_CACHE_KEYS) {
                cache.del(keys.slice(0, keys.length - MAX_CACHE_KEYS + 1))
            }
        }
        cache.set(key, value)
    }
    
    // Mutex for protecting cache operations (shared per store, #3373)
    const cacheMutex = _cache ? new mutex_1.Mutex() : (shared.cacheMutex ||= new mutex_1.Mutex())
    // #3463: MessageSecretStore keeps the last secrets in memory itself,
    // so the built-in cache leaves them out (a caller cache still gets them)
    const isCached = (type) => !!_cache || type !== 'message-secret'
    
    function getUniqueId(type, id) {
        return `${type}.${id}`
    }
    const cached = {
        async get(type, ids) {
            return cacheMutex.runExclusive(async () => {
                const data = {}
                const idsToFetch = []
                for (const id of ids) {
                    const item = cache.get(getUniqueId(type, id))
                    if (item !== undefined && item !== null) {
                        data[id] = cloneAuthValue(item)
                    }
                    else {
                        idsToFetch.push(id)
                    }
                }
                if (idsToFetch.length) {
                    logger?.trace({ items: idsToFetch.length }, 'loading from store')
                    const fetched = await store.get(type, idsToFetch)
                    for (const id of idsToFetch) {
                        const item = fetched[id]
                        if (item !== undefined && item !== null) {
                            data[id] = cloneAuthValue(item)
                            if (isCached(type)) cacheSet(getUniqueId(type, id), cloneAuthValue(item))
                        }
                    }
                }
                return data
            })
        },
        async set(data) {
            return cacheMutex.runExclusive(async () => {
                data = cloneAuthValue(data)
                // persist first: caching first would serve uncommitted values
                // to later reads if the underlying write then fails
                await store.set(data)
                let keys = 0
                for (const type in data) {
                    if (!isCached(type)) continue
                    for (const id in data[type]) {
                        cacheSet(getUniqueId(type, id), cloneAuthValue(data[type][id]))
                        keys += 1
                    }
                }
                logger?.trace({ keys }, 'updated cache')
            })
        },
        async clear() {
            return cacheMutex.runExclusive(async () => {
                // flush first: if the store clear then fails, reads simply
                // reload from the store instead of serving stale cache
                await cache.flushAll()
                await store.clear?.call(store)
            })
        },
        // Enumeration must survive wrapping (message-secret cleanup drives
        // off listIds). Merge the store's ids with ids only in cache so a
        // store without listIds still enumerates what this wrapper holds.
        listIds: async function* (type) {
            const seen = new Set()
            if (store.listIds) {
                for await (const id of store.listIds(type)) {
                    if (!seen.has(id)) {
                        seen.add(id)
                        yield id
                    }
                }
            }
            if (typeof cache.keys === 'function') {
                const prefix = `${type}.`
                for (const key of cache.keys()) {
                    if (key.startsWith(prefix)) {
                        const id = key.slice(prefix.length)
                        if (!seen.has(id)) {
                            seen.add(id)
                            yield id
                        }
                    }
                }
            }
        }
    }
    // a new cache per connection still is the same store (#3373)
    sharedStoreState.set(cached, shared)
    return cached
}

function handleNormalKeyOperations(data, key, transactionCache, mutations) {
    Object.assign(transactionCache[key], data[key])
    mutations[key] = mutations[key] || {}
    Object.assign(mutations[key], data[key])
}

// Pre-key deletions need no existence validation: deleting an absent
// pre-key is a no-op in every store. The old validation was dead code in
// transactions (it checked a cache object it had just created, so the
// guard always passed) and a racy check-then-delete outside them, and it
// never covered signed-pre-keys at all. Pre-keys now take the normal path.

/**
 * Executes a function with mutexes acquired for given key types
 * Uses async-mutex's runExclusive with efficient batching
 */
async function withMutexes(keyTypes, getKeyTypeMutex, fn) {
    if (keyTypes.length === 0) {
        return fn()
    }
    
    if (keyTypes.length === 1) {
        return getKeyTypeMutex(keyTypes[0]).runExclusive(fn)
    }
    
    // For multiple mutexes, sort by key type to prevent deadlocks
    // Then acquire all mutexes in order using Promise.all for better efficiency
    const sortedKeyTypes = [...keyTypes].sort()
    const mutexes = sortedKeyTypes.map(getKeyTypeMutex)
    
    // Acquire all mutexes in order to prevent deadlocks
    const releases = []
    try {
        for (const mutex of mutexes) {
            releases.push(await mutex.acquire())
        }
        return await fn()
    }
    finally {
        // Release in reverse order
        while (releases.length > 0) {
            const release = releases.pop()
            if (release)
                release()
        }
    }
}

/**
 * Adds DB like transaction capability (https://en.wikipedia.org/wiki/Database_transaction) to the SignalKeyStore,
 * this allows batch read & write operations & improves the performance of the lib
 * @param state the key store to apply this capability to
 * @param logger logger to log events
 * @returns SignalKeyStore with transaction capability
 */
const addTransactionCapability = (state, logger, { maxCommitRetries = 10, delayBetweenTriesMs = 3000 } = {}) => {
    // a missing/zero retry budget used to make every commit throw
    // 'no commit attempts were configured' without ever writing
    if (!Number.isInteger(maxCommitRetries) || maxCommitRetries < 1) {
        maxCommitRetries = 10
    }
    if (!(delayBetweenTriesMs >= 0)) {
        delayBetweenTriesMs = 3000
    }
    // Each top-level transaction gets its OWN cache/mutations, carried by
    // AsyncLocalStorage. Previously both lived in shared closure variables and
    // the per-key mutex was released as soon as the counter was bumped, so
    // parallel transactions shared mutations: one throwing discarded (or
    // committed) the other's writes too, and unrelated get/set calls made
    // while any transaction was open silently joined it.
    // Nested transaction() calls in the same async context join the outer
    // transaction (commit/rollback happens once, at the outermost level).
    // Top-level transactions with the same key still serialize for their
    // whole duration; different keys run in parallel with isolated state.
    // #3373: shared with every other wrapper of this store (old socket
    // after a reconnect included): same-key transactions serialize across
    // wrappers, nested work of another wrapper joins the outer transaction,
    // and commits cannot interleave their writes in the underlying store.
    const { txContext, mutexCache, commitMutex } = getSharedStoreState(state)

    function getKeyTypeMutex(type) {
        return getMutex(`keytype:${type}`)
    }

    function getSenderKeyMutex(senderKeyName) {
        return getMutex(`senderkey:${senderKeyName}`)
    }

    function getTransactionMutex(key) {
        return getMutex(`transaction:${key}`)
    }

    // Get or create a mutex for a specific key name
    function getMutex(key) {
        let entry = mutexCache.get(key)
        if (!entry) {
            entry = { mutex: new mutex_1.Mutex(), users: 0 }
            mutexCache.set(key, entry)
            // never log the key itself: it embeds JIDs / sender-key names
            logger?.trace?.('created new mutex')
        }
        const release = () => {
            entry.users--
            if (entry.users === 0 && mutexCache.get(key) === entry) mutexCache.delete(key)
        }
        return {
            async runExclusive(fn) {
                entry.users++
                try { return await entry.mutex.runExclusive(fn) }
                finally { release() }
            },
            async acquire() {
                entry.users++
                try {
                    const unlock = await entry.mutex.acquire()
                    return () => { unlock(); release() }
                } catch (err) { release(); throw err }
            }
        }
    }

    // Sender key operations with proper mutex sequencing
    function queueSenderKeyOperation(senderKeyName, operation) {
        return getSenderKeyMutex(senderKeyName).runExclusive(operation)
    }

    // The transaction this async context belongs to, if any. A closed
    // context (stray callback outliving its transaction) counts as outside,
    // so its reads/writes go straight to the store instead of being lost
    // in a cache that will never commit again.
    function currentTransaction() {
        const ctx = txContext.getStore()
        return ctx && !ctx.closed ? ctx : undefined
    }

    function isInTransaction() {
        return !!currentTransaction()
    }

    async function commitTransaction(ctx) {
        if (!Object.keys(ctx.mutations).length) {
            logger?.trace?.('no mutations in transaction')
            return
        }
        logger?.trace?.('committing transaction')
        // F7: commit must hold the SAME locks a direct set() takes for
        // these types/ids, for the whole retry loop. Before, commit used
        // only commitMutex and slept between retries unlocked, so a
        // direct set() landing during the sleep wrote a newer ratchet
        // that the retried commit then overwrote with its older one --
        // message-key reuse. Lock names sort consistently with the
        // direct path (keytype:* before senderkey:*), so no deadlock.
        const lockNames = []
        for (const type of Object.keys(ctx.mutations)) {
            if (type === 'sender-key') {
                for (const id of Object.keys(ctx.mutations[type])) lockNames.push(`senderkey:${id}`)
            }
            else {
                lockNames.push(`keytype:${type}`)
            }
        }
        return withMutexes(lockNames, getMutex, () => commitWithRetries(ctx))
    }

    async function commitWithRetries(ctx) {
        let tries = maxCommitRetries
        let lastError
        while (tries > 0) {
            tries -= 1
            try {
                // fresh copy per attempt: a store that mutates its input
                // (or partially applies then throws) must not eat the
                // mutations a retry still has to write
                const mutations = Object.fromEntries(
                    Object.entries(ctx.mutations).map(([type, entries]) => [type, { ...entries }])
                )
                await commitMutex.runExclusive(() => state.set(mutations))
                logger?.trace?.({ dbQueriesInTransaction: ctx.dbQueries }, 'committed transaction')
                return
            }
            catch (error) {
                lastError = error
                logger?.warn?.(
                    { err: error, mutationCount: Object.keys(ctx.mutations).length, triesLeft: tries },
                    'failed to commit transaction'
                )
                if (tries > 0) {
                    await generics_1.delay(delayBetweenTriesMs)
                }
            }
        }
        if (lastError) {
            throw lastError
        }
        throw new Error('Failed to commit transaction: no commit attempts were configured')
    }

    return {
        get: async (type, ids) => {
            const ctx = currentTransaction()
            if (ctx) {
                const dict = ctx.cache[type]
                const idsRequiringFetch = dict ? ids.filter(item => typeof dict[item] === 'undefined') : ids

                // only fetch if there are any items to fetch
                if (idsRequiringFetch.length) {
                    ctx.dbQueries += 1

                    if (type === 'sender-key') {
                        // For sender keys, process each one with queued operations to maintain serialization
                        for (const senderKeyName of idsRequiringFetch) {
                            await queueSenderKeyOperation(senderKeyName, async () => {
                                const result = await state.get(type, [senderKeyName])
                                ctx.cache[type] || (ctx.cache[type] = {})
                                // cache misses as null so they are not refetched
                                // (and a parallel transaction creating the key
                                // mid-transaction does not change this snapshot)
                                ctx.cache[type][senderKeyName] = result[senderKeyName] ?? null
                            })
                        }
                    }
                    else {
                        // #3474: record locks already protect; no per-type
                        // read lock, so different chats read in parallel.
                        const result = await state.get(type, idsRequiringFetch)
                        ctx.cache[type] || (ctx.cache[type] = {})
                        for (const id of idsRequiringFetch) {
                            ctx.cache[type][id] = result[id] ?? null
                        }
                    }
                }
                return ids.reduce((dict, id) => {
                    const value = ctx.cache[type]?.[id]
                    if (value !== undefined && value !== null) {
                        dict[id] = cloneAuthValue(value)
                    }
                    return dict
                }, {})
            }
            else {
                // Not in transaction, fetch directly with queue protection
                if (type === 'sender-key') {
                    // For sender keys, use individual queues to maintain per-key serialization
                    const results = {}
                    for (const senderKeyName of ids) {
                        const result = await queueSenderKeyOperation(senderKeyName, async () => await state.get(type, [senderKeyName]))
                        Object.assign(results, result)
                    }
                    return cloneAuthValue(results)
                }
                else {
                    return cloneAuthValue(await getKeyTypeMutex(type).runExclusive(() => state.get(type, ids)))
                }
            }
        },
        set: async (data) => {
            data = cloneAuthValue(data)
            const ctx = currentTransaction()
            if (ctx) {
                logger?.trace?.({ types: Object.keys(data) }, 'caching in transaction')
                for (const key_ in data) {
                    const key = key_
                    ctx.cache[key] = ctx.cache[key] || {}
                    handleNormalKeyOperations(data, key, ctx.cache, ctx.mutations)
                }
            }
            else {
                // Not in transaction, apply directly with mutex protection
                const hasSenderKeys = 'sender-key' in data
                const senderKeyNames = hasSenderKeys ? Object.keys(data['sender-key'] || {}) : []
                if (hasSenderKeys) {
                    // Handle sender key operations with per-key queues
                    for (const senderKeyName of senderKeyNames) {
                        await queueSenderKeyOperation(senderKeyName, async () => {
                            // Create data subset for this specific sender key
                            const senderKeyData = {
                                'sender-key': {
                                    [senderKeyName]: data['sender-key'][senderKeyName]
                                }
                            }
                            // Apply changes to the store
                            await state.set(senderKeyData)
                        })
                    }
                    // Handle any non-sender-key data with regular mutexes
                    const nonSenderKeyData = { ...data }
                    delete nonSenderKeyData['sender-key']
                    if (Object.keys(nonSenderKeyData).length > 0) {
                        await withMutexes(Object.keys(nonSenderKeyData), getKeyTypeMutex, async () => {
                            await state.set(nonSenderKeyData)
                        })
                    }
                }
                else {
                    await withMutexes(Object.keys(data), getKeyTypeMutex, async () => {
                        await state.set(data)
                    })
                }
            }
        },
        isInTransaction,
        // passthroughs so wrappers do not hide store capabilities
        // (listIds drives message-secret cleanup; clear is used by caches)
        ...(state.listIds ? { listIds: (type) => state.listIds(type) } : {}),
        ...(state.clear ? { clear: () => state.clear() } : {}),
        async transaction(work, key) {
            const outer = currentTransaction()
            if (outer) {
                // F7: nested joins the outer transaction (one commit at
                // the outermost level), but as a savepoint: if the nested
                // work throws and the outer catches it, only the nested
                // mutations/cache reads roll back. Before, a caught nested
                // throw left its partial writes in the outer commit.
                const savepoint = {
                    cache: cloneAuthValue(outer.cache),
                    mutations: cloneAuthValue(outer.mutations),
                    dbQueries: outer.dbQueries
                }
                try {
                    return await work()
                }
                catch (error) {
                    outer.cache = savepoint.cache
                    outer.mutations = savepoint.mutations
                    outer.dbQueries = savepoint.dbQueries
                    throw error
                }
            }
            // hold the per-key mutex for the WHOLE transaction so same-key
            // transactions serialize instead of interleaving ratchet writes
            const releaseTxMutex = await getTransactionMutex(key).acquire()
            const ctx = { cache: {}, mutations: {}, dbQueries: 0, closed: false }
            try {
                return await txContext.run(ctx, async () => {
                    const result = await work()
                    // only reached when work() succeeded: a throw discards
                    // exactly this transaction's mutations, nobody else's
                    await commitTransaction(ctx)
                    return result
                })
            }
            finally {
                ctx.closed = true
                releaseTxMutex()
            }
        }
    }
}

/**
 * Returns the authenticated user's JID, or throws a Boom-401 if creds are not yet authenticated.
 * Use this anywhere we'd otherwise reach for `creds.me!.id` to fail fast with a descriptive error.
 * (upstream 7.2.0, src/Utils/auth-utils.ts:527 — baileys-voip imports it from 'baileys')
 */
const assertMeId = (creds) => {
    const id = creds.me?.id
    if (!id) {
        throw new boom_1.Boom('Cannot proceed: socket is not authenticated yet (creds.me.id is missing)', { statusCode: 401 })
    }
    return id
}

const initAuthCreds = () => {
    const identityKey = crypto_2.Curve.generateKeyPair()
    return {
        noiseKey: crypto_2.Curve.generateKeyPair(),
        pairingEphemeralKeyPair: crypto_2.Curve.generateKeyPair(),
        signedIdentityKey: identityKey,
        signedPreKey: crypto_2.signedKeyPair(identityKey, 1),
        registrationId: generics_1.generateRegistrationId(),
        advSecretKey: crypto_1.randomBytes(32).toString('base64'),
        processedHistoryMessages: [],
        nextPreKeyId: 1,
        firstUnuploadedPreKeyId: 1,
        accountSyncCounter: 0,
        accountSettings: {
            unarchiveChats: false
        },
        registered: false,
        pairingCode: undefined,
        lastPropHash: undefined,
        routingInfo: undefined,
        // fields the socket assigns later; present (undefined) from the
        // start so creds shape does not change across pairing
        me: undefined,
        account: undefined,
        signalIdentities: undefined,
        myAppStateKeyId: undefined,
        platform: undefined,
        nctSalt: undefined
    }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.makeCacheableSignalKeyStore = makeCacheableSignalKeyStore
exports.addTransactionCapability = addTransactionCapability
exports.initAuthCreds = initAuthCreds
exports.assertMeId = assertMeId
exports.cloneAuthValue = cloneAuthValue
