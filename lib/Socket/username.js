"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.makeUsernameSocket = void 0

const node_cache_1 = require("@cacheable/node-cache")
const NodeCache = node_cache_1.default || node_cache_1
const { executeWMexQuery } = require("./mex")
const { USyncQuery, USyncUser } = require("../WAUSync")
const { makeNewsletterSocket } = require("./newsletter")
const { DEFAULT_CACHE_TTLS } = require("../Defaults")
const { isLidUser, isJidUser, jidNormalizedUser } = require("../WABinary")
const { UsernameInvalidError, UsernameResolutionError } = require("../Types/Username")
const { createKnownUsernames, normalizeUsername, usernameOwner, validateUsername } = require("../Utils/username")

const USERNAME_QUERY_IDS = {
    CHECK: '26124072630599518',
	CHECK_MULTI: '27134626522840286',
	SET: '27108705368767936',
	GET: '32618050064506055',
	GET_RECOMMENDATIONS: '26077456248616957',
	PIN_SET: '25529696019976770'
}
const USERNAME_CHECK_RESULT = { SUCCESS: 'SUCCESS', INVALID: 'INVALID' }
const USERNAME_SOURCE = { FB: 'FB', IG: 'IG', USER_INPUT: 'USER_INPUT', SUGGESTION: 'SUGGESTION' }

