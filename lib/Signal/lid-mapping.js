"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const lru_cache_1 = require("lru-cache")
const WABinary_1 = require("../WABinary")
const { memberInsert } = require("../Utils/member-pairs")

const isLidJid = (jid) => WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser(jid)
const isPnJid = (jid) => WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)
const isUserId = (value) => typeof value === 'string' && /^\d+$/.test(value)

// #3444: the pairs that the store doesn't have, with each named device of a contact.
const newPairs = (pairs, stored) =>
    pairs
        .filter(({ pnUser, lidUser }) => stored[pnUser] !== lidUser)
        .flatMap(({ source, companions = [] }) => [source, ...companions.map(pn => ({ pn, lid: source.lid }))])

const sharesUser = (a, b) => {
    const [few, many] = a.size < b.size ? [a, b] : [b, a]
    for (const user of few.keys()) if (many.has(user)) return true
    return false
}

// #3625: one shared node per pair, so the least recently used pair leaves
// in both directions at once instead of one direction lingering. Failed-save
// markers are kept apart from the pairs, so the pair limit never drops them;
// they expire after three days. The fork's bound stays: 5,000 pairs is the
// old 10,000 entries. No sliding TTL: a read refreshes recency only, a hot
// (possibly stale) mapping must not live forever. Expiry is lazy (on read);
// the pair count is bounded either way.
const MAX_CACHED_PAIRS = 5000
const MAPPING_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const FAILED_TTL_MS = 3 * 24 * 60 * 60 * 1000 // 3 days
class LIDPairCache {
    constructor(maxPairs = MAX_CACHED_PAIRS) {
        this.maxPairs = maxPairs
        this.byPn = undefined
        this.byLid = undefined
        this.head = undefined
        this.tail = undefined
        this.count = 0
        this.failed = new Map() // pnUser -> { lidUser, exp }
    }
    get size() {
        return this.count + this.failed.size
    }
    get(key) {
        const [kind, user] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)]
        if (kind === 'failed') {
            const marker = this.failed.get(user)
            if (!marker) return undefined
            if (marker.exp <= Date.now()) {
                this.failed.delete(user)
                return undefined
            }
            return marker.lidUser
        }
        const node = kind === 'pn' ? this.byPn?.get(user) : this.byLid?.get(user)
        if (!node) return undefined
        const now = Date.now()
        const exp = kind === 'pn' ? node.pnExp : node.lidExp
        if (exp <= now) {
            // only this direction expired; the other may still be live
            if (kind === 'pn') {
                if (this.byPn?.get(user) === node) this.byPn.delete(user)
                node.pnExp = 0
                if (node.lidExp <= now) this.removeNode(node)
            } else {
                if (this.byLid?.get(user) === node) this.byLid.delete(user)
                node.lidExp = 0
                if (node.pnExp <= now) this.removeNode(node)
            }
            return undefined
        }
        this.moveToHead(node)
        return kind === 'pn' ? node.lid : node.pn
    }
    set(key, value) {
        const sep = key.indexOf(':')
        const kind = key.slice(0, sep)
        const user = key.slice(sep + 1)
        if (kind === 'failed') {
            if (this.failed.size >= 1000) {
                const now = Date.now()
                for (const [pnUser, marker] of this.failed) {
                    if (marker.exp <= now) this.failed.delete(pnUser)
                }
            }
            this.failed.set(user, { lidUser: value, exp: Date.now() + FAILED_TTL_MS })
            return
        }
        const pnUser = kind === 'pn' ? user : value
        const lidUser = kind === 'pn' ? value : user
        const byPn = (this.byPn ??= new Map())
        const byLid = (this.byLid ??= new Map())
        const exp = Date.now() + MAPPING_TTL_MS
        const pnNode = byPn.get(pnUser)
        const lidNode = byLid.get(lidUser)
        if (pnNode && pnNode === lidNode) {
            if (kind === 'pn') pnNode.pnExp = exp
            else pnNode.lidExp = exp
            this.moveToHead(pnNode)
            return
        }
        if (pnNode) this.removeNode(pnNode)
        if (lidNode && lidNode !== pnNode) this.removeNode(lidNode)
        if (this.count >= this.maxPairs && this.tail) this.removeNode(this.tail)
        const node = {
            pn: pnUser, lid: lidUser,
            pnExp: kind === 'pn' ? exp : 0,
            lidExp: kind === 'lid' ? exp : 0,
            prev: undefined, next: undefined
        }
        byPn.set(pnUser, node)
        byLid.set(lidUser, node)
        this.count++
        this.prepend(node)
    }
    delete(key) {
        const sep = key.indexOf(':')
        const kind = key.slice(0, sep)
        const user = key.slice(sep + 1)
        if (kind === 'failed') return this.failed.delete(user)
        const node = kind === 'pn' ? this.byPn?.get(user) : this.byLid?.get(user)
        if (!node) return false
        this.removeNode(node)
        return true
    }
    clear() {
        this.byPn = undefined
        this.byLid = undefined
        this.head = undefined
        this.tail = undefined
        this.count = 0
        this.failed.clear()
    }
    prepend(node) {
        node.prev = undefined
        node.next = this.head
        if (this.head) this.head.prev = node
        else this.tail = node
        this.head = node
    }
    unlink(node) {
        const { prev, next } = node
        if (prev) prev.next = next
        else this.head = next
        if (next) next.prev = prev
        else this.tail = prev
        node.prev = undefined
        node.next = undefined
    }
    moveToHead(node) {
        if (this.head === node) return
        this.unlink(node)
        this.prepend(node)
    }
    removeNode(node) {
        if (this.byPn?.get(node.pn) === node) this.byPn.delete(node.pn)
        if (this.byLid?.get(node.lid) === node) this.byLid.delete(node.lid)
        node.pnExp = 0
        node.lidExp = 0
        this.unlink(node)
        this.count--
    }
}

