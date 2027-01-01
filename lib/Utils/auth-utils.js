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
const { memberInsert, withMemberInsert, withSessionWatch } = require("./member-pairs")

// #3373: locks/cache shared by every wrapper of one key store. After a reconnect the old socket may still be saving a
// session that the new one already uses; with locks (and a cache) of its own, its late save would bring back an older ratchet…
const sharedStoreState = new WeakMap()
const getSharedStoreState = (store) => {
    let shared = sharedStoreState.get(store)
    if (!shared) {
        shared = {
            txContext: new async_hooks_1.AsyncLocalStorage(),
            // plain Map + refcount in getMutex: an LRU/TTL eviction could drop a locked mutex and hand out a second one for the same
            // key, breaking mutual exclusion
            mutexCache: new Map(),
            commitMutex: new mutex_1.Mutex(),
            cache: undefined,
            cacheMutex: undefined,
            // #3444: the pairs of each lid-mapping save running or waiting
            // (built-in cache only), the session users each running
            // transaction/plain set may change, and the session watches
            pairSaves: [],
            inUse: [new Set()],
            watches: new Set()
        }
        sharedStoreState.set(store, shared)
    }
    return shared
}

// F7: values crossing the cache/transaction boundary are cloned.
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

// #3542: never put an older value back into the key cache. A read from the
// key store can begin before a save and end after it; if the saved value had
// left the cache by then, the read put the older value back. The state is
// shared by every wrapper of one cache object: an app can use its cache
// again for its next socket while the old key store still reads or writes,
// and in this fork each caller-cache wrapper also has its own mutex.
// pendingReads: reads of a record that may cache what they find (an older
//   one that is no longer here may find the cache already dropped the newer
//   value). writing: how many write a record now, counted from before the
//   store changes. outdated: records whose cached value can be old, and the
//   attempt to remove it; until one succeeds only the store is used.
const cacheStates = new WeakMap()

// Adds caching capability to a SignalKeyStore
// #3550: never log a raw keystore error: drivers may attach the command
// (with key material) to it. Only name/message/code/stack survive.
const describeError = (err) => err && typeof err === 'object'
    ? { name: err.name, message: err.message, code: err.code, stack: err.stack }
    : { message: String(err) }