const makeUsernameSocket = (config) => {
    const sock = makeNewsletterSocket(config)
    const { query, generateMessageTag, executeUSyncQuery, signalRepository, logger, ev, authState } = sock
    const usernameCache = config.usernameCache || new NodeCache({ stdTTL: DEFAULT_CACHE_TTLS.USERNAME, useClones: false })
    const mexQuery = (variables, queryId, dataPath) => executeWMexQuery(variables, queryId, dataPath, query, generateMessageTag)

    const checkUsername = async (username, includeSuggestions = true) => {
        if (!USERNAME_QUERY_IDS.CHECK) throw new Error('Username CHECK query_id not configured — capture a live WA session to obtain it')
        const data = await mexQuery({ username, include_suggestions: includeSuggestions }, USERNAME_QUERY_IDS.CHECK, 'xwa2_username_check')
        return data?.result === USERNAME_CHECK_RESULT.SUCCESS ? { available: true, username } : { available: false, username, suggestions: data?.suggestions ?? [], rejectionReasons: data?.rejection_reasons ?? [], suggestionsEligible: data?.suggestions_eligible ?? true }
    }
    const setUsername = async (username, options = {}) => {
        if (!USERNAME_QUERY_IDS.SET) throw new Error('Username SET query_id not configured — capture a live WA session to obtain it')
        const { source = USERNAME_SOURCE.USER_INPUT, sessionId, pin } = options
        return mexQuery({ username, reserved: false, source, ...(sessionId ? { session_id: sessionId } : {}), ...(pin ? { pin } : {}) }, USERNAME_QUERY_IDS.SET, 'xwa2_username_set')
    }
    const deleteUsername = async () => mexQuery({ username: null }, USERNAME_QUERY_IDS.SET, 'xwa2_username_delete')
    // #3183: { username, state, key }; 404 / empty info means no username, not an error.
    // Keeps creds.me.username in sync. Our GET doc_id stays (richer, Argo-decoded).
    const getUsername = async () => {
        try {
            const data = await mexQuery({}, USERNAME_QUERY_IDS.GET, 'xwa2_username_get')
            const info = data?.username_info ?? data
            const username = info?.username ? normalizeUsername(info.username) : null
            if (authState?.creds?.me && authState.creds.me.username !== (username ?? undefined)) {
                ev?.emit('creds.update', { me: { ...authState.creds.me, username: username ?? undefined } })
            }
            return {
                username,
                state: info?.state === 'ACTIVE' || info?.state === 'RESERVED' ? info.state : null,
                key: info?.pin ?? info?.key ?? null
            }
        } catch (error) {
            if (error?.output?.statusCode === 404) return { username: null, state: null, key: null }
            throw error
        }
    }
    const getMyUsername = async () => (await getUsername()).username
    const isUsernameKey = (key) => /^([0-9]{4}|[A-Z0-9]{6})$/.test(String(key ?? ''))
    const setUsernamePin = async (pin) => {
        if (!isUsernameKey(pin)) throw new Error('Invalid username key, expected 4 digits or 6 uppercase letters and digits')
        return mexQuery({ pin }, USERNAME_QUERY_IDS.PIN_SET, 'xwa2_username_pin_set')
    }
    // #3183: empty variables remove the key (WAWebMexSetUsernameKeyJob)
    const removeUsernamePin = async () => mexQuery({}, USERNAME_QUERY_IDS.PIN_SET, 'xwa2_username_pin_set')
    const removeUsernameKey = removeUsernamePin
    const setUsernameKey = setUsernamePin
    const removeUsername = deleteUsername
    // #3185: emit learned usernames once until they change (contacts.update, LID-keyed)
    // #3334: capped at 5000 with oldest-first eviction (the old code cleared
    // the whole map past 5000, so every username was re-emitted after that)
    const knownUsernames = createKnownUsernames({ shouldIgnoreJid: config.shouldIgnoreJid })
    const learnUsernames = (updates) => {
        const contacts = knownUsernames.learn(updates)
        if (contacts.length) ev?.emit('contacts.update', contacts)
        return contacts
    }
    // remember the usernames of synced contacts, which reach the app without
    // going through learnUsernames, so a later removal is still detected.
    // Not ev.on: a message handled while the buffer holds these events must
    // already know the username (#3334 tap).
    if (typeof ev?.tap === 'function') {
        ev.tap((events) => {
            knownUsernames.remember(events['contacts.upsert'] ?? [])
            knownUsernames.remember(events['messaging-history.set']?.contacts ?? [])
        })
    }
    /** the username of a user (without `@`), if it is known (#3296) */
    const getKnownUsername = (jid) => {
        const id = usernameOwner(jid)
        const { me } = authState.creds
        // setUsername and removeUsername only change the credentials
        if (me?.lid && id === usernameOwner(me.lid)) {
            return me.username ? normalizeUsername(me.username) : undefined
        }
        return knownUsernames.get(id)
    }
    const findUserByUsername = async (username, pin) => {
        const q = new USyncQuery().withContactProtocol(); const user = new USyncUser().withUsername(username); if (pin) user.withUsernameKey(pin); q.withUser(user)
        const entry = (await executeUSyncQuery(q))?.list?.[0]; if (!entry) return null; if (!entry.id) return { contact: false, keyRequired: true }; return { jid: entry.id, contact: entry.contact ?? false }
    }
    const fetchContactUsernames = async (...jids) => {
        const q = new USyncQuery().withUsernameProtocol()
        for (const jid of jids) q.withUser(new USyncUser().withId(jid))
        const list = ((await executeUSyncQuery(q))?.list ?? []).map(entry => ({
            ...entry,
            username: typeof entry.username === 'string' && entry.username ? entry.username : null
        }))
        learnUsernames(list)
        return list
    }
    // privacy exceptions carry usernames too (#3397); learn them like other lists
    const fetchPrivacyExceptions = async (category) => {
        const exceptions = await sock.fetchPrivacyExceptions(category)
        learnUsernames(exceptions.users.map(({ lid, username }) => ({ id: lid, username })))
        return exceptions
    }
    const checkUsernameMulti = async (usernames) => mexQuery({ usernames }, USERNAME_QUERY_IDS.CHECK_MULTI, 'xwa2_username_check_multi')
    const getUsernameRecommendations = async (source = null) => mexQuery(source ? { source } : {}, USERNAME_QUERY_IDS.GET_RECOMMENDATIONS, 'xwa2_username_get_recommendations')
    const setCache = async (key, value, ttl) => { await usernameCache.set(key, value, ttl) }
    const toResolution = (username, entry, extraPn) => {
        const lid = entry?.lid || (entry?.id && isLidUser(entry.id) ? entry.id : undefined)
        const rawPn = entry?.pn || extraPn || (entry?.id && isJidUser(entry.id) ? entry.id : undefined)
        const pn = rawPn ? jidNormalizedUser(rawPn) : undefined
        return { username, jid: pn || lid || entry?.id, ...(lid ? { lid } : {}), ...(pn ? { pn } : {}) }
    }
    const resolvePNForLID = async (lid) => {
        if (!lid || !isLidUser(lid)) return undefined
        if (signalRepository?.lidMapping?.getPNForLID) {
            try {
                const mappedPn = await signalRepository.lidMapping.getPNForLID(lid)
                if (mappedPn && isJidUser(mappedPn)) return jidNormalizedUser(mappedPn)
            } catch (e) {
                logger?.debug?.({ lid, err: e }, '[Username] Error fetching PN from lidMapping')
            }
        }
        // F2: a USync/onWhatsApp reply is only trusted for THIS lid when
        // the entry names it (lid or id field, canonical form). Taking
        // the first entry's PN unchecked stored a mapping for the wrong
        // person whenever the reply was reordered or for someone else;
        // two different PNs for the same lid are ambiguous and refused.
        const pnFromEntries = (entries) => {
            const wanted = jidNormalizedUser(lid)
            const pns = new Set()
            for (const entry of entries || []) {
                if (!entry || entry.error) continue
                const entryLid = entry.lid || (entry.id && isLidUser(entry.id) ? entry.id : undefined)
                if (!entryLid || jidNormalizedUser(entryLid) !== wanted) continue
                const pn = entry.pn || (entry.jid && isJidUser(entry.jid) ? entry.jid : undefined)
                    || (entry.id && isJidUser(entry.id) ? entry.id : undefined)
                if (pn) pns.add(jidNormalizedUser(pn))
            }
            if (pns.size > 1) {
                logger?.warn?.({ lid, count: pns.size }, '[Username] ambiguous PN replies for LID, refusing to store a mapping')
                return undefined
            }
            return [...pns][0]
        }
        const storeAndReturn = async (foundPn) => {
            if (!foundPn) return undefined
            if (signalRepository?.lidMapping?.storeLIDPNMappings) {
                await signalRepository.lidMapping.storeLIDPNMappings(
                    [{ pn: foundPn, lid }], { source: 'usync-username' })
            }
            return foundPn
        }
        if (typeof sock.onWhatsApp === 'function') {
            try {
                const foundPn = pnFromEntries(await sock.onWhatsApp(lid))
                if (foundPn) return await storeAndReturn(foundPn)
            } catch (e) {
                logger?.debug?.({ lid, err: e }, '[Username] Error fetching PN via onWhatsApp')
            }
        }
        try {
            const lidQuery = new USyncQuery().withContactProtocol().withLIDProtocol().withUser(new USyncUser().withId(lid).withLid(lid))
            const foundPn = pnFromEntries((await executeUSyncQuery(lidQuery))?.list)
            if (foundPn) return await storeAndReturn(foundPn)
        } catch (e) {
            logger?.debug?.({ lid, err: e }, '[Username] Error fetching PN via USync LID query')
        }
        return undefined
    }
    const resolveUsername = async (username) => {
        const normalized = validateUsername(normalizeUsername(username)); const cacheKey = `user:${normalized}`
        const cached = await usernameCache.get(cacheKey)
        if (cached) return cached.notFound ? null : { username: cached.username, jid: cached.jid, ...(cached.lid ? { lid: cached.lid } : {}), ...(cached.pn ? { pn: cached.pn } : {}) }
        try {
            // Username -> contact lookup is the established USync resolution path.
            // Keep this query minimal: adding LID/contact/username protocols together can
            // cause the live USync endpoint to ignore the request and time out.
            const q = new USyncQuery().withContactProtocol().withUser(new USyncUser().withUsername(normalized))
            const entry = (await executeUSyncQuery(q))?.list?.[0]
            if (!entry || entry.error || (!entry.id && !entry.lid && !entry.pn)) { await setCache(cacheKey, { username: normalized, notFound: true, resolvedAt: Date.now() }, DEFAULT_CACHE_TTLS.USERNAME_NEGATIVE); return null }
            let lid = entry.lid || (entry.id && isLidUser(entry.id) ? entry.id : undefined)
            let pn = entry.pn || (entry.id && isJidUser(entry.id) ? entry.id : undefined)
            if (lid && !pn) {
                pn = await resolvePNForLID(lid)
            }
            const resolution = toResolution(normalized, entry, pn)
            if (resolution.lid && resolution.pn && signalRepository?.lidMapping?.storeLIDPNMappings) await signalRepository.lidMapping.storeLIDPNMappings([{ pn: resolution.pn, lid: resolution.lid }])
            learnUsernames([{ id: resolution.lid || resolution.jid, username: normalized }]); await setCache(cacheKey, { ...resolution, resolvedAt: Date.now() }, DEFAULT_CACHE_TTLS.USERNAME); return resolution
        } catch (error) { if (error instanceof UsernameInvalidError) throw error; logger?.error?.({ username: normalized, err: error }, '[Username] Failed to resolve username'); throw new UsernameResolutionError(normalized, error) }
    }
    const resolveUsernames = async (usernames) => {
        if (!Array.isArray(usernames)) throw new UsernameInvalidError(String(usernames), 'Usernames must be an array')
        // No batch USync shape works for username -> contact lookup (verified
        // live 2026-12-16): contact protocol with >1 user is a 400
        // bad-request, and adding the username protocol hangs the query.
        // Resolve one by one through resolveUsername (cache + LID/PN mapping
        // included); sequential on purpose, no parallel burst at USync.
        const results = new Array(usernames.length).fill(null); const seen = new Map()
        for (let i = 0; i < usernames.length; i++) {
            let normalized; try { normalized = validateUsername(normalizeUsername(usernames[i])) } catch { continue }
            if (!seen.has(normalized)) seen.set(normalized, await resolveUsername(normalized))
            results[i] = seen.get(normalized)
        }
        return results
    }
    const onWhatsAppUsername = async (...usernames) => (await resolveUsernames(usernames.flat())).filter(Boolean)
    const invalidateUsername = async (username) => { await usernameCache.del(`user:${normalizeUsername(username)}`) }
    const refreshUsername = async (username) => { await invalidateUsername(username); return resolveUsername(username) }
    return { ...sock, fetchPrivacyExceptions, usernameCache, resolveUsername, resolveUsernames, onWhatsAppUsername, invalidateUsername, refreshUsername, checkUsername, checkUsernameMulti, setUsername, deleteUsername, removeUsername, getUsername, getMyUsername, getUsernameRecommendations, setUsernamePin, setUsernameKey, removeUsernamePin, removeUsernameKey, isUsernameKey, learnUsernames, getKnownUsername, findUserByUsername, fetchContactUsernames, fetchUsernames: fetchContactUsernames, USERNAME_QUERY_IDS, USERNAME_CHECK_RESULT, USERNAME_SOURCE }
}

exports.makeUsernameSocket = makeUsernameSocket
module.exports = { makeUsernameSocket }