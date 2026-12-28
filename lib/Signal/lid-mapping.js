"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const lru_cache_1 = require("lru-cache")
const WABinary_1 = require("../WABinary")

const isLidJid = (jid) => WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser(jid)
const isPnJid = (jid) => WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)
const isUserId = (value) => typeof value === 'string' && /^\d+$/.test(value)

class LIDMappingStore {
    constructor(keys, onWhatsAppFunc, logger, onMappingUpdate) {
        this.mappingCache = new lru_cache_1.LRUCache({
            max: 10000, // bounded: two entries per mapped pair
            ttl: 7 * 24 * 60 * 60 * 1000, // 7 days
            ttlAutopurge: true
            // no updateAgeOnGet: a sliding TTL kept hot (possibly stale)
            // mappings alive forever
        })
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
    }
    /**
     * Store LID-PN mapping - USER LEVEL
     */
    async storeLIDPNMappings(pairs, options) {
        const logger = this.logger
        const wanted = new Map() // pnUser -> { lidUser, pnServer, lidServer }, last wins per batch
        const wantedByLid = new Map() // lidUser -> pnUser, last wins per batch
        for (const { lid, pn } of pairs || []) {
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
            const otherPnUser = wantedByLid.get(lidUser)
            if (otherPnUser && otherPnUser !== pnUser) wanted.delete(otherPnUser)
            const otherLidUser = wanted.get(pnUser)?.lidUser
            if (otherLidUser && otherLidUser !== lidUser) wantedByLid.delete(otherLidUser)
            wanted.set(pnUser, {
                lidUser,
                pnServer: pnDecoded.server === 'hosted' ? 'hosted' : 's.whatsapp.net',
                lidServer: lidDecoded.server === 'hosted.lid' ? 'hosted.lid' : 'lid'
            })
            wantedByLid.set(lidUser, pnUser)
        }
        if (!wanted.size) {
            return
        }
        // F2: read-decide-write inside ONE transaction (serialized on
        // the 'lid-mapping' key), so two concurrent remaps cannot both
        // decide from the same stale rows and leave forward/reverse
        // pointing at different people. Each write also records
        // provenance ({ lid, ts, source } under '<pn>_meta') and a
        // conflicting remap is logged, never silent -- legit remaps
        // (number/LID change) still apply, the server is their source.
        const cacheUpdates = []
        const emittedPairs = []
        // nested in a caller's transaction (e.g. migrateSession): our
        // writes commit or roll back with theirs, so cache/event side
        // effects must wait -- lookups re-read the store and repopulate
        const nestedInCallerTx = this.keys.isInTransaction?.() === true
        await this.keys.transaction(async () => {
            const ids = []
            for (const [pnUser, { lidUser }] of wanted) {
                ids.push(pnUser, `${lidUser}_reverse`)
            }
            const stored = await this.keys.get('lid-mapping', ids)
            const writes = {}
            for (const [pnUser, { lidUser, pnServer, lidServer }] of wanted) {
                const existingLidUser = stored[pnUser]
                const existingPnUser = stored[`${lidUser}_reverse`]
                if (existingLidUser === lidUser && existingPnUser === pnUser) {
                    cacheUpdates.push([pnUser, lidUser])
                    continue
                }
                if ((isUserId(existingLidUser) && existingLidUser !== lidUser)
                    || (isUserId(existingPnUser) && existingPnUser !== pnUser)) {
                    logger.warn(
                        { pnUser, lidUser, existingLidUser, existingPnUser, source: options?.source },
                        'LID-PN mapping conflict: remapping over an existing pair')
                }
                writes[pnUser] = lidUser
                writes[`${lidUser}_reverse`] = pnUser
                writes[`${pnUser}_meta`] = JSON.stringify({
                    lid: lidUser,
                    ts: Date.now(),
                    source: typeof options?.source === 'string' ? options.source.slice(0, 64) : 'unknown'
                })
                emittedPairs.push({ lid: `${lidUser}@${lidServer}`, pn: `${pnUser}@${pnServer}` })
                // Remap cleanup: the old LID's reverse row and the old PN's
                // forward row used to survive, so getPNForLID(oldLid) kept
                // returning this PN (and vice versa) after a remap.
                if (isUserId(existingLidUser) && existingLidUser !== lidUser) {
                    writes[`${existingLidUser}_reverse`] = null
                    cacheUpdates.push([null, existingLidUser])
                }
                if (isUserId(existingPnUser) && existingPnUser !== pnUser) {
                    writes[existingPnUser] = null
                    writes[`${existingPnUser}_meta`] = null
                    cacheUpdates.push([existingPnUser, null])
                }
                cacheUpdates.push([pnUser, lidUser])
            }
            if (Object.keys(writes).length) {
                logger.trace?.({ count: wanted.size }, 'storing LID-PN mappings')
                await this.keys.set({ 'lid-mapping': writes })
            }
        }, 'lid-mapping')
        // cache only after the write committed: caching inside the
        // transaction polluted the cache when the commit then failed
        for (const [pnUser, lidUser] of nestedInCallerTx ? [] : cacheUpdates) {
            if (pnUser && lidUser) {
                this.mappingCache.set(`pn:${pnUser}`, lidUser)
                this.mappingCache.set(`lid:${lidUser}`, pnUser)
                this.negativeCache.delete(`pn:${pnUser}`)
                this.negativeCache.delete(`lid:${lidUser}`)
            }
            else if (lidUser) {
                this.mappingCache.delete(`lid:${lidUser}`)
            }
            else if (pnUser) {
                this.mappingCache.delete(`pn:${pnUser}`)
            }
        }
        if (!nestedInCallerTx && options?.emit !== false && this.onMappingUpdate) {
            for (const mapping of emittedPairs) {
                try {
                    this.onMappingUpdate(mapping)
                } catch (err) {
                    // the pair is saved, so a failing listener must not fail the caller
                    logger.error({ err }, 'LID mapping listener failed')
                }
            }
        }
    }
    /** Cache/store only lookup (no USync). Returns lidUser or null. */
    async peekLIDUserForPN(pnUser) {
        const cached = this.mappingCache.get(`pn:${pnUser}`)
        if (isUserId(cached)) {
            return cached
        }
        if (this.negativeCache.has(`pn:${pnUser}`)) {
            return null
        }
        const stored = await this.keys.get('lid-mapping', [pnUser])
        const lidUser = stored[pnUser]
        if (isUserId(lidUser)) {
            // F2: verify the forward row against the reverse row, like
            // getPNForLID does -- a stale forward (left by an old remap)
            // points at a LID that now belongs to a different PN
            const reverse = await this.keys.get('lid-mapping', [`${lidUser}_reverse`])
            const reversePn = reverse[`${lidUser}_reverse`]
            if (isUserId(reversePn) && reversePn !== pnUser) {
                this.logger.warn('Dropping stale LID forward mapping')
                this.negativeCache.set(`pn:${pnUser}`, true)
                await this.keys.set({ 'lid-mapping': { [pnUser]: null, [`${pnUser}_meta`]: null } }).catch(() => { })
                return null
            }
            this.mappingCache.set(`pn:${pnUser}`, lidUser)
            return lidUser
        }
        if (lidUser !== undefined && lidUser !== null) {
            this.logger.warn('Ignoring corrupt LID mapping value in store')
        }
        return null
    }
    /**
     * Get LID for PN - Returns device-specific LID based on user mapping.
     * opts.usync === false: cache/store only, never a network lookup.
     */
    async getLIDForPN(pn, opts) {
        if (!isPnJid(pn)) return null
        const decoded = WABinary_1.jidDecode(pn)
        if (!decoded?.user) return null
        const pnUser = decoded.user
        let lidUser = await this.peekLIDUserForPN(pnUser)
        if (!lidUser) {
            if (opts?.usync === false || opts?.useUSync === false || this.negativeCache.has(`pn:${pnUser}`)) {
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
            // F2: only entries naming THIS PN count, and two different
            // LIDs for it are ambiguous -- taking the first reply
            // unchecked stored wrong mappings from reordered replies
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
                this.negativeCache.set(`pn:${pnUser}`, true)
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
    /**
     * Get PN for LID - USER LEVEL with device construction
     */
    async getPNForLID(lid) {
        if (!isLidJid(lid)) return null
        const decoded = WABinary_1.jidDecode(lid)
        if (!decoded?.user) return null
        const lidUser = decoded.user
        let pnUser = this.mappingCache.get(`lid:${lidUser}`)
        if (!isUserId(pnUser)) {
            if (this.negativeCache.has(`lid:${lidUser}`)) {
                return null
            }
            const stored = await this.keys.get('lid-mapping', [`${lidUser}_reverse`])
            pnUser = stored[`${lidUser}_reverse`]
            if (!isUserId(pnUser)) {
                this.negativeCache.set(`lid:${lidUser}`, true)
                return null
            }
            // verify the reverse row against the forward row: a stale
            // reverse (left by an old remap) points at a PN that now
            // maps to a different LID, and must not be trusted
            const forward = await this.keys.get('lid-mapping', [pnUser])
            if (forward[pnUser] !== lidUser) {
                this.logger.warn('Dropping stale LID reverse mapping')
                this.mappingCache.delete(`lid:${lidUser}`)
                this.negativeCache.set(`lid:${lidUser}`, true)
                await this.keys.set({ 'lid-mapping': { [`${lidUser}_reverse`]: null } }).catch(() => {})
                return null
            }
            this.mappingCache.set(`lid:${lidUser}`, pnUser)
        }
        const lidDevice = decoded.device !== undefined ? decoded.device : 0
        return `${pnUser}:${lidDevice}@${WABinary_1.isHostedLidUser(lid) ? 'hosted' : 's.whatsapp.net'}`
    }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.LIDMappingStore = LIDMappingStore