exports.describeError = describeError
function makeCacheableSignalKeyStore(store, logger, _cache) {
    // #3352: warn once if an underlying keystore call hangs (default 30s;
    // store.slowCallWarnMs overrides, 0 disables). No keys/JIDs logged.
    const slowWarn = (op, types, fn) => {
        const ms = store.slowCallWarnMs ?? 30000
        if (!ms) return fn()
        const started = Date.now()
        const timer = setTimeout(() => logger?.warn?.(
            { op, types, elapsedMs: Date.now() - started }, 'keystore call is taking long'), ms)
        timer.unref?.()
        return Promise.resolve().then(fn).finally(() => clearTimeout(timer))
    }
    const shared = getSharedStoreState(store)
    const cache = _cache || shared.cache || (shared.cache = new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.SIGNAL_STORE,
        useClones: false,
        deleteOnExpire: true,
        // bounded: an unbounded signal cache grows with every session / sender-key / message-secret id ever seen. Evict oldest
        // manually below instead of node-cache maxKeys, which throws on overflow.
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
    // #3542: see cacheStates above
    let state = cacheStates.get(cache)
    if (!state) {
        state = { pendingReads: new Map(), writing: new Map(), outdated: new Map() }
        cacheStates.set(cache, state)
    }
    const { pendingReads, writing, outdated } = state
    // It is tried again when the record is used
    const removeOutdated = async (key) => {
        // whoever still writes it could put an old value back, so the last of them removes it
        if (writing.has(key)) {
            outdated.set(key, undefined)
            return
        }
        if (outdated.get(key)) return
        const attempt = {}
        outdated.set(key, attempt)
        try {
            await cache.del(key)
            if (outdated.get(key) === attempt) outdated.delete(key)
        } catch {
            if (outdated.get(key) === attempt) outdated.set(key, undefined)
        }
    }
    const isOutdated = (key) => {
        if (!outdated.size || !outdated.has(key)) return false
        void removeOutdated(key)
        return true
    }
    const beginWrite = (key) => {
        const others = writing.get(key) ?? 0
        // nobody knows which of them the cache gets last
        if (others) outdated.set(key, undefined)
        writing.set(key, others + 1)
    }
    const endWrite = async (key) => {
        const others = writing.get(key) - 1
        if (others) {
            writing.set(key, others)
            return
        }
        writing.delete(key)
        if (outdated.size && outdated.has(key)) await removeOutdated(key)
    }
    // What is being written now can be older than what the store has
    const distrustWrites = () => {
        for (const key of writing.keys()) outdated.set(key, undefined)
    }
    // Registers a store read of these records; the result tells, per record,
    // whether what it finds may still go into the cache, and must be ended
    // with whether the read found anything.
    const beginReads = (type, ids) => {
        const joined = new Map()
        if (!isCached(type)) return { mayCache: () => false, end: () => {} }
        for (const id of ids) {
            const key = getUniqueId(type, id)
            if (joined.has(key)) continue
            let reads = pendingReads.get(key)
            if (!reads) pendingReads.set(key, (reads = { count: 0 }))
            reads.count++
            joined.set(key, reads)
        }
        const mayCache = (key) => pendingReads.get(key) === joined.get(key)
        return {
            mayCache,
            end: (isFound) => {
                for (const [key, reads] of joined) {
                    reads.count--
                    // a read that failed says nothing about what the others find
                    if ((isFound || !reads.count) && mayCache(key)) pendingReads.delete(key)
                }
            }
        }
    }
    // #3444: lid-mapping pairs share the cache mutex with every other type,
    // and a save has it for as long as the store takes. So a pair read only
    // waits when a save of that pair is running or waiting, not for the
    // messages of everybody else. pairSaves is registered synchronously in
    // set(), before the mutex queue, so an overlapping save is always seen.
    const pairSaves = _cache ? [] : shared.pairSaves
    const pairSaveOverlaps = (ids) => ids.some(id => pairSaves.some(pairs => id in pairs))
    const cached = {
        async get(type, ids) {
            if (!_cache && type === 'lid-mapping' && !pairSaveOverlaps(ids)) {
                const data = {}
                const idsToFetch = []
                for (const id of ids) {
                    const key = getUniqueId(type, id)
                    const item = isOutdated(key) ? undefined : cache.get(key)
                    if (item !== undefined && item !== null) data[id] = cloneAuthValue(item)
                    else idsToFetch.push(id)
                }
                if (!idsToFetch.length) return data
                const reads = beginReads(type, idsToFetch)
                let fetched
                try {
                    fetched = await slowWarn('get', [type], () => store.get(type, idsToFetch))
                } catch (error) {
                    reads.end(false)
                    throw error
                }
                if (!pairSaveOverlaps(ids)) {
                    for (const id of idsToFetch) {
                        const key = getUniqueId(type, id)
                        // a save that finished meanwhile left the newer value here
                        const current = isOutdated(key) ? undefined : cache.get(key)
                        const item = current !== undefined && current !== null ? current : fetched[id]
                        if (item !== undefined && item !== null) {
                            data[id] = cloneAuthValue(item)
                            if (current === undefined || current === null) {
                                if (reads.mayCache(key) && !writing.has(key) && !isOutdated(key)) {
                                    cacheSet(key, cloneAuthValue(item))
                                }
                            }
                        }
                    }
                    reads.end(true)
                    return data
                }
                reads.end(true)
                // a save of one of these pairs started while reading: what was
                // fetched may already be replaced, read again under the mutex
            }
            return cacheMutex.runExclusive(async () => {
                const data = {}
                const idsToFetch = []
                for (const id of ids) {
                    const key = getUniqueId(type, id)
                    const item = isCached(type) && isOutdated(key) ? undefined : cache.get(key)
                    if (item !== undefined && item !== null) {
                        data[id] = cloneAuthValue(item)
                    }
                    else {
                        idsToFetch.push(id)
                    }
                }
                if (idsToFetch.length) {
                    logger?.trace({ items: idsToFetch.length }, 'loading from store')
                    const reads = beginReads(type, idsToFetch)
                    let isFound = false
                    try {
                        const fetched = await slowWarn('get', [type], () => store.get(type, idsToFetch))
                        for (const id of idsToFetch) {
                            const key = getUniqueId(type, id)
                            // a concurrent save through another wrapper of this
                            // cache may have left a newer value here; without
                            // this the older fetched value would replace it
                            const current = isCached(type) && !isOutdated(key) ? cache.get(key) : undefined
                            const item = current !== undefined && current !== null ? current : fetched[id]
                            if (item !== undefined && item !== null) {
                                data[id] = cloneAuthValue(item)
                                if ((current === undefined || current === null) && isCached(type) &&
                                    reads.mayCache(key) && !writing.has(key) && !isOutdated(key)) {
                                    cacheSet(key, cloneAuthValue(item))
                                }
                            }
                        }
                        isFound = true
                    } finally {
                        reads.end(isFound)
                    }
                }
                return data
            })
        },
        async set(data) {
            const pairs = _cache ? undefined : data?.['lid-mapping']
            if (pairs) pairSaves.push(pairs)
            try {
                return await cacheMutex.runExclusive(async () => {
                data = cloneAuthValue(data)
                const keys = []
                for (const type in data) {
                    if (!isCached(type)) continue
                    for (const id in data[type]) keys.push(getUniqueId(type, id))
                }
                keys.forEach(beginWrite)
                try {
                    // persist first: caching first would serve uncommitted values
                    // to later reads if the underlying write then fails
                    try {
                        await slowWarn('set', Object.keys(data || {}), () => store.set(data))
                    } finally {
                        // also after an error: the store can have saved some of it,
                        // so a read that began before must not cache what it finds
                        if (pendingReads.size) keys.forEach(key => pendingReads.delete(key))
                    }
                    let updated = 0
                    for (const type in data) {
                        if (!isCached(type)) continue
                        for (const id in data[type]) {
                            const key = getUniqueId(type, id)
                            if (isOutdated(key)) continue
                            cacheSet(key, cloneAuthValue(data[type][id]))
                            updated += 1
                        }
                    }
                    logger?.trace({ keys: updated }, 'updated cache')
                } catch (error) {
                    // Nobody knows what was saved: a connection can be lost after
                    // the save. So the records leave the cache, and the next
                    // `get` asks the store.
                    for (const key of keys) outdated.set(key, undefined)
                    throw error
                } finally {
                    // nobody waits for a removal, as the cache may never answer.
                    // Until it has, reads ask the store
                    for (const key of keys) void endWrite(key)
                }
                })
            } finally {
                if (pairs) pairSaves.splice(pairSaves.indexOf(pairs), 1)
            }
        },
        async clear() {
            return cacheMutex.runExclusive(async () => {
                // flush first: if the store clear then fails, reads simply
                // reload from the store instead of serving stale cache; when
                // this fails, nothing is deleted
                await cache.flushAll()
                // not before, or a save would drop its records although nothing is cleared
                distrustWrites()
                try {
                    await store.clear?.call(store)
                } finally {
                    // again, so a read during the call doesn't leave an old value here
                    pendingReads.clear()
                    distrustWrites()
                    await cache.flushAll()
                }
            })
        },
        // Enumeration must survive wrapping (message-secret cleanup drives off listIds). Merge the store's ids with ids only in
        // cache so a store without listIds still enumerates what this wrapper holds.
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
    // #3444: a caller cache must see every pair, so it saves them with set;
    // the built-in cache forwards the one-step insert and drops its copies
    if (_cache || !memberInsert(store)) return cached
    return withMemberInsert(cached, async (members) => {
        const pairs = {}
        for (const { pnUser, lidUser } of members) {
            pairs[pnUser] = lidUser
            pairs[`${lidUser}_reverse`] = pnUser
        }
        pairSaves.push(pairs)
        const keys = []
        for (const { pnUser, lidUser } of members) {
            keys.push(getUniqueId('lid-mapping', pnUser), getUniqueId('lid-mapping', `${lidUser}_reverse`), getUniqueId('lid-mapping', `${pnUser}_meta`))
        }
        keys.forEach(beginWrite)
        try {
            return await cacheMutex.runExclusive(async () => {
                const insert = memberInsert(store)
                if (!insert) return undefined
                // A confirmed fresh pair goes straight into the caller's mapping
                // cache. Invalidate older in-flight reads rather than keeping
                // a second copy here.
                let known
                try {
                    known = await insert(members)
                } finally {
                    // #3542: the store can have saved some of it even on error
                    if (pendingReads.size) keys.forEach(key => pendingReads.delete(key))
                }
                if (known) {
                    // #3542: reads ask the store until the removal has happened;
                    // endWrite below makes the attempt, nobody waits for it here
                    for (const key of keys) outdated.set(key, undefined)
                }
                return known
            })
        } finally {
            for (const key of keys) void endWrite(key)
            pairSaves.splice(pairSaves.indexOf(pairs), 1)
        }
    })
}

function handleNormalKeyOperations(data, key, transactionCache, mutations) {
    Object.assign(transactionCache[key], data[key])
    mutations[key] = mutations[key] || {}
    Object.assign(mutations[key], data[key])
}

// Pre-key deletions need no existence validation: deleting an absent pre-key is a no-op in every store.

// Executes a function with mutexes acquired for given key types Uses async-mutex's runExclusive with efficient batching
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

// Adds DB like transaction capability (https://en.wikipedia.org/wiki/Database_transaction) to the SignalKeyStore, this
// allows batch read & write operations & improves the performance of the lib
const addTransactionCapability = (state, logger, { maxCommitRetries = 10, delayBetweenTriesMs = 3000 } = {}) => {
    // a missing/zero retry budget used to make every commit throw
    // 'no commit attempts were configured' without ever writing
    if (!Number.isInteger(maxCommitRetries) || maxCommitRetries < 1) {
        maxCommitRetries = 10
    }
    if (!(delayBetweenTriesMs >= 0)) {
        delayBetweenTriesMs = 3000
    }
    // Each top-level transaction gets its OWN cache/mutations, carried by AsyncLocalStorage.
    const shared = getSharedStoreState(state)
    const { txContext, mutexCache, commitMutex } = shared
    // #3444 session watch: inUse holds the session users each running
    // transaction or plain set may change; watches collect the users that
    // may have changed since each watch began. Shared per store (#3373),
    // as a reconnect's wrapper must see the old socket's saves too.
    const { inUse, watches } = shared
    const sessionUsersOf = (data) => {
        const users = new Set()
        for (const [id, value] of Object.entries(data?.session || {})) {
            // a deletion leaves nothing to move; a LID row's user is the LID
            if (value !== null && value !== undefined) users.add(id.split(/[._]/, 1)[0])
        }
        return users
    }
    const noteUse = (users) => {
        inUse.push(users)
        if (watches.size) for (const watched of watches) for (const user of users) watched.add(user)
    }
    const noteEnd = (users) => {
        const last = inUse.pop()
        if (last !== users) inUse[inUse.indexOf(users)] = last
    }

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

    // The transaction this async context belongs to, if any. A closed context (stray callback outliving its transaction)
    // counts as outside, so its reads/writes go straight to the store instead of being lost in a cache that will never commit…
    function currentTransaction() {
        const ctx = txContext.getStore()
        return ctx && !ctx.closed ? ctx : undefined
    }

    function isInTransaction() {
        return !!currentTransaction()
    }

    async function commitTransaction(ctx) {
        // #3444: from here the commit may change these sessions, however
        // long the retries take
        if (watches.size) {
            const users = sessionUsersOf(ctx.mutations)
            for (const watched of watches) for (const user of users) watched.add(user)
        }
        if (!Object.keys(ctx.mutations).length) {
            logger?.trace?.('no mutations in transaction')
            return
        }
        logger?.trace?.('committing transaction')
        // F7: commit must hold the SAME locks a direct set() takes for these types/ids, for the whole retry loop.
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
                // fresh copy per attempt: a store that mutates its input (or partially applies then throws) must not eat the mutations a
                // retry still has to write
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
                    { err: describeError(error), mutationCount: Object.keys(ctx.mutations).length, triesLeft: tries },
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

    const keys = {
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
                                // cache misses as null so they are not refetched (and a parallel transaction creating the key mid-transaction does not
                                // change this snapshot)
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
                // #3444: note the session users before waiting for the mutexes
                const users = sessionUsersOf(data)
                noteUse(users)
                try {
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
                } finally {
                    noteEnd(users)
                }
            }
        },
        isInTransaction,
        // Original #3578: work that must only happen once the transaction
        // around it has committed (publishing a LID pair to the shared
        // cache and reporting it), and its undo when it rolls back instead.
        // Returns false outside a transaction, where there is nothing to
        // wait for. A nested savepoint that rolls back runs the undo of
        // what it registered, even when the outer transaction goes on.
        afterTransaction(onCommit, onRollback) {
            const ctx = currentTransaction()
            if (!ctx) return false
            ;(ctx.after ??= []).push({ onCommit, onRollback })
            return true
        },
        // passthroughs so wrappers do not hide store capabilities
        // (listIds drives message-secret cleanup; clear is used by caches)
        ...(state.listIds ? { listIds: (type) => state.listIds(type) } : {}),
        ...(state.clear ? { clear: () => state.clear() } : {}),
        async transaction(work, key) {
            const outer = currentTransaction()
            if (outer) {
                // F7: nested joins the outer transaction (one commit at the outermost level), but as a savepoint: if the nested work
                // throws and the outer catches it, only the nested mutations/cache reads roll back.
                const savepoint = {
                    cache: cloneAuthValue(outer.cache),
                    mutations: cloneAuthValue(outer.mutations),
                    dbQueries: outer.dbQueries,
                    after: outer.after?.length ?? 0
                }
                try {
                    return await work()
                }
                catch (error) {
                    outer.cache = savepoint.cache
                    outer.mutations = savepoint.mutations
                    outer.dbQueries = savepoint.dbQueries
                    const undone = (outer.after ?? []).splice(savepoint.after).reverse()
                    for (const { onRollback } of undone) {
                        try { await onRollback?.() } catch (err) { logger?.warn?.({ err: describeError(err) }, 'transaction rollback work failed') }
                    }
                    throw error
                }
            }
            // #3444: a peer transaction may save that peer's session; note the
            // user before waiting, as the commit may land after a watch ends.
            // Other keys are noted at commit, from the mutations themselves.
            const peerUser = /^peer:(\d+)(?:_1)?\.\d+$/.exec(key || '')?.[1]
            const users = new Set(peerUser ? [peerUser] : [])
            noteUse(users)
            // hold the per-key mutex for the WHOLE transaction so same-key
            // transactions serialize instead of interleaving ratchet writes
            let releaseTxMutex
            const ctx = { cache: {}, mutations: {}, dbQueries: 0, closed: false, after: [] }
            let committed = false
            try {
                releaseTxMutex = await getTransactionMutex(key).acquire()
                const result = await txContext.run(ctx, async () => {
                    const result = await work()
                    // only reached when work() succeeded: a throw discards
                    // exactly this transaction's mutations, nobody else's
                    await commitTransaction(ctx)
                    return result
                })
                committed = true
                return result
            }
            finally {
                // #3578: after the commit (or the rollback), outside the
                // transaction, so what it reads is what was saved; the lock
                // is still held, so nothing of this key passes it. Work that
                // fails here does not undo a commit that already landed.
                ctx.closed = true
                const after = committed ? ctx.after : [...ctx.after].reverse()
                for (const entry of after) {
                    try { await (committed ? entry.onCommit : entry.onRollback)?.() }
                    catch (err) { logger?.warn?.({ err: describeError(err) }, 'transaction completion work failed') }
                }
                releaseTxMutex?.()
                noteEnd(users)
            }
        }
    }
    // #3444: runs work, and gives the users whose sessions may have changed
    // in the meantime (already running when it began, or started during it)
    withSessionWatch(keys, async (work) => {
        const users = new Set()
        for (const used of inUse) for (const user of used) users.add(user)
        watches.add(users)
        try {
            await work()
        } finally {
            watches.delete(users)
        }
        return users
    })
    if (!memberInsert(state)) return keys
    return withMemberInsert(keys, async (members) => {
        // inside a transaction the pairs are the transaction's to commit
        if (isInTransaction()) return undefined
        // the same locks a lid-mapping transaction and its commit take, in
        // the same order, so the insert cannot pass a remap either way
        return getTransactionMutex('lid-mapping').runExclusive(() =>
            getKeyTypeMutex('lid-mapping').runExclusive(async () => {
                let lastError
                for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
                    const insert = memberInsert(state)
                    if (!insert) return undefined
                    try {
                        return await insert(members)
                    } catch (error) {
                        lastError = error
                        logger?.warn?.(
                            { err: describeError(error), triesLeft: maxCommitRetries - attempt - 1 },
                            'failed to insert member pairs')
                        if (attempt < maxCommitRetries - 1) await generics_1.delay(delayBetweenTriesMs)
                    }
                }
                throw lastError
            }))
    })
}

// Returns the authenticated user's JID, or throws a Boom-401 if creds are not yet authenticated.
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
        serverProps: undefined,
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