class LIDMappingStore {
    constructor(keys, onWhatsAppFunc, logger, onMappingUpdate) {
        this.mappingCache = new LIDPairCache()
        // Negative cache: without it every lookup for an unmapped PN
        // fired a fresh USync query (and every unknown LID a store read)
        this.negativeCache = new lru_cache_1.LRUCache({
            max: 5000,
            ttl: 5 * 60 * 1000, // 5 minutes
            ttlAutopurge: true
        })
        this.keys = keys
        this.logger = logger || { warn() {}, debug() {}, trace() {}, info() {}, error() {} }
        this.onWhatsAppFunc = onWhatsAppFunc // needed to get LID from PN if not found
        this.onMappingUpdate = onMappingUpdate
        // #3444: the saves that may be changing the store right now, and for
        // each read still in use the saves that may have changed the store
        // since it began. A read must not cache what a concurrent save has
        // already replaced, and a save must re-read what another save changed.
        this.saving = new Set()
        this.reads = new Set()
    }
    // Original #3578: a lookup inside a transaction must not fill the
    // shared cache with a pair that was never saved, or one that has been
    // replaced in the meantime, and a pair saved inside one reaches the
    // cache and is reported only after the outer transaction commits.
    inTransaction() {
        return this.keys.isInTransaction?.() === true
    }
    // Call it before reading, and reads.delete when what was read isn't needed any more.
    startRead() {
        const savesSince = [...this.saving]
        this.reads.add(savesSince)
        return savesSince
    }
    // Reads rows, and remembers the pairs in them that no save has changed in the meantime.
    async readPairs(ids, toPair) {
        const isolated = this.inTransaction()
        const savesSince = this.startRead()
        try {
            let stored = (await this.keys.get('lid-mapping', ids)) || {}
            // #3625: a save that overlapped this read and has finished may
            // have replaced a pair whose new value already left the cache.
            // Prefer what the cache has, and read the store again for the rest.
            const finished = isolated ? [] : savesSince.filter(save => !this.saving.has(save))
            if (finished.length) {
                const reread = []
                for (const id of ids) {
                    const reverse = id.endsWith('_reverse')
                    const pnUser = reverse ? stored[id] : id
                    const lidUser = reverse ? id.slice(0, -'_reverse'.length) : stored[id]
                    const touched = finished.some(({ byPn, byLid }) =>
                        (isUserId(pnUser) && byPn.has(pnUser)) || (isUserId(lidUser) && byLid.has(lidUser)))
                    if (!touched) continue
                    const cached = reverse
                        ? this.mappingCache.get(`lid:${lidUser}`)
                        : this.mappingCache.get(`pn:${pnUser}`)
                    if (isUserId(cached)) {
                        if (stored[id] !== cached) stored = { ...stored, [id]: cached }
                    } else {
                        reread.push(id)
                    }
                }
                if (reread.length) {
                    const fresh = (await this.keys.get('lid-mapping', reread)) || {}
                    stored = { ...stored }
                    for (const id of reread) stored[id] = fresh[id]
                }
            }
            // #3675: a row counts only if the other direction names the same user;
            // a lone row (old remap, half-written pair) must not be trusted or cached
            const others = new Map()
            for (const id of ids) {
                const value = stored[id]
                if (!isUserId(value)) continue
                const { pnUser, lidUser } = toPair(id, value)
                if (!isUserId(pnUser) || !isUserId(lidUser)) continue
                others.set(id, id.endsWith('_reverse')
                    ? { key: pnUser, expected: lidUser }
                    : { key: `${lidUser}_reverse`, expected: pnUser })
            }
            if (others.size) {
                const back = (await this.keys.get('lid-mapping', [...new Set([...others.values()].map(o => o.key))])) || {}
                let known
                for (const [id, { key, expected }] of others) {
                    if (back[key] === expected) continue
                    known ??= { ...stored }
                    known[id] = undefined
                }
                if (known) stored = known
            }
            for (const id of ids) {
                if (isolated) break
                const value = stored[id]
                if (!isUserId(value)) continue
                const { pnUser, lidUser } = toPair(id, value)
                if (!isUserId(pnUser) || !isUserId(lidUser)) continue
                if (savesSince.some(({ byPn, byLid }) => byPn.has(pnUser) || byLid.has(lidUser))) continue
                this.mappingCache.set(`pn:${pnUser}`, lidUser)
                this.mappingCache.set(`lid:${lidUser}`, pnUser)
                this.negativeCache.delete(`pn:${pnUser}`)
                this.negativeCache.delete(`lid:${lidUser}`)
            }
            return stored
        } finally {
            this.reads.delete(savesSince)
        }
    }
    startSave(pairs, ownRead) {
        this.saving.add(pairs)
        for (const savesSince of this.reads) if (savesSince !== ownRead) savesSince.push(pairs)
    }
    // Is a save that touches this contact running right now?
    savingShares(pnUser, lidUser) {
        for (const { byPn, byLid } of this.saving) {
            if ((pnUser && byPn.has(pnUser)) || (lidUser && byLid.has(lidUser))) return true
        }
        return false
    }
    // Store LID-PN mapping - USER LEVEL.
    // #3444 options: moveSessions(newPairs) moves sessions of pairs the store
    // doesn't have yet and returns true if it moved (and saved) any, so this
    // save starts over against the committed state; fresh says the caller
    // knows these may be new members, so a store that can insert a whole
    // list in one step may do so (only for 16+ pairs, none of them cached).
    async storeLIDPNMappings(pairs, options) {
        const logger = this.logger
        if (!pairs?.length) return
        // Resolve conflicts before skipping cache hits. The last pair wins per PN and per LID.
        const byPn = new Map() // pnUser -> pair
        const byLid = new Map() // lidUser -> pnUser
        for (const source of pairs) {
            const { lid, pn } = source || {}
            const reversed = isPnJid(lid) && isLidJid(pn)
            if (!reversed && !(isLidJid(lid) && isPnJid(pn))) {
                logger.warn('Invalid LID-PN mapping pair, skipping')
                continue
            }
            const lidDecoded = WABinary_1.jidDecode(reversed ? pn : lid)
            const pnDecoded = WABinary_1.jidDecode(reversed ? lid : pn)
            const lidUser = lidDecoded?.user
            const pnUser = pnDecoded?.user
            if (!isUserId(lidUser) || !isUserId(pnUser)) {
                continue
            }
            const otherPn = byLid.get(lidUser)
            if (otherPn && otherPn !== pnUser) byPn.delete(otherPn)
            const previous = byPn.get(pnUser)
            if (previous && previous.lidUser !== lidUser) byLid.delete(previous.lidUser)
            // A device-specific occurrence can be the only way a get/set store
            // knows about that companion, even if the user appears again.
            let companions = previous?.companions
            if (previous && WABinary_1.jidDecode(previous.source.pn)?.device) {
                (companions ??= []).push(previous.source.pn)
            }
            byPn.set(pnUser, {
                companions,
                source: reversed ? { pn: lid, lid: pn } : source,
                pnUser,
                lidUser,
                pnServer: pnDecoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net',
                lidServer: lidDecoded.server === 'hosted.lid' ? 'hosted.lid' : 'lid'
            })
            byLid.set(lidUser, pnUser)
        }
        if (!byPn.size) return
        // nested in a caller's transaction (e.g. migrateSession): our writes commit or roll back with theirs, so cache/event
        // side effects must wait -- lookups re-read the store and repopulate. The one-step insert would also escape
        // that transaction, so it is never used from inside one.
        const nestedInCallerTx = this.keys.isInTransaction?.() === true
        // New pairs need both directions to find stale entries. Each user occurs at most once.
        const pending = []
        let insert = options?.fresh && !nestedInCallerTx ? memberInsert(this.keys) : undefined
        for (const pair of byPn.values()) {
            const { pnUser, lidUser } = pair
            if (!nestedInCallerTx && this.mappingCache.size) {
                const lid = this.mappingCache.get(`pn:${pnUser}`)
                const pn = this.mappingCache.get(`lid:${lidUser}`)
                const failed = this.mappingCache.get(`failed:${pnUser}`)
                if (lid === lidUser && pn === pnUser && failed !== lidUser) continue
                if (lid || pn || failed) insert = undefined
            }
            pending.push(pair)
        }
        if (!pending.length) return
        const saved = { byPn, byLid }
        let staged = false
        const savesSince = this.startRead()
        const isOutdated = () => savesSince.some(other => sharesUser(other.byPn, byPn) || sharesUser(other.byLid, byLid))
        let writes = []
        let known
        const cacheEvictions = new Set()
        try {
            if (insert && pending.length >= 16) {
                this.startSave(saved, savesSince)
                known = await insert(pending)
                // nothing was saved, so nobody has to read again because of it
                if (!known) this.saving.delete(saved)
            }
            if (known) {
                writes = pending
            } else {
                const readKeys = []
                for (const { pnUser, lidUser } of pending) readKeys.push(pnUser, `${lidUser}_reverse`)
                let stored = (await this.keys.get('lid-mapping', readKeys)) || {}
                // A session move immediately saves its pair. Re-read in that rare case
                // so remaps and failed saves are resolved against the committed state.
                const toMove = options?.moveSessions ? newPairs(pending, stored) : []
                if (toMove.length && (await options.moveSessions(toMove))) {
                    return await this.storeLIDPNMappings(pairs, { ...options, moveSessions: undefined })
                }
                // Stale key to the value it must still hold for deletion to be safe.
                const deletions = new Map()
                const warned = new Set()
                const compare = () => {
                    writes = []
                    deletions.clear()
                    for (const pair of pending) {
                        const { pnUser, lidUser } = pair
                        const savedLid = stored[pnUser]
                        const savedPn = stored[`${lidUser}_reverse`]
                        // #3578: inside a transaction the shared cache says
                        // nothing about what this transaction will save
                        const cachedLid = nestedInCallerTx ? undefined : this.mappingCache.get(`pn:${pnUser}`)
                        const cachedPn = nestedInCallerTx ? undefined : this.mappingCache.get(`lid:${lidUser}`)
                        // A failed write may have left the cache and store pointing to different users.
                        let stale = false
                        for (const old of [cachedLid, savedLid]) {
                            if (isUserId(old) && old !== lidUser) {
                                deletions.set(`${old}_reverse`, pnUser)
                                cacheEvictions.add(`lid:${old}`)
                                stale = true
                            }
                        }
                        for (const old of [cachedPn, savedPn]) {
                            if (isUserId(old) && old !== pnUser) {
                                deletions.set(old, lidUser)
                                cacheEvictions.add(`pn:${old}`)
                                stale = true
                            }
                        }
                        if (stale && !warned.has(pnUser)) {
                            warned.add(pnUser)
                            logger.warn(
                                { pnUser, lidUser, existingLidUser: savedLid, existingPnUser: savedPn, source: options?.source },
                                'LID-PN mapping conflict: remapping over an existing pair')
                        }
                        // A crash can leave only one direction in stores that save record by record, so both must be there.
                        const isSaved = savedLid === lidUser && savedPn === pnUser
                        if (!stale && isSaved && this.mappingCache.get(`failed:${pnUser}`) !== lidUser) {
                            if (!nestedInCallerTx) {
                                this.mappingCache.set(`pn:${pnUser}`, lidUser)
                                this.mappingCache.set(`lid:${lidUser}`, pnUser)
                                this.negativeCache.delete(`pn:${pnUser}`)
                                this.negativeCache.delete(`lid:${lidUser}`)
                            }
                            continue
                        }
                        writes.push(pair)
                    }
                }
                // Pairs that are saved already need no lock, so messages don't wait for each other here.
                if (!isOutdated()) {
                    compare()
                    if (!writes.length) return
                }
                try {
                    await this.keys.transaction(async () => {
                        // Only one save has this lock. If another one changed these contacts since the read, read them again.
                        if (isOutdated()) {
                            stored = (await this.keys.get('lid-mapping', readKeys)) || {}
                            compare()
                            if (!writes.length) return
                        }
                        const batchData = {}
                        // Only remove a stale entry that still points back.
                        if (deletions.size > 0) {
                            const verify = (await this.keys.get('lid-mapping', [...deletions.keys()])) || {}
                            for (const [key, expected] of deletions) {
                                if (verify[key] === expected) {
                                    batchData[key] = null
                                    // the provenance row goes with its forward row
                                    if (!key.endsWith('_reverse')) batchData[`${key}_meta`] = null
                                }
                            }
                        }
                        // An assignment in this batch takes precedence over a deletion.
                        for (const { pnUser, lidUser } of writes) {
                            batchData[pnUser] = lidUser
                            batchData[`${lidUser}_reverse`] = pnUser
                            batchData[`${pnUser}_meta`] = JSON.stringify({
                                lid: lidUser,
                                ts: Date.now(),
                                source: typeof options?.source === 'string' ? options.source.slice(0, 64) : 'unknown'
                            })
                        }
                        logger.trace?.({ count: writes.length }, 'storing LID-PN mappings')
                        this.startSave(saved, savesSince)
                        await this.keys.set({ 'lid-mapping': batchData })
                    }, 'lid-mapping')
                } catch (err) {
                    if (!nestedInCallerTx) {
                        for (const { pnUser, lidUser } of writes) this.mappingCache.set(`failed:${pnUser}`, lidUser)
                    }
                    throw err
                }
            }
            if (nestedInCallerTx && writes.length && this.keys.afterTransaction) {
                // #3578: publish after the outer transaction commits, and
                // only what is still saved then; a rollback publishes and
                // reports nothing. The save stays in `saving` until then,
                // so a read that overlaps it does not cache the old pair.
                const publish = async () => {
                    this.saving.delete(saved)
                    const readKeys = []
                    for (const { pnUser, lidUser } of writes) readKeys.push(pnUser, `${lidUser}_reverse`)
                    const storedNow = (await this.keys.get('lid-mapping', readKeys).catch(() => ({}))) || {}
                    for (const { pnUser, lidUser, pnServer, lidServer } of writes) {
                        if (storedNow[pnUser] !== lidUser || storedNow[`${lidUser}_reverse`] !== pnUser) continue
                        this.mappingCache.set(`pn:${pnUser}`, lidUser)
                        this.mappingCache.set(`lid:${lidUser}`, pnUser)
                        this.mappingCache.delete(`failed:${pnUser}`)
                        this.negativeCache.delete(`pn:${pnUser}`)
                        this.negativeCache.delete(`lid:${lidUser}`)
                        if (options?.emit !== false && this.onMappingUpdate) {
                            try {
                                this.onMappingUpdate({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
                            } catch (err) {
                                logger.error({ err }, 'LID mapping listener failed')
                            }
                        }
                    }
                }
                staged = this.keys.afterTransaction(publish, () => { this.saving.delete(saved) }) === true
            }
            // Update cache after successful DB write
            if (!nestedInCallerTx) {
                for (const key of cacheEvictions) {
                    this.mappingCache.delete(key)
                    const [kind, user] = key.split(':')
                    if (kind === 'pn' || kind === 'lid') this.negativeCache.delete(`${kind}:${user}`)
                }
                for (const { pnUser, lidUser } of writes) {
                    this.mappingCache.set(`pn:${pnUser}`, lidUser)
                    this.mappingCache.set(`lid:${lidUser}`, pnUser)
                    this.mappingCache.delete(`failed:${pnUser}`)
                    this.negativeCache.delete(`pn:${pnUser}`)
                    this.negativeCache.delete(`lid:${lidUser}`)
                }
            }
        } finally {
            if (!staged) this.saving.delete(saved)
            this.reads.delete(savesSince)
        }
        if (!nestedInCallerTx && options?.emit !== false && this.onMappingUpdate) {
            for (const { pnUser, lidUser, pnServer, lidServer } of writes) {
                if (known?.has(pnUser)) continue
                try {
                    this.onMappingUpdate({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
                } catch (err) {
                    // the pair is saved, so a failing listener must not fail the caller
                    logger.error({ err }, 'LID mapping listener failed')
                }
            }
        }
    }
    // Cache/store only lookup (no USync). Returns lidUser or null.
    async peekLIDUserForPN(pnUser) {
        if (this.inTransaction()) {
            const stored = await this.readPairs([pnUser], (id, lidUser) => ({ pnUser: id, lidUser }))
            const lidUser = stored[pnUser]
            if (!isUserId(lidUser)) return null
            const reverse = await this.readPairs([`${lidUser}_reverse`],
                (key, reversePn) => ({ pnUser: reversePn, lidUser: key.slice(0, -'_reverse'.length) }))
            return reverse[`${lidUser}_reverse`] === pnUser ? lidUser : null
        }
        const cached = this.mappingCache.get(`pn:${pnUser}`)
        if (isUserId(cached)) {
            return cached
        }
        if (this.negativeCache.has(`pn:${pnUser}`)) {
            return null
        }
        const stored = await this.readPairs([pnUser], (id, lidUser) => ({ pnUser: id, lidUser }))
        // #3625: a save overlapping the read may have left a newer pair in the cache
        const lidUser = this.mappingCache.get(`pn:${pnUser}`) || stored[pnUser]
        if (isUserId(lidUser)) {
            // F2: verify the forward row against the reverse row, like getPNForLID does -- a stale forward (left by an old remap)
            // points at a LID that now belongs to a different PN
            const reverse = await this.readPairs([`${lidUser}_reverse`],
                (key, reversePn) => ({ pnUser: reversePn, lidUser: key.slice(0, -'_reverse'.length) }))
            const reversePn = reverse[`${lidUser}_reverse`]
            if (isUserId(reversePn) && reversePn !== pnUser) {
                if (this.savingShares(pnUser, lidUser)) {
                    // a save is changing this contact right now: what was read
                    // may be half of it, so neither delete nor remember it
                    this.mappingCache.delete(`pn:${pnUser}`)
                    this.mappingCache.delete(`lid:${lidUser}`)
                    return lidUser
                }
                this.logger.warn('Dropping stale LID forward mapping')
                this.mappingCache.delete(`pn:${pnUser}`)
                this.mappingCache.delete(`lid:${lidUser}`)
                this.negativeCache.set(`pn:${pnUser}`, true)
                await this.keys.set({ 'lid-mapping': { [pnUser]: null, [`${pnUser}_meta`]: null } }).catch(() => { })
                return null
            }
            return lidUser
        }
        if (lidUser !== undefined && lidUser !== null) {
            this.logger.warn('Ignoring corrupt LID mapping value in store')
        }
        return null
    }
    // Get LID for PN - Returns device-specific LID based on user mapping.
    async getLIDForPN(pn, opts) {
        if (!isPnJid(pn)) return null
        const decoded = WABinary_1.jidDecode(pn)
        if (!decoded?.user) return null
        const pnUser = decoded.user
        let lidUser = await this.peekLIDUserForPN(pnUser)
        if (!lidUser) {
            if (opts?.usync === false || opts?.useUSync === false || (!this.inTransaction() && this.negativeCache.has(`pn:${pnUser}`))) {
                return null
            }
            // Not in cache/store - try USync
            let results
            try {
                results = await this.onWhatsAppFunc?.(pn)
            }
            catch (error) {
                // a USync failure is not "no mapping": do not throw into
                // encrypt paths, but do not negative-cache it either
                this.logger.warn({ err: error }, 'LID lookup via USync failed')
                return null
            }
            // F2: only entries naming THIS PN count, and two different LIDs for it are ambiguous -- taking the first reply unchecked
            // stored wrong mappings from reordered replies
            const lidUsers = new Set()
            for (const result of results || []) {
                if (!result?.exists || !result.lid || !isLidJid(result.lid)) continue
                const resultPnUser = result.jid ? WABinary_1.jidDecode(result.jid)?.user : undefined
                const resultPnServer = result.jid ? WABinary_1.jidDecode(result.jid)?.server : undefined
                if (resultPnUser !== pnUser || (resultPnServer !== 's.whatsapp.net' && resultPnServer !== 'hosted')) continue
                const candidate = WABinary_1.jidDecode(result.lid)?.user
                if (isUserId(candidate)) lidUsers.add(candidate)
            }
            if (lidUsers.size > 1) {
                this.logger.warn({ pnUser, count: lidUsers.size }, 'ambiguous LID replies for PN, refusing to store a mapping')
                return null
            }
            lidUser = [...lidUsers][0]
            if (!isUserId(lidUser)) {
                if (!this.inTransaction() && !this.savingShares(pnUser)) this.negativeCache.set(`pn:${pnUser}`, true)
                return null
            }
            // persist with provenance, not just cache: a cache-only
            // mapping vanished on restart and re-ran USync every time
            await this.storeLIDPNMappings(
                [{ lid: `${lidUser}@lid`, pn: `${pnUser}@s.whatsapp.net` }],
                { source: 'usync' }).catch(err =>
                this.logger.warn({ err }, 'failed to persist USync LID mapping'))
        }
        const pnDevice = decoded.device !== undefined ? decoded.device : 0
        return `${lidUser}:${pnDevice}@${WABinary_1.isHostedPnUser(pn) ? 'hosted.lid' : 'lid'}`
    }
    // #3444: batch form of getLIDForPN. With useUSync false this is one store
    // read for every number the cache doesn't know; returns the pairs found.
    async getLIDsForPNs(pns, opts) {
        const wanted = []
        for (const pn of pns || []) {
            if (!isPnJid(pn)) continue
            const decoded = WABinary_1.jidDecode(pn)
            if (decoded?.user) wanted.push({ pn, decoded, pnUser: decoded.user })
        }
        const found = new Map() // pnUser -> lidUser
        const pending = []
        const isolated = this.inTransaction()
        for (const item of wanted) {
            const cached = isolated ? undefined : this.mappingCache.get(`pn:${item.pnUser}`)
            if (isUserId(cached)) found.set(item.pnUser, cached)
            else if (isolated || !this.negativeCache.has(`pn:${item.pnUser}`)) pending.push(item)
        }
        if (pending.length) {
            const pnUsers = [...new Set(pending.map(item => item.pnUser))]
            const stored = await this.readPairs(pnUsers, (pnUser, lidUser) => ({ pnUser, lidUser }))
            for (const { pnUser } of pending) {
                const lidUser = (isolated ? undefined : this.mappingCache.get(`pn:${pnUser}`)) || stored[pnUser]
                if (isUserId(lidUser)) found.set(pnUser, lidUser)
            }
        }
        const results = []
        for (const { pn, decoded, pnUser } of wanted) {
            let lidUser = found.get(pnUser)
            if (!lidUser && opts?.useUSync !== false && opts?.usync !== false) {
                const lid = await this.getLIDForPN(pn, opts).catch(() => null)
                lidUser = lid ? WABinary_1.jidDecode(lid)?.user : undefined
            }
            if (isUserId(lidUser)) {
                const device = decoded.device !== undefined ? decoded.device : 0
                results.push({
                    pn,
                    lid: `${lidUser}:${device}@${WABinary_1.isHostedPnUser(pn) ? 'hosted.lid' : 'lid'}`
                })
            }
        }
        return results
    }
    // Get PN for LID - USER LEVEL with device construction
    async getPNForLID(lid) {
        if (!isLidJid(lid)) return null
        const decoded = WABinary_1.jidDecode(lid)
        if (!decoded?.user) return null
        const lidUser = decoded.user
        if (this.inTransaction()) {
            const stored = await this.readPairs([`${lidUser}_reverse`],
                (key, reversePn) => ({ pnUser: reversePn, lidUser: key.slice(0, -'_reverse'.length) }))
            const pnUser = stored[`${lidUser}_reverse`]
            if (!isUserId(pnUser)) return null
            const forward = await this.readPairs([pnUser], (id, forwardLid) => ({ pnUser: id, lidUser: forwardLid }))
            if (forward[pnUser] !== lidUser) return null
            const device = decoded.device !== undefined ? decoded.device : 0
            return `${pnUser}:${device}@${WABinary_1.isHostedLidUser(lid) ? 'hosted' : 's.whatsapp.net'}`
        }
        let pnUser = this.mappingCache.get(`lid:${lidUser}`)
        if (!isUserId(pnUser)) {
            if (this.negativeCache.has(`lid:${lidUser}`)) {
                return null
            }
            const stored = await this.readPairs([`${lidUser}_reverse`],
                (key, reversePn) => ({ pnUser: reversePn, lidUser: key.slice(0, -'_reverse'.length) }))
            pnUser = this.mappingCache.get(`lid:${lidUser}`) || stored[`${lidUser}_reverse`]
            if (!isUserId(pnUser)) {
                if (!this.savingShares(undefined, lidUser)) this.negativeCache.set(`lid:${lidUser}`, true)
                return null
            }
            // verify the reverse row against the forward row: a stale reverse (left by an old remap) points at a PN that now maps to
            // a different LID, and must not be trusted
            const forward = await this.readPairs([pnUser], (id, forwardLid) => ({ pnUser: id, lidUser: forwardLid }))
            if (forward[pnUser] !== lidUser) {
                if (this.savingShares(pnUser, lidUser)) {
                    this.mappingCache.delete(`lid:${lidUser}`)
                    this.mappingCache.delete(`pn:${pnUser}`)
                    return `${pnUser}:${decoded.device !== undefined ? decoded.device : 0}@${WABinary_1.isHostedLidUser(lid) ? 'hosted' : 's.whatsapp.net'}`
                }
                this.logger.warn('Dropping stale LID reverse mapping')
                this.mappingCache.delete(`lid:${lidUser}`)
                this.mappingCache.delete(`pn:${pnUser}`)
                this.negativeCache.set(`lid:${lidUser}`, true)
                await this.keys.set({ 'lid-mapping': { [`${lidUser}_reverse`]: null } }).catch(() => {})
                return null
            }
        }
        const lidDevice = decoded.device !== undefined ? decoded.device : 0
        return `${pnUser}:${lidDevice}@${WABinary_1.isHostedLidUser(lid) ? 'hosted' : 's.whatsapp.net'}`
    }
    close() {
        this.mappingCache.clear()
        this.negativeCache.clear()
    }
}

// Capture the implementations at load time. Applications can replace either method.
const storeMappings = LIDMappingStore.prototype.storeLIDPNMappings
const readMappings = LIDMappingStore.prototype.getLIDsForPNs
const storesMemberPairs = (store) =>
    !!store && store.storeLIDPNMappings === storeMappings && store.getLIDsForPNs === readMappings

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.LIDMappingStore = LIDMappingStore
exports.LIDPairCache = LIDPairCache
exports.storesMemberPairs = storesMemberPairs
