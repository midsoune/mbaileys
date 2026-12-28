"use strict"
Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const chats_1 = require("./chats")
const { executeWMexQuery } = require("./mex")

const PARTICIPANT_ACTIONS = ['add', 'remove', 'promote', 'demote']
const REQUEST_ACTIONS = ['approve', 'reject']
const GROUP_SETTINGS = ['announcement', 'not_announcement', 'locked', 'unlocked']
const MEMBER_ADD_MODES = ['admin_add', 'all_member_add']
const MEMBER_SHARE_HISTORY_MODES = ['admin_share', 'all_member_share']
const MEMBER_LINK_MODES = ['admin_link', 'all_member_link']

// F25: metadata re-request batches were sized for 50000 participants
// in one IQ; 1000 keeps each stanza bounded without extra round trips
// for ordinary groups.
const MAX_BATCH_PARTICIPANTS = 1000
const DEFAULT_MAX_GROUP_PARTICIPANTS = 1024
const MAX_GROUP_SUBJECT_CHARS = 100
const MAX_GROUP_DESCRIPTION_CHARS = 512

// Splits truncated groups so each re-request batch stays under `max`
// participants; a larger group gets its own batch (#3320)
const batchBySize = (groups, max) => {
    const batches = []
    let total = Infinity
    for (const { jid, size } of groups) {
        if (total + size > max) {
            batches.push([])
            total = 0
        }
        batches[batches.length - 1].push(jid)
        total += size
    }
    return batches
}

const DEFAULT_GROUP_METADATA_CACHE_TTL_MS = 30000
const MAX_GROUP_METADATA_CACHE_ENTRIES = 500

const invalid = (message) => new boom_1.Boom(message, { statusCode: 400 })

const toFiniteNumber = (value) => {
    if (value === undefined || value === null || value === '') {
        return undefined
    }
    const num = typeof value === 'object' && typeof value.toNumber === 'function'
        ? value.toNumber()
        : Number(value)
    return Number.isFinite(num) ? num : undefined
}

const toPnJid = (value) => {
    if (WABinary_1.isPnUser(value) || WABinary_1.isHostedPnUser(value)) {
        return WABinary_1.jidNormalizedUser(value)
    }
    return typeof value === 'string' && /^\d+$/.test(value)
        ? `${value}@s.whatsapp.net`
        : undefined
}

const toLidJid = (value) => WABinary_1.isLidUser(value) || WABinary_1.isHostedLidUser(value)
    ? WABinary_1.jidNormalizedUser(value)
    : undefined

// A username is never a LID/PN jid and never purely numeric (that is a
// phone number). Accepts the explicit attr value, an '@name' target, or a
// bare name; anything else (123@lid, 123@s.whatsapp.net, digits) yields
// undefined instead of a bogus username derived from an identity jid.
const toUsername = (value) => {
    if (typeof value !== 'string') {
        return undefined
    }
    const name = value.trim().replace(/^@/, '').toLowerCase()
    if (!name || name.includes('@') || /^\d+$/.test(name)) {
        return undefined
    }
    return /^[a-z0-9][a-z0-9._]*[a-z0-9]$/.test(name) && !name.includes('..') && name.length <= 30
        ? name
        : undefined
}

const pickUsername = (...values) => {
    for (const value of values) {
        const username = toUsername(value)
        if (username) {
            return username
        }
    }
    return undefined
}

const requireGroupJid = (jid, name = 'jid') => {
    if (typeof jid === 'string' && jid && !jid.includes('@')) {
        return WABinary_1.jidEncode(jid, 'g.us')
    }
    if (!WABinary_1.isJidGroup(jid)) {
        throw invalid(`${name} must be a group JID (@g.us), got: ${jid}`)
    }
    return WABinary_1.jidNormalizedUser(jid)
}

// Participant input: PN/LID jid, bare phone digits, or an '@username'
// target. Anything else is a caller typo and must fail loudly instead of
// being sent to the server as a participant that can never match.
const normalizeParticipantInput = (jid) => {
    if (typeof jid !== 'string' || !jid.trim()) {
        throw invalid(`participant must be a non-empty JID string, got: ${jid}`)
    }
    const value = jid.trim()
    if (/^\d+$/.test(value)) {
        return `${value}@s.whatsapp.net`
    }
    if (value.startsWith('@')) {
        const username = toUsername(value)
        if (!username) {
            throw invalid(`invalid username participant: ${jid}`)
        }
        return `@${username}`
    }
    if (WABinary_1.isUserJid(value)) {
        return WABinary_1.jidNormalizedUser(value)
    }
    throw invalid(`participant must be a phone/LID JID or @username, got: ${jid}`)
}

const requireParticipants = (participants, { allowEmpty = false, maxParticipants } = {}) => {
    if (!Array.isArray(participants)) {
        throw invalid('participants must be an array of JIDs')
    }
    if (!allowEmpty && participants.length === 0) {
        throw invalid('participants must not be empty')
    }
    // F25: fan-out cap (config.maxGroupParticipants overrides)
    const cap = Number.isInteger(maxParticipants) && maxParticipants > 0
        ? Math.min(maxParticipants, 10000)
        : DEFAULT_MAX_GROUP_PARTICIPANTS
    if (participants.length > cap) {
        throw invalid(`participants exceeds the ${cap} participant limit (got ${participants.length})`)
    }
    return participants.map(normalizeParticipantInput)
}

const requireSubject = (subject) => {
    requireNonEmptyString(subject, 'subject')
    if (subject.length > MAX_GROUP_SUBJECT_CHARS) {
        throw invalid(`subject exceeds ${MAX_GROUP_SUBJECT_CHARS} characters`)
    }
    return subject
}

const requireDescription = (description) => {
    if (description !== undefined && description !== null &&
        typeof description === 'string' && description.length > MAX_GROUP_DESCRIPTION_CHARS) {
        throw invalid(`description exceeds ${MAX_GROUP_DESCRIPTION_CHARS} characters`)
    }
    return description
}

const requireEnum = (value, allowed, name) => {
    if (!allowed.includes(value)) {
        throw invalid(`${name} must be one of ${allowed.join(', ')}, got: ${value}`)
    }
    return value
}

const requireNonEmptyString = (value, name) => {
    if (typeof value !== 'string' || !value.trim()) {
        throw invalid(`${name} must be a non-empty string`)
    }
    return value
}

// 0/null/undefined/false disables ephemeral (existing behaviour); any
// other value must be a positive whole number of seconds. NaN or a typo
// must throw here, not reach the server as expiration="NaN".
const normalizeEphemeralExpiration = (value, name = 'ephemeralExpiration') => {
    if (value === undefined || value === null || value === false || value === 0 || value === '0') {
        return 0
    }
    const num = toFiniteNumber(value)
    if (num === undefined || num <= 0 || !Number.isInteger(num)) {
        throw invalid(`${name} must be a positive integer number of seconds, or 0 to disable, got: ${value}`)
    }
    return num
}

// Surface a server <error> node (or a missing expected node) as a Boom
// with the server code, instead of silently returning undefined/[] that
// callers cannot tell apart from a legitimately empty result.
const throwIfErrorNode = (result, context) => {
    const errorNode = result && WABinary_1.getBinaryNodeChild(result, 'error')
    if (errorNode) {
        const code = toFiniteNumber(errorNode.attrs?.code) || 500
        const text = errorNode.attrs?.text || `${context} failed`
        throw new boom_1.Boom(text, { statusCode: code, data: errorNode })
    }
}

const requireNode = (result, tag, context) => {
    throwIfErrorNode(result, context)
    const node = result && WABinary_1.getBinaryNodeChild(result, tag)
    if (!node) {
        throw new boom_1.Boom(`Invalid ${context} response: missing <${tag}> node`, { data: result })
    }
    return node
}

const makeGroupsSocket = (config) => {
    const sock = chats_1.makeChatsSocket(config)
    const { authState, ev, query, upsertMessage } = sock
    const logger = config?.logger

    /**
     * Low-level w:g2 IQ query. This is the raw escape hatch every group
     * API below is built on; prefer the named APIs. `type` is 'get' or
     * 'set', `jid` is the group JID (or '@g.us' for account-level group
     * queries such as create/invite), and `content` is the array of
     * binary nodes sent inside the IQ. Resolves with the raw result
     * node; server errors reject through the socket query layer.
     */
    const groupQuery = async (jid, type, content) => {
        requireNonEmptyString(jid, 'jid')
        requireEnum(type, ['get', 'set'], 'type')
        if (!Array.isArray(content)) {
            throw invalid('content must be an array of binary nodes')
        }
        return query({
            tag: 'iq',
            attrs: {
                type,
                xmlns: 'w:g2',
                to: jid,
            },
            content
        })
    }

    // Persist every LID<->PN pair the server just gave us (participants,
    // owner, subject/description owners, participant-update results), so
    // later LID-addressed messages resolve without another query.
    // Failures are logged, never silently swallowed, but do not fail the
    // group call that produced the pairs.
    const storeLidMappings = async (pairs, context) => {
        const byLid = new Map()
        for (const pair of pairs || []) {
            const lid = toLidJid(pair?.lid)
            const pn = toPnJid(pair?.pn || pair?.phoneNumber)
            if (!lid || !pn) {
                continue
            }
            const existing = byLid.get(lid)
            if (existing && existing.pn !== pn) {
                logger?.warn?.({ lid, kept: existing.pn, ignored: pn, context }, 'conflicting LID/PN pair from group data, keeping first')
                continue
            }
            byLid.set(lid, { lid, pn })
        }
        if (byLid.size === 0) {
            return
        }
        const store = sock.signalRepository?.lidMapping?.storeLIDPNMappings
        if (typeof store !== 'function') {
            logger?.debug?.({ count: byLid.size, context }, 'no LID mapping store available, group LID/PN pairs not persisted')
            return
        }
        try {
            await store.call(sock.signalRepository.lidMapping, [...byLid.values()])
        } catch (err) {
            logger?.warn?.({ err, count: byLid.size, context }, 'failed to store group LID/PN mappings')
        }
    }

    const collectMetadataLidPairs = (metadataList) => {
        const pairs = []
        for (const metadata of metadataList || []) {
            if (!metadata) {
                continue
            }
            pairs.push(
                { lid: metadata.ownerLid, pn: metadata.ownerPn },
                { lid: metadata.subjectOwnerLid, pn: metadata.subjectOwnerPn },
                { lid: metadata.descOwnerLid, pn: metadata.descOwnerPn }
            )
            for (const p of metadata.participants || []) {
                pairs.push({ lid: p.lid, pn: p.phoneNumber || p.pn })
            }
        }
        return pairs
    }

    const storeMetadataLidMappings = (metadataList, context) =>
        storeLidMappings(collectMetadataLidPairs(metadataList), context)

    // Short-lived metadata cache + in-flight dedupe. Safe by construction:
    // entries live at most groupMetadataCacheTTLms (config, default 30s,
    // 0 disables caching but keeps dedupe), every mutating API below and
    // every incoming w:gp2 notification invalidates the group, and
    // callers always receive a clone so they cannot poison the cache.
    // groupMetadata(jid, { forceRefresh: true }) bypasses the cache;
    // clearGroupMetadataCache(jid?) drops one group or all of them.
    const metadataCache = new Map()
    const metadataInFlight = new Map()
    const cacheTtlMs = Number.isFinite(config?.groupMetadataCacheTTLms)
        ? Math.max(0, config.groupMetadataCacheTTLms)
        : DEFAULT_GROUP_METADATA_CACHE_TTL_MS
    const cloneMetadata = (metadata) => typeof structuredClone === 'function'
        ? structuredClone(metadata)
        : JSON.parse(JSON.stringify(metadata))

    const cacheMetadata = (metadata) => {
        if (cacheTtlMs <= 0 || !metadata?.id) {
            return
        }
        metadataCache.delete(metadata.id)
        metadataCache.set(metadata.id, { metadata: cloneMetadata(metadata), expiresAt: Date.now() + cacheTtlMs })
        while (metadataCache.size > MAX_GROUP_METADATA_CACHE_ENTRIES) {
            metadataCache.delete(metadataCache.keys().next().value)
        }
    }

    const clearGroupMetadataCache = (jid) => {
        if (jid === undefined || jid === null) {
            metadataCache.clear()
            metadataInFlight.clear()
            return
        }
        const id = requireGroupJid(jid)
        metadataCache.delete(id)
        metadataInFlight.delete(id)
    }

    const groupMetadata = async (jid, options = {}) => {
        const id = requireGroupJid(jid)
        const forceRefresh = options === true || !!options?.forceRefresh || !!options?.refresh
        if (!forceRefresh && cacheTtlMs > 0) {
            const hit = metadataCache.get(id)
            if (hit && hit.expiresAt > Date.now()) {
                return cloneMetadata(hit.metadata)
            }
            if (hit) {
                metadataCache.delete(id)
            }
        }
        const pending = metadataInFlight.get(id)
        if (pending) {
            return cloneMetadata(await pending)
        }
        const request = (async () => {
            const result = await groupQuery(id, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
            const metadata = extractGroupMetadata(result)
            await storeMetadataLidMappings([metadata], 'groupMetadata')
            cacheMetadata(metadata)
            return metadata
        })()
        metadataInFlight.set(id, request)
        try {
            return cloneMetadata(await request)
        } finally {
            if (metadataInFlight.get(id) === request) {
                metadataInFlight.delete(id)
            }
        }
    }

    /**
     * #3395: fetch metadata for specific groups in one w:g2 query
     * (up to 10,000 JIDs), without listing every participating group.
     * Resolves { groups, errors, truncated, missing }: complete
     * metadata by JID, groups WhatsApp refused ({ jid, status }),
     * very large groups returned without participants ({ jid, size },
     * read those with groupMetadata), and requested JIDs the answer
     * left out. Duplicate JIDs are asked once; groups that were not
     * requested are ignored. Results feed the metadata cache and the
     * LID/PN store like groupMetadata does.
     */
    // WA Web group info MEX (sniffer 2026-12-26): username/membership form/group keys flags
    const getGroupMexInfo = async (jid, options = {}) => executeWMexQuery(
        {
            id: requireGroupJid(jid),
            query_context: options.queryContext ?? 'UNKNOWN',
            include_username: options.includeUsername ?? true,
            include_membership_form: options.includeMembershipForm ?? false,
            include_group_keys: options.includeGroupKeys ?? false
        },
        '39992921546989318',
        undefined,
        query,
        sock.generateMessageTag
    )
    const groupMetadataBatch = async (jids) => {
        if (!Array.isArray(jids)) {
            throw invalid('jids must be an array of group JIDs')
        }
        const requested = [...new Set(jids.map(jid => requireGroupJid(jid)))]
        if (requested.length > 10000) {
            throw invalid(`too many groups in a batch: ${requested.length} (max 10000)`)
        }
        const groups = {}
        const errors = []
        const truncated = []
        const missing = new Set(requested)
        if (requested.length) {
            const result = await groupQuery('@g.us', 'get', [
                {
                    tag: 'query',
                    attrs: {},
                    content: requested.map(jid => ({ tag: 'group', attrs: { jid } }))
                }
            ])
            throwIfErrorNode(result, 'groupMetadataBatch')
            const groupsChild = WABinary_1.getBinaryNodeChild(result, 'groups')
            for (const groupNode of WABinary_1.getBinaryNodeChildren(groupsChild, 'group')) {
                const { id, error } = groupNode.attrs || {}
                if (!id) {
                    continue
                }
                const jid = id.includes('@') ? WABinary_1.jidNormalizedUser(id) : WABinary_1.jidEncode(id, 'g.us')
                if (!missing.delete(jid)) {
                    continue
                }
                if (error) {
                    errors.push({ jid, status: error })
                    continue
                }
                if (groupNode.attrs.truncated === 'true') {
                    truncated.push({ jid, size: Number(groupNode.attrs.size) || 0 })
                    continue
                }
                const metadata = extractGroupMetadata({ tag: 'result', attrs: {}, content: [groupNode] })
                groups[metadata.id] = metadata
                cacheMetadata(metadata)
            }
            await storeMetadataLidMappings(Object.values(groups), 'groupMetadataBatch')
        }
        return { groups, errors, truncated, missing: [...missing] }
    }

    let fetchAllInFlight
    const groupFetchAllParticipating = async () => {
        if (fetchAllInFlight) {
            return fetchAllInFlight
        }
        fetchAllInFlight = (async () => {
            const result = await query({
                tag: 'iq',
                attrs: {
                    to: '@g.us',
                    xmlns: 'w:g2',
                    type: 'get',
                },
                content: [
                    {
                        tag: 'participating',
                        attrs: {},
                        content: [
                            { tag: 'participants', attrs: {} },
                            { tag: 'description', attrs: {} }
                        ]
                    }
                ]
            })

            const data = {}
            const truncatedGroups = []
            const readGroups = (node) => {
                const groupsChild = WABinary_1.getBinaryNodeChild(node, 'groups')
                for (const groupNode of WABinary_1.getBinaryNodeChildren(groupsChild, 'group')) {
                    const { id, truncated, size, error } = groupNode.attrs || {}
                    if (error || !id) {
                        logger?.warn?.({ id, error }, 'could not read a participating group')
                        continue
                    }
                    if (truncated === 'true') {
                        // very large groups arrive without participants;
                        // they are asked for again below (#3320)
                        truncatedGroups.push({
                            jid: id.includes('@') ? id : WABinary_1.jidEncode(id, 'g.us'),
                            size: Number(size) || 0
                        })
                        continue
                    }
                    const meta = extractGroupMetadata({
                        tag: 'result',
                        attrs: {},
                        content: [groupNode]
                    })
                    data[meta.id] = meta
                    cacheMetadata(meta)
                }
            }

            requireNode(result, 'groups', 'groupFetchAllParticipating')
            readGroups(result)

            // re-request truncated groups in batches of 50k participants
            // (WAWebQueryAndUpdateGroupMetadataJob, #3320)
            for (const jids of batchBySize(truncatedGroups.splice(0), MAX_BATCH_PARTICIPANTS)) {
                try {
                    readGroups(await groupQuery('@g.us', 'get', [
                        {
                            tag: 'query',
                            attrs: { context: 'get_participating_groups_paginated' },
                            content: jids.map(jid => ({ tag: 'group', attrs: { jid } }))
                        }
                    ]))
                } catch (err) {
                    logger?.warn?.({ err, jids }, 'failed to fetch large participating groups')
                }
            }
            if (truncatedGroups.length) {
                logger?.warn?.({ groups: truncatedGroups }, 'large participating groups came back truncated again')
            }

            await storeMetadataLidMappings(Object.values(data), 'groupFetchAllParticipating')
            // Full metadata is an upsert: 'groups.update' alone never populates
            // the in-memory store (it only patches groups it already has).
            // 'groups.update' is still emitted for listeners built on the old
            // behaviour; both carry the same full metadata objects.
            sock.ev.emit('groups.upsert', Object.values(data))
            sock.ev.emit('groups.update', Object.values(data))
            return data
        })()
        try {
            return await fetchAllInFlight
        } finally {
            fetchAllInFlight = undefined
        }
    }

    // The chats layer registers its own 'CB:ib,,dirty' listener whose
    // 'groups' branch calls a groupFetchAllParticipating it destructured
    // from makeSocket(), where it does not exist -- every groups-dirty
    // stanza therefore rejected with a TypeError, on top of this handler
    // doing the same work. Wrap the listeners registered before us so
    // 'groups' is handled exactly once, here, while other dirty types
    // (account_sync, ...) still reach them unchanged.
    // NOTE for chats.js: drop groupFetchAllParticipating from the
    // makeSocket destructure and its 'groups' dirty case; until then this
    // wrapper keeps that branch unreachable.
    const dirtyEvent = 'CB:ib,,dirty'
    const priorDirtyListeners = typeof sock.ws?.rawListeners === 'function'
        ? sock.ws.rawListeners(dirtyEvent)
        : []
    for (const rawListener of priorDirtyListeners) {
        const listener = rawListener.listener || rawListener
        sock.ws.removeListener(dirtyEvent, rawListener)
        const register = rawListener.listener
            ? sock.ws.once.bind(sock.ws)
            : sock.ws.on.bind(sock.ws)
        register(dirtyEvent, async (node) => {
            const dirty = WABinary_1.getBinaryNodeChild(node, 'dirty')
            if (!dirty?.attrs || dirty.attrs.type === 'groups') {
                return
            }
            await listener(node)
        })
    }

    sock.ws?.on?.(dirtyEvent, async (node) => {
        const dirty = WABinary_1.getBinaryNodeChild(node, 'dirty')
        if (dirty?.attrs?.type !== 'groups') {
            return
        }

        try {
            await groupFetchAllParticipating()
            await sock.cleanDirtyBits('groups')
        } catch (err) {
            // Not cleaned on failure, so the server re-sends the dirty bit.
            if (sock.onUnexpectedError) {
                sock.onUnexpectedError(err, 'dirty groups')
            } else {
                throw err
            }
        }
    })

    // w:gp2 notifications: any of them can change metadata, so drop the
    // cached copy. allow_admin_reports / not_allow_admin_reports have no
    // stub type and no handler in messages-recv, so surface them here as
    // a groups.update carrying allowAdminReports (plus author identity
    // when the stanza carries it).
    sock.ws?.on?.('CB:notification', (node) => {
        try {
            if (node?.attrs?.type !== 'w:gp2' || !WABinary_1.isJidGroup(node.attrs.from)) {
                return
            }
            const id = WABinary_1.jidNormalizedUser(node.attrs.from)
            clearGroupMetadataCache(id)
            const child = Array.isArray(node.content) ? node.content[0] : undefined
            if (child?.tag === 'allow_admin_reports' || child?.tag === 'not_allow_admin_reports') {
                const authorPn = toPnJid(node.attrs.participant_pn) || toPnJid(node.attrs.participant)
                const authorLid = toLidJid(node.attrs.participant) || toLidJid(node.attrs.participant_lid)
                sock.ev.emit('groups.update', [{
                    id,
                    allowAdminReports: child.tag === 'allow_admin_reports',
                    ...(authorPn || authorLid ? { author: authorPn || authorLid } : {}),
                    ...(authorPn ? { authorPn } : {}),
                    ...(authorLid ? { authorLid } : {})
                }])
            }
        } catch (err) {
            logger?.warn?.({ err }, 'failed to handle w:gp2 notification in groups socket')
        }
    })

    const normalizeParticipantResult = (p, action) => {
        const attrs = p?.attrs || {}
        // #3395: an add can end in an invite the caller must send (403 +
        // <add_request>) or in a pending approval request (421 +
        // <membership_approval_request>); say so directly instead of
        // making callers dig through the raw node. A request that itself
        // errored carries requestError and no addOutcome.
        let addOutcome
        let requestError
        if (action === 'add' && attrs.error === '403' && WABinary_1.getBinaryNodeChild(p, 'add_request')) {
            addOutcome = 'invite_required'
        }
        else if (action === 'add' && attrs.error === '421') {
            const request = WABinary_1.getBinaryNodeChild(p, 'membership_approval_request')
            if (request?.attrs?.error) {
                requestError = request.attrs.error
            }
            else if (request) {
                addOutcome = 'pending'
            }
        }
        const phoneNumber = toPnJid(attrs.phone_number) || toPnJid(attrs.jid)
        const lid = toLidJid(attrs.jid) || toLidJid(attrs.lid)
        const username = pickUsername(attrs.participant_username, attrs.username)
        const jid = (attrs.jid && !attrs.jid.startsWith('@') ? WABinary_1.jidNormalizedUser(attrs.jid) : undefined)
            || phoneNumber || lid || (username ? `@${username}` : undefined)
        return {
            status: attrs.error || '200',
            jid,
            ...(phoneNumber ? { phoneNumber, pn: phoneNumber } : {}),
            ...(lid ? { lid } : {}),
            ...(username ? { username } : {}),
            ...(addOutcome ? { addOutcome } : {}),
            ...(requestError ? { requestError } : {}),
            content: p
        }
    }

    const groupUpdateDescription = async (jid, description) => {
        const id = requireGroupJid(jid)
        if (description !== undefined && description !== null && typeof description !== 'string') {
            throw invalid('description must be a string, or null/empty to delete it')
        }
        requireDescription(description)
        const metadata = await groupMetadata(id)
        const prev = metadata.descId ? metadata.descId : null

        await groupQuery(id, 'set', [
            {
                tag: 'description',
                attrs: {
                    ...(description ? { id: Utils_1.generateMessageID() } : { delete: 'true' }),
                    ...(prev ? { prev } : {})
                },
                content: description ? [
                    { tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }
                ] : undefined
            }
        ])
        clearGroupMetadataCache(id)
    }

    const groupToggleEphemeral = async (jid, ephemeralExpiration) => {
        const id = requireGroupJid(jid)
        const expiration = normalizeEphemeralExpiration(ephemeralExpiration)
        const content = expiration ?
            { tag: 'ephemeral', attrs: { expiration: expiration.toString() } } :
            { tag: 'not_ephemeral', attrs: {} }
        await groupQuery(id, 'set', [content])
        clearGroupMetadataCache(id)
    }


    // #3395 invite helpers. The socket query layer stores IQ error
    // codes in Boom.data; preview/join callers need the real status
    // (410 expired, 403 forbidden, 429 rate limited) as statusCode.
    const inviteError = (err) => {
        if (err instanceof boom_1.Boom && typeof err.data === 'number' && err.data >= 400 && err.data <= 599) {
            const unavailable = new boom_1.Boom('Group invitation unavailable', { statusCode: err.data, data: err.data })
            const rateLimit = err.output?.payload?.rateLimit
            if (rateLimit) {
                unavailable.output.payload.rateLimit = rateLimit
            }
            throw unavailable
        }
        throw err
    }

    const acceptInviteCode = async (code) => {
        requireNonEmptyString(code, 'code')
        const results = await groupQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }])
        throwIfErrorNode(results, 'groupAcceptInvite')
        // WAWebGroupInviteJob: w:g2 answers <group jid/> when admitted
        // or <membership_approval_request jid/> when join approval is
        // on and an admin still has to approve (#3320/#3395)
        const pending = WABinary_1.getBinaryNodeChild(results, 'membership_approval_request')
        const result = pending || WABinary_1.getBinaryNodeChild(results, 'group')
        if (!result) {
            throw new boom_1.Boom('Invalid groupAcceptInvite response: missing <group> node', { statusCode: 502, data: results })
        }
        const groupJid = result.attrs?.jid || (result.attrs?.id ? requireGroupJid(result.attrs.id) : undefined)
        if (!groupJid || !WABinary_1.isJidGroup(groupJid)) {
            throw new boom_1.Boom('Invalid groupAcceptInvite response: missing group jid', { statusCode: 502, data: results })
        }
        const jid = WABinary_1.jidNormalizedUser(groupJid)
        clearGroupMetadataCache(jid)
        return { jid, outcome: pending ? 'pending' : 'joined' }
    }

    const privateInviteAttrs = (inviteMessage, inviter, { requireExpiration = true } = {}) => {
        if (!inviteMessage || typeof inviteMessage !== 'object') {
            throw invalid('inviteMessage is required')
        }
        if (!inviter || typeof inviter !== 'string') {
            throw invalid('inviter JID is required')
        }
        const groupJid = requireGroupJid(inviteMessage.groupJid, 'inviteMessage.groupJid')
        requireNonEmptyString(inviteMessage.inviteCode, 'inviteMessage.inviteCode')
        const expiration = toFiniteNumber(inviteMessage.inviteExpiration)
        if (inviteMessage.inviteExpiration !== undefined && inviteMessage.inviteExpiration !== null && expiration === undefined) {
            throw invalid(`inviteMessage.inviteExpiration must be a number, got: ${inviteMessage.inviteExpiration}`)
        }
        if (requireExpiration && (!expiration || !Number.isSafeInteger(expiration))) {
            throw invalid('inviteMessage.inviteExpiration is required')
        }
        return {
            groupJid,
            attrs: {
                code: inviteMessage.inviteCode,
                ...(expiration !== undefined ? { expiration: Math.floor(expiration).toString() } : {}),
                admin: inviter
            }
        }
    }

    // legacy=true is groupAcceptInviteV4: the local "you were added"
    // stub is emitted even while approval is pending, and a missing
    // inviteExpiration is tolerated. groupJoinByInvite (legacy=false)
    // only emits the stub once actually admitted and validates that
    // the answer really came from the invited group.
    const acceptPrivateInvite = async (key, inviteMessage, legacy) => {
        key = typeof key === 'string' ? { remoteJid: key } : key
        if (!key?.remoteJid || typeof key.remoteJid !== 'string') {
            throw invalid('key.remoteJid (the inviter JID) is required')
        }
        const { groupJid, attrs } = privateInviteAttrs(inviteMessage, key.remoteJid, { requireExpiration: !legacy })
        const results = await groupQuery(groupJid, 'set', [{ tag: 'accept', attrs }])
        throwIfErrorNode(results, 'groupAcceptInviteV4')
        const pending = !!WABinary_1.getBinaryNodeChild(results, 'membership_approval_request')
        if (!legacy && (results.attrs?.type !== 'result'
            || !WABinary_1.isJidGroup(results.attrs?.from)
            || WABinary_1.jidNormalizedUser(results.attrs.from) !== groupJid)) {
            throw new boom_1.Boom('Unexpected private invitation response', { statusCode: 502, data: results })
        }
        clearGroupMetadataCache(groupJid)

        if (key.id) {
            const expiredInvite = WAProto_1.proto.Message.GroupInviteMessage.fromObject(inviteMessage)
            expiredInvite.inviteExpiration = 0
            expiredInvite.inviteCode = ''
            ev.emit('messages.update', [
                {
                    key,
                    update: {
                        message: {
                            groupInviteMessage: expiredInvite
                        }
                    }
                }
            ])
        }

        if (!pending || legacy) {
            const me = authState.creds.me || {}
            const myPn = toPnJid(me.id) || toPnJid(me.phoneNumber) || toPnJid(me.pn)
            const myLid = toLidJid(me.lid) || toLidJid(me.id)
            const stubParticipant = {
                ...me,
                id: me.id || myPn || myLid || key.remoteJid,
                ...(myPn ? { phoneNumber: myPn, pn: myPn } : {}),
                ...(myLid ? { lid: myLid } : {}),
                ...(pending ? { joinRequestPending: true } : {})
            }
            await upsertMessage({
                key: {
                    remoteJid: groupJid,
                    id: Utils_1.generateMessageID(authState.creds.me?.id),
                    fromMe: false,
                    participant: key.remoteJid,
                },
                messageStubType: Types_1.WAMessageStubType.GROUP_PARTICIPANT_ADD,
                messageStubParameters: [
                    JSON.stringify(stubParticipant)
                ],
                participant: key.remoteJid,
                messageTimestamp: Utils_1.unixTimestampSeconds()
            }, 'notify')
        }

        return {
            jid: groupJid,
            outcome: pending ? 'pending' : 'joined',
            from: results?.attrs?.from ? WABinary_1.jidNormalizedUser(results.attrs.from) : groupJid
        }
    }

    // #3395: preview a private invitation without joining. An expired
    // or cancelled invite throws a Boom with WhatsApp's status (410).
    const groupGetInviteInfoV4 = async (inviteMessage, inviter) => {
        const { groupJid, attrs } = privateInviteAttrs(inviteMessage, inviter)
        const result = await groupQuery(groupJid, 'get', [
            { tag: 'query', attrs: {}, content: [{ tag: 'add_request', attrs }] }
        ]).catch(inviteError)
        throwIfErrorNode(result, 'groupGetInviteInfoV4')
        const metadata = extractGroupMetadata(result)
        await storeMetadataLidMappings([metadata], 'groupGetInviteInfoV4')
        return metadata
    }

    // #3395: group picture URL from an invite, without joining.
    // source is { jid, code } for a link or { invite, inviter } for a
    // private invitation; type is 'preview' (default) or 'image'.
    const groupInvitePicture = async (source, type = 'preview') => {
        requireEnum(type, ['preview', 'image'], 'type')
        if (!source || typeof source !== 'object') {
            throw invalid('source must be { jid, code } or { invite, inviter }')
        }
        const picture = { type, query: 'url' }
        let result
        if (source.invite) {
            const { groupJid, attrs } = privateInviteAttrs(source.invite, source.inviter)
            result = await query({
                tag: 'iq',
                attrs: { to: WABinary_1.S_WHATSAPP_NET, target: groupJid, type: 'get', xmlns: 'w:profile:picture' },
                content: [{ tag: 'picture', attrs: picture, content: [{ tag: 'add_request', attrs }] }]
            }).catch(inviteError)
        }
        else {
            const groupJid = requireGroupJid(source.jid, 'source.jid')
            requireNonEmptyString(source.code, 'source.code')
            result = await groupQuery(groupJid, 'get', [
                { tag: 'picture', attrs: { ...picture, invite: source.code } }
            ]).catch(inviteError)
        }
        throwIfErrorNode(result, 'groupInvitePicture')
        return WABinary_1.getBinaryNodeChild(result, 'picture')?.attrs?.url
    }

    return {
        ...sock,
        groupQuery,
        groupMetadata,
        groupMetadataBatch,
        getGroupMexInfo,
        clearGroupMetadataCache,
        /**
         * Create a group. Options (all optional):
         * - memberShareGroupHistoryMode: 'admin_share' | 'all_member_share'
         * - memberAddMode: 'admin_add' | 'all_member_add' (#3395)
         * - memberLinkMode: 'admin_link' | 'all_member_link' (#3395)
         * - restrict / announce / joinApprovalMode: boolean (#3395)
         * - description: string, applied right after creation
         * - ephemeralExpiration (alias ephemeralDuration): seconds
         *   (positive integer), applied right after creation
         * A participant WhatsApp could not add carries `error` in
         * metadata.participants.
         * Description/ephemeral are applied with the regular setters
         * because the create stanza has no known slot for them; if one
         * fails, the error carries data.groupId/data.metadata so the
         * already-created group is never lost. Resolves with the fresh
         * metadata when options were applied.
         */
        groupCreate: async (subject, participants = [], options = {}) => {
            requireSubject(subject)
            const normalizedParticipants = requireParticipants(participants, { allowEmpty: true, maxParticipants: config?.maxGroupParticipants })
            if (!options || typeof options !== 'object' || Array.isArray(options)) {
                throw invalid('options must be an object')
            }
            if (options.memberShareGroupHistoryMode !== undefined) {
                requireEnum(options.memberShareGroupHistoryMode, MEMBER_SHARE_HISTORY_MODES, 'options.memberShareGroupHistoryMode')
            }
            // #3395 initial settings, sent inside the create stanza
            if (options.memberAddMode !== undefined) {
                requireEnum(options.memberAddMode, MEMBER_ADD_MODES, 'options.memberAddMode')
            }
            if (options.memberLinkMode !== undefined) {
                requireEnum(options.memberLinkMode, MEMBER_LINK_MODES, 'options.memberLinkMode')
            }
            for (const flag of ['restrict', 'announce', 'joinApprovalMode']) {
                if (options[flag] !== undefined && typeof options[flag] !== 'boolean') {
                    throw invalid(`options.${flag} must be a boolean`)
                }
            }
            if (options.description !== undefined && typeof options.description !== 'string') {
                throw invalid('options.description must be a string')
            }
            requireDescription(options.description)
            const ephemeralValue = options.ephemeralExpiration ?? options.ephemeralDuration
            const ephemeralExpiration = ephemeralValue === undefined
                ? undefined
                : normalizeEphemeralExpiration(ephemeralValue, 'options.ephemeralExpiration')
            if (ephemeralExpiration === 0) {
                throw invalid('options.ephemeralExpiration must be a positive integer number of seconds')
            }

            const key = Utils_1.generateMessageID()
            const content = normalizedParticipants.map(jid => ({
                tag: 'participant',
                attrs: { jid }
            }))
            if (options.memberShareGroupHistoryMode) {
                content.push({
                    tag: 'member_share_group_history_mode',
                    attrs: {},
                    content: options.memberShareGroupHistoryMode
                })
            }
            if (options.restrict) {
                content.push({ tag: 'locked', attrs: {} })
            }
            if (options.announce) {
                content.push({ tag: 'announcement', attrs: {} })
            }
            if (options.joinApprovalMode !== undefined) {
                content.push({
                    tag: 'membership_approval_mode',
                    attrs: {},
                    content: [{ tag: 'group_join', attrs: { state: options.joinApprovalMode ? 'on' : 'off' } }]
                })
            }
            if (options.memberAddMode) {
                content.push({ tag: 'member_add_mode', attrs: {}, content: options.memberAddMode })
            }
            if (options.memberLinkMode) {
                content.push({ tag: 'member_link_mode', attrs: {}, content: options.memberLinkMode })
            }

            const result = await groupQuery('@g.us', 'set', [
                {
                    tag: 'create',
                    attrs: {
                        subject,
                        key
                    },
                    content
                }
            ])

            let metadata = extractGroupMetadata(result)
            cacheMetadata(metadata)
            await storeMetadataLidMappings([metadata], 'groupCreate')

            if (options.description || ephemeralExpiration) {
                try {
                    if (options.description) {
                        await groupUpdateDescription(metadata.id, options.description)
                    }
                    if (ephemeralExpiration) {
                        await groupToggleEphemeral(metadata.id, ephemeralExpiration)
                    }
                    metadata = await groupMetadata(metadata.id, { forceRefresh: true })
                } catch (err) {
                    throw new boom_1.Boom(
                        `group created (${metadata.id}) but applying creation options failed: ${err?.message || err}`,
                        { statusCode: err?.statusCode || 500, data: { groupId: metadata.id, metadata } }
                    )
                }
            }
            return metadata
        },
        groupLeave: async (id) => {
            const groupId = requireGroupJid(id, 'id')
            await groupQuery('@g.us', 'set', [
                {
                    tag: 'leave',
                    attrs: {},
                    content: [
                        { tag: 'group', attrs: { id: groupId } }
                    ]
                }
            ])
            clearGroupMetadataCache(groupId)
        },
        groupUpdateSubject: async (jid, subject) => {
            const id = requireGroupJid(jid)
            requireSubject(subject)
            await groupQuery(id, 'set', [
                {
                    tag: 'subject',
                    attrs: {},
                    content: Buffer.from(subject, 'utf-8')
                }
            ])
            clearGroupMetadataCache(id)
        },
        groupRequestParticipantsList: async (jid) => {
            const id = requireGroupJid(jid)
            const result = await groupQuery(id, 'get', [
                {
                    tag: 'membership_approval_requests',
                    attrs: {}
                }
            ])

            const node = requireNode(result, 'membership_approval_requests', 'groupRequestParticipantsList')
            const participants = WABinary_1.getBinaryNodeChildren(node, 'membership_approval_request')

            return participants.map(v => {
                const normalized = normalizeParticipantResult(v)
                return {
                    ...v.attrs,
                    jid: normalized.jid,
                    ...(normalized.phoneNumber ? { phoneNumber: normalized.phoneNumber, pn: normalized.pn } : {}),
                    ...(normalized.lid ? { lid: normalized.lid } : {}),
                    ...(normalized.username ? { username: normalized.username } : {})
                }
            })
        },
        /**
         * #3395: pending join requests as fixed-field objects (the raw
         * attrs list stays available as groupRequestParticipantsList).
         * addedBy is who submitted the request, which can be another
         * member suggesting this person; method is one of
         * 'invite_link' - 'linked_group_join' - 'non_admin_add' when
         * WhatsApp reports a known one.
         */
        groupMembershipRequests: async (jid) => {
            const id = requireGroupJid(jid)
            const result = await groupQuery(id, 'get', [
                { tag: 'membership_approval_requests', attrs: {} }
            ])
            const node = requireNode(result, 'membership_approval_requests', 'groupMembershipRequests')
            const requests = WABinary_1.getBinaryNodeChildren(node, 'membership_approval_request')
                .map(({ attrs }) => {
                    const requestTime = Number(attrs.request_time)
                    if (!attrs.jid || !Number.isSafeInteger(requestTime) || requestTime < 0) {
                        throw new boom_1.Boom('Invalid membership request in groupMembershipRequests response', { statusCode: 502, data: attrs })
                    }
                    const phoneNumber = toPnJid(attrs.phone_number) || toPnJid(attrs.jid)
                    const lid = toLidJid(attrs.jid) || toLidJid(attrs.lid)
                    const addedByPn = toPnJid(attrs.requestor_pn) || toPnJid(attrs.requestor)
                    const addedByLid = toLidJid(attrs.requestor) || toLidJid(attrs.requestor_lid)
                    return {
                        jid: WABinary_1.jidNormalizedUser(attrs.jid),
                        ...(phoneNumber ? { phoneNumber, pn: phoneNumber } : {}),
                        ...(lid ? { lid } : {}),
                        ...(pickUsername(attrs.participant_username, attrs.username) ? { username: pickUsername(attrs.participant_username, attrs.username) } : {}),
                        addedBy: attrs.requestor ? WABinary_1.jidNormalizedUser(attrs.requestor) : WABinary_1.jidNormalizedUser(attrs.jid),
                        ...(addedByPn ? { addedByPn } : {}),
                        ...(addedByLid ? { addedByLid } : {}),
                        ...(pickUsername(attrs.requestor_username) ? { addedByUsername: pickUsername(attrs.requestor_username) } : {}),
                        ...(WABinary_1.isJidGroup(attrs.parent_group_jid) ? { parentGroupJid: WABinary_1.jidNormalizedUser(attrs.parent_group_jid) } : {}),
                        requestTime,
                        method: ['invite_link', 'linked_group_join', 'non_admin_add'].includes(attrs.request_method)
                            ? attrs.request_method
                            : undefined
                    }
                })
            await storeLidMappings(requests, 'groupMembershipRequests')
            return requests
        },
        /**
         * #3395: withdraw pending join requests you sent, for yourself
         * or for someone you suggested. Resolves one { jid, status }
         * per applicant WhatsApp answered for ('200' = withdrawn);
         * someone missing from the result got no answer -- read the
         * pending list again before retrying.
         */
        groupCancelMembershipRequests: async (jid, participants) => {
            const id = requireGroupJid(jid)
            const normalizedParticipants = requireParticipants(participants, { maxParticipants: config?.maxGroupParticipants })
            const result = await groupQuery(id, 'set', [
                {
                    tag: 'cancel_membership_requests',
                    attrs: {},
                    content: normalizedParticipants.map(participant => ({
                        tag: 'participant',
                        attrs: { jid: participant }
                    }))
                }
            ])
            throwIfErrorNode(result, 'groupCancelMembershipRequests')
            const node = WABinary_1.getBinaryNodeChild(result, 'cancel_membership_requests')
            const affected = WABinary_1.getBinaryNodeChildren(node, 'participant')
            if (!affected.length) {
                throw new boom_1.Boom('Invalid groupCancelMembershipRequests response: no participants in result', { statusCode: 502, data: result })
            }
            clearGroupMetadataCache(id)
            const updates = affected.map(p => {
                if (!p.attrs?.jid) {
                    throw new boom_1.Boom('Invalid groupCancelMembershipRequests response: participant without jid', { statusCode: 502, data: p })
                }
                const normalized = normalizeParticipantResult(p)
                const { content, ...rest } = normalized
                return rest
            })
            await storeLidMappings(updates, 'groupCancelMembershipRequests')
            return updates
        },
        groupRequestParticipantsUpdate: async (jid, participants, action) => {
            const id = requireGroupJid(jid)
            requireEnum(action, REQUEST_ACTIONS, 'action')
            const normalizedParticipants = requireParticipants(participants, { maxParticipants: config?.maxGroupParticipants })
            const result = await groupQuery(id, 'set', [{
                tag: 'membership_requests_action',
                attrs: {},
                content: [
                    {
                        tag: action,
                        attrs: {},
                        content: normalizedParticipants.map(participant => ({
                            tag: 'participant',
                            attrs: { jid: participant }
                        }))
                    }
                ]
            }])

            const node = requireNode(result, 'membership_requests_action', 'groupRequestParticipantsUpdate')
            const nodeAction = requireNode(node, action, 'groupRequestParticipantsUpdate')
            const participantsAffected = WABinary_1.getBinaryNodeChildren(nodeAction, 'participant')
            if (participantsAffected.length === 0) {
                throw new boom_1.Boom('Invalid groupRequestParticipantsUpdate response: no participants in result', { data: result })
            }
            clearGroupMetadataCache(id)
            const affected = participantsAffected.map(normalizeParticipantResult)
            await storeLidMappings(affected, 'groupRequestParticipantsUpdate')
            return affected
        },
        groupParticipantsUpdate: async (jid, participants, action) => {
            const id = requireGroupJid(jid)
            requireEnum(action, PARTICIPANT_ACTIONS, 'action')
            const normalizedParticipants = requireParticipants(participants, { maxParticipants: config?.maxGroupParticipants })
            const result = await groupQuery(id, 'set', [
                {
                    tag: action,
                    attrs: {},
                    content: normalizedParticipants.map(participant => ({
                        tag: 'participant',
                        attrs: { jid: participant }
                    }))
                }
            ])
            const node = requireNode(result, action, 'groupParticipantsUpdate')
            const participantsAffected = WABinary_1.getBinaryNodeChildren(node, 'participant')
            if (participantsAffected.length === 0) {
                throw new boom_1.Boom('Invalid groupParticipantsUpdate response: no participants in result', { data: result })
            }
            clearGroupMetadataCache(id)
            const affected = participantsAffected.map(p => normalizeParticipantResult(p, action))
            await storeLidMappings(affected, 'groupParticipantsUpdate')
            return affected
        },
        groupUpdateDescription,
        groupInviteCode: async (jid) => {
            const id = requireGroupJid(jid)
            const result = await groupQuery(id, 'get', [{ tag: 'invite', attrs: {} }])
            const inviteNode = requireNode(result, 'invite', 'groupInviteCode')
            if (!inviteNode.attrs?.code) {
                throw new boom_1.Boom('Invalid groupInviteCode response: missing invite code', { data: result })
            }
            return inviteNode.attrs.code
        },
        groupRevokeInvite: async (jid) => {
            const id = requireGroupJid(jid)
            const result = await groupQuery(id, 'set', [{ tag: 'invite', attrs: {} }])
            const inviteNode = requireNode(result, 'invite', 'groupRevokeInvite')
            if (!inviteNode.attrs?.code) {
                throw new boom_1.Boom('Invalid groupRevokeInvite response: missing invite code', { data: result })
            }
            clearGroupMetadataCache(id)
            return inviteNode.attrs.code
        },
        groupAcceptInvite: async (code) => (await acceptInviteCode(code)).jid,
        /**
         * #3395: join by invite link and tell admission apart from a
         * pending approval request. Resolves { jid, outcome } with
         * outcome 'joined' or 'pending'.
         */
        groupJoinByCode: async (code) => acceptInviteCode(code),
        /**
         * revoke a v4 invite for someone
         * @param groupJid group jid
         * @param invitedJid jid of person you invited
         * @returns true if successful
         */
        groupRevokeInviteV4: async (groupJid, invitedJid) => {
            const id = requireGroupJid(groupJid, 'groupJid')
            const invited = normalizeParticipantInput(invitedJid)
            const result = await groupQuery(id, 'set', [{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invited } }] }])
            throwIfErrorNode(result, 'groupRevokeInviteV4')
            if (!result) {
                throw new boom_1.Boom('Invalid groupRevokeInviteV4 response: empty result')
            }
            const participants = WABinary_1.getBinaryNodeChildren(
                WABinary_1.getBinaryNodeChild(result, 'revoke'), 'participant')
            if (participants.length) {
                return participants.every(p => !p.attrs?.error)
            }
            return true
        },
        /**
         * accept a GroupInviteMessage
         * @param key the key of the invite message, or optionally only provide the jid of the person who sent the invite
         * @param inviteMessage the message to accept; inviteExpiration may
         * be a number, numeric string, Long-like, or absent (then no
         * expiration attr is sent instead of crashing)
         * @returns the group JID
         */
        groupAcceptInviteV4: ev.createBufferedFunction(async (key, inviteMessage) =>
            (await acceptPrivateInvite(key, inviteMessage, true)).from),
        /**
         * #3395: accept a private invitation and tell admission apart
         * from a pending approval request. Resolves { jid, outcome }
         * with outcome 'joined' or 'pending'; the local add stub is
         * only emitted once admitted. Note the argument order is
         * (inviteMessage, key), the reverse of groupAcceptInviteV4.
         */
        groupJoinByInvite: ev.createBufferedFunction(async (inviteMessage, key) => {
            const { jid, outcome } = await acceptPrivateInvite(key, inviteMessage, false).catch(inviteError)
            return { jid, outcome }
        }),
        groupGetInviteInfoV4,
        groupInvitePicture,
        groupGetInviteInfo: async (code) => {
            requireNonEmptyString(code, 'code')
            const results = await groupQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }])

            const metadata = extractGroupMetadata(results)
            await storeMetadataLidMappings([metadata], 'groupGetInviteInfo')
            return metadata
        },
        groupToggleEphemeral,
        groupSettingUpdate: async (jid, setting) => {
            const id = requireGroupJid(jid)
            requireEnum(setting, GROUP_SETTINGS, 'setting')
            await groupQuery(id, 'set', [{ tag: setting, attrs: {} }])
            clearGroupMetadataCache(id)
        },
        groupMemberAddMode: async (jid, mode) => {
            const id = requireGroupJid(jid)
            requireEnum(mode, MEMBER_ADD_MODES, 'mode')
            await groupQuery(id, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }])
            clearGroupMetadataCache(id)
        },
        /**
         * #3395: who may share the invite link, independently of who
         * can add members. mode is 'admin_link' or 'all_member_link'.
         * WA Web does this with the MEX group-property mutation
         * (9418211574894172, update.member_link_mode); a state other
         * than ACTIVE is a failure. Current value: metadata.memberLinkMode.
         */
        groupMemberLinkMode: async (jid, mode) => {
            const id = requireGroupJid(jid)
            requireEnum(mode, MEMBER_LINK_MODES, 'mode')
            const result = await executeWMexQuery(
                {
                    group_id: id,
                    update: { member_link_mode: mode === 'all_member_link' ? 'ALL_MEMBER_LINK' : 'ADMIN_LINK' }
                },
                '9418211574894172',
                'xwa2_group_update_property',
                query,
                sock.generateMessageTag
            )
            if (result?.state && result.state !== 'ACTIVE') {
                throw new boom_1.Boom(`groupMemberLinkMode failed, group is in ${result.state} state`, { statusCode: 405, data: result })
            }
            clearGroupMetadataCache(id)
        },
        /**
         * #3395: block (true) or allow (false) frequently forwarded
         * messages in the group. Current value:
         * metadata.noFrequentlyForwarded.
         */
        groupRestrictForwarded: async (jid, enabled) => {
            const id = requireGroupJid(jid)
            if (typeof enabled !== 'boolean') {
                throw invalid(`enabled must be a boolean, got: ${enabled}`)
            }
            await groupQuery(id, 'set', [
                { tag: enabled ? 'no_frequently_forwarded' : 'frequently_forwarded_ok', attrs: {} }
            ])
            clearGroupMetadataCache(id)
        },
        groupAdminReports: async (jid, allow) => {
            const id = requireGroupJid(jid)
            if (typeof allow !== 'boolean') {
                throw invalid(`allow must be a boolean, got: ${allow}`)
            }
            await groupQuery(id, 'set', [{ tag: allow ? 'allow_admin_reports' : 'not_allow_admin_reports', attrs: {} }])
            clearGroupMetadataCache(id)
        },
        /**
         * Sets who may send the recent message history to new members.
         * `mode` is 'all_member_share' or 'admin_share'; anything else
         * throws instead of silently disabling sharing.
         * Upstream 7.2.0 does this with MEX query 9418211574894172, variables
         * `{group_id, update: {...}}`, expecting `xwa2_group_update_property`
         * with `state === 'ACTIVE'` — but this server answers that call with
         * `{data: false, errors: []}` (accepted, no object, no error), so it
         * is unusable here. The fork's older toggleGroupHistory call (query
         * 24688994337458819, variables `{group_id, input: {...}}`) is the one
         * the server honours, so this delegates to it.
         */
        groupMemberShareHistoryMode: async (jid, mode) => {
            const id = requireGroupJid(jid)
            requireEnum(mode, MEMBER_SHARE_HISTORY_MODES, 'mode')
            await sock.toggleGroupHistory(id, mode === 'all_member_share')
            clearGroupMetadataCache(id)
        },
        groupJoinApprovalMode: async (jid, mode) => {
            const id = requireGroupJid(jid)
            const state = typeof mode === 'boolean' ? (mode ? 'on' : 'off') : requireEnum(mode, ['on', 'off'], 'mode')
            await groupQuery(id, 'set', [{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state } }] }])
            clearGroupMetadataCache(id)
        },
        /**
         * Create a community (parent group). Same w:g2 create stanza as
         * groupCreate plus a <parent> child, which is what makes the
         * server create a community and its announcement subgroup
         * automatically (stanza shape as in whatsmeow's CreateGroup
         * IsParent path). No participants: members join the subgroups.
         * options.description is applied right after creation, like
         * groupCreate; if it fails the error carries data.groupId and
         * data.metadata so the created community is never lost.
         * Not live-verified yet.
         */
        communityCreate: async (subject, options = {}) => {
            requireSubject(subject)
            if (!options || typeof options !== 'object' || Array.isArray(options)) {
                throw invalid('options must be an object')
            }
            if (options.description !== undefined && typeof options.description !== 'string') {
                throw invalid('options.description must be a string')
            }
            const result = await groupQuery('@g.us', 'set', [
                {
                    tag: 'create',
                    attrs: {
                        subject,
                        key: Utils_1.generateMessageID()
                    },
                    content: [
                        {
                            tag: 'parent',
                            attrs: { default_membership_approval_mode: 'request_required' }
                        }
                    ]
                }
            ])
            let metadata = extractGroupMetadata(result)
            cacheMetadata(metadata)
            await storeMetadataLidMappings([metadata], 'communityCreate')
            if (options.description) {
                try {
                    await groupUpdateDescription(metadata.id, options.description)
                    metadata = await groupMetadata(metadata.id, { forceRefresh: true })
                } catch (err) {
                    err.data = { ...(err.data || {}), groupId: metadata.id, metadata }
                    throw err
                }
            }
            return metadata
        },
        /**
         * Link a group under a community (parent) group. Experimental:
         * <links><link link_type="sub_group"><group jid/></link></links>,
         * the shape whatsmeow's LinkGroup sends; not live-verified.
         * Resolves true on success, throws on a server error node.
         */
        communityLinkGroup: async (parentJid, groupJid) => {
            const parent = requireGroupJid(parentJid, 'parentJid')
            const group = requireGroupJid(groupJid, 'groupJid')
            if (parent === group) {
                throw invalid('parentJid and groupJid must be different groups')
            }
            const result = await groupQuery(parent, 'set', [{
                tag: 'links',
                attrs: {},
                content: [{
                    tag: 'link',
                    attrs: { link_type: 'sub_group' },
                    content: [{ tag: 'group', attrs: { jid: group } }]
                }]
            }])
            throwIfErrorNode(result, 'communityLinkGroup')
            clearGroupMetadataCache(parent)
            clearGroupMetadataCache(group)
            return true
        },
        /**
         * Unlink a group from its community (parent) group. Same
         * experimental status and stanza source as communityLinkGroup.
         */
        communityUnlinkGroup: async (parentJid, groupJid) => {
            const parent = requireGroupJid(parentJid, 'parentJid')
            const group = requireGroupJid(groupJid, 'groupJid')
            if (parent === group) {
                throw invalid('parentJid and groupJid must be different groups')
            }
            const result = await groupQuery(parent, 'set', [{
                tag: 'unlink',
                attrs: { unlink_type: 'sub_group' },
                content: [{ tag: 'group', attrs: { jid: group } }]
            }])
            throwIfErrorNode(result, 'communityUnlinkGroup')
            clearGroupMetadataCache(parent)
            clearGroupMetadataCache(group)
            return true
        },
        groupFetchAllParticipating
    }
}

const extractGroupMetadata = (result) => {
    throwIfErrorNode(result, 'group metadata query')
    const group = WABinary_1.getBinaryNodeChild(result, 'group')
    if (!group) {
        // Surface the server error with its code instead of crashing on
        // group.attrs with an opaque TypeError (upstream behaviour).
        throw new boom_1.Boom('Invalid group metadata response: missing <group> node', { data: result })
    }
    if (!group.attrs?.id) {
        throw new boom_1.Boom('Invalid group metadata response: missing group id', { data: group })
    }
    const descChild = WABinary_1.getBinaryNodeChild(group, 'description')
    const mode = group.attrs.addressing_mode === 'lid' ? Types_1.WAMessageAddressingMode.LID : Types_1.WAMessageAddressingMode.PN

    let desc
    let descId
    let descOwner
    let descOwnerPn
    let descOwnerLid
    let descOwnerUsername
    let descTime

    if (descChild) {
        desc = WABinary_1.getBinaryNodeChildString(descChild, 'body')
        descId = descChild.attrs.id
        const participant = descChild.attrs.participant
        const participantPn = descChild.attrs.participant_pn
        descOwnerPn = toPnJid(participantPn) || toPnJid(participant)
        descOwnerLid = toLidJid(participant) || toLidJid(descChild.attrs.participant_lid)
        descOwnerUsername = pickUsername(descChild.attrs.participant_username, descChild.attrs.username, participant)
        descOwner = descOwnerPn || descOwnerLid
            || (descOwnerUsername ? `@${descOwnerUsername}` : undefined)
            || (participant ? WABinary_1.jidNormalizedUser(participant) || participant : undefined)
        descTime = toFiniteNumber(descChild.attrs.t)
    }

    const groupId = group.attrs.id.includes('@') ? WABinary_1.jidNormalizedUser(group.attrs.id) : WABinary_1.jidEncode(group.attrs.id, 'g.us')
    const eph = WABinary_1.getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration
    // Advanced Chat Privacy (limit sharing): presence of the
    // <limit_sharing_enabled> child means it is on (WA Web group parser).
    const limitSharingNode = WABinary_1.getBinaryNodeChild(group, 'limit_sharing_enabled')
    const limitSharing = !!limitSharingNode
        && limitSharingNode.attrs?.state !== 'off'
        && limitSharingNode.attrs?.state !== 'false'
    const memberAddMode = WABinary_1.getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add'
    const rawMemberShareGroupHistoryMode = WABinary_1.getBinaryNodeChildString(group, 'member_share_group_history_mode')
    const memberShareGroupHistoryMode = MEMBER_SHARE_HISTORY_MODES.includes(rawMemberShareGroupHistoryMode)
        ? rawMemberShareGroupHistoryMode
        : undefined
    const creator = group.attrs.creator
    const ownerPn = toPnJid(group.attrs.creator_pn) || toPnJid(creator)
    const ownerLid = toLidJid(creator) || toLidJid(group.attrs.creator_lid)
    const ownerUsername = pickUsername(group.attrs.creator_username, group.attrs.owner_username, creator)
    const subjectOwnerPn = toPnJid(group.attrs.s_o_pn) || toPnJid(group.attrs.s_o)
    const subjectOwnerLid = toLidJid(group.attrs.s_o) || toLidJid(group.attrs.s_o_lid)
    const subjectOwnerUsername = pickUsername(group.attrs.s_o_username, group.attrs.subject_owner_username, group.attrs.s_o)

    // joinApprovalMode is the group_join state, not the mere presence of
    // the node: a present node with state="off" means approval is off.
    // A node with no state at all keeps the historical presence meaning.
    const approvalNode = WABinary_1.getBinaryNodeChild(group, 'membership_approval_mode')
    const approvalState = WABinary_1.getBinaryNodeChild(approvalNode, 'group_join')?.attrs?.state
        || approvalNode?.attrs?.state
        || WABinary_1.getBinaryNodeChildString(approvalNode, 'group_join')
    const joinApprovalMode = approvalState
        ? approvalState === 'on' || approvalState === 'true'
        : !!approvalNode

    const allowAdminReportsNode = WABinary_1.getBinaryNodeChild(group, 'allow_admin_reports')
    const allowAdminReports = !!allowAdminReportsNode
        && !WABinary_1.getBinaryNodeChild(group, 'not_allow_admin_reports')
        && allowAdminReportsNode.attrs?.state !== 'off'

    // #3395 metadata fields
    const rawMemberLinkMode = WABinary_1.getBinaryNodeChildString(group, 'member_link_mode')
    const memberLinkMode = MEMBER_LINK_MODES.includes(rawMemberLinkMode) ? rawMemberLinkMode : undefined
    const parentNode = WABinary_1.getBinaryNodeChild(group, 'parent')
    const growthNode = WABinary_1.getBinaryNodeChild(group, 'growth_locked')
    const linkedParentRaw = WABinary_1.getBinaryNodeChild(group, 'linked_parent')?.attrs.jid
    const linkedParent = WABinary_1.isJidGroup(linkedParentRaw)
        ? WABinary_1.jidNormalizedUser(linkedParentRaw)
        : undefined

    const participantNodes = WABinary_1.getBinaryNodeChildren(group, 'participant')
    const size = toFiniteNumber(group.attrs?.size)

    const metadata = {
        id: groupId,
        notify: group.attrs.notify,
        addressingMode: mode,
        subject: group.attrs.subject,
        subjectOwner: subjectOwnerPn || subjectOwnerLid
            || (subjectOwnerUsername ? `@${subjectOwnerUsername}` : undefined)
            || group.attrs.s_o,
        subjectOwnerPn,
        subjectOwnerLid,
        subjectOwnerUsername,
        subjectTime: toFiniteNumber(group.attrs.s_t),
        size: size !== undefined && size >= 0 ? size : participantNodes.length,
        creation: toFiniteNumber(group.attrs.creation),
        owner: ownerPn || ownerLid
            || (ownerUsername ? `@${ownerUsername}` : undefined)
            || (creator ? WABinary_1.jidNormalizedUser(creator) || creator : undefined),
        ownerPn,
        ownerLid,
        ownerUsername,
        // ownerCountry is canonical; owner_country_code is a deprecated
        // alias kept only so existing readers do not break. Same value.
        ownerCountry: group.attrs.creator_country_code,
        owner_country_code: group.attrs.creator_country_code,
        desc,
        descId,
        descOwner,
        descOwnerPn,
        descOwnerLid,
        descOwnerUsername,
        descTime,
        linkedParent,
        linkedParentSubject: WABinary_1.getBinaryNodeChild(group, 'linked_parent')?.attrs.subject,
        ...(WABinary_1.getBinaryNodeChild(group, 'membership_approval_request') ? { joinRequestPending: true } : {}),
        memberLinkMode,
        noFrequentlyForwarded: !!WABinary_1.getBinaryNodeChild(group, 'no_frequently_forwarded'),
        allowNonAdminSubGroupCreation: !!WABinary_1.getBinaryNodeChild(group, 'allow_non_admin_sub_group_creation'),
        hiddenGroup: !!WABinary_1.getBinaryNodeChild(group, 'hidden_group'),
        isGeneralChat: !!WABinary_1.getBinaryNodeChild(group, 'general_chat'),
        autoAddDisabled: !!WABinary_1.getBinaryNodeChild(group, 'auto_add_disabled'),
        groupSafetyCheck: !!WABinary_1.getBinaryNodeChild(group, 'group_safety_check'),
        missingParticipantIdentification: !!WABinary_1.getBinaryNodeChild(group, 'missing_participant_identification'),
        ...(WABinary_1.getBinaryNodeChild(group, 'group_join_context') ? { groupJoinContext: true } : {}),
        subgroupCount: parentNode?.attrs?.num_sub_groups ? Number(parentNode.attrs.num_sub_groups) : undefined,
        defaultJoinApproval: parentNode?.attrs?.default_membership_approval_mode
            ? parentNode.attrs.default_membership_approval_mode === 'request_required'
            : undefined,
        growthLock: growthNode?.attrs?.type && growthNode.attrs.expiration
            ? { type: growthNode.attrs.type, expiration: Number(growthNode.attrs.expiration) }
            : null,
        ephemeralTrigger: (() => {
            const trigger = WABinary_1.getBinaryNodeChild(group, 'ephemeral')?.attrs.trigger
            return trigger ? Number(trigger) : undefined
        })(),
        restrict: !!WABinary_1.getBinaryNodeChild(group, 'locked'),
        announce: !!WABinary_1.getBinaryNodeChild(group, 'announcement'),
        suspended: !!WABinary_1.getBinaryNodeChild(group, 'suspended'),
        allowAdminReports,
        isCommunity: !!WABinary_1.getBinaryNodeChild(group, 'parent'),
        isCommunityAnnounce: !!(WABinary_1.getBinaryNodeChild(group, 'default_sub_group') ||
            WABinary_1.getBinaryNodeChild(group, 'default_sub_community')),
        joinApprovalMode,
        ...(approvalState ? { joinApprovalModeState: joinApprovalMode ? 'on' : 'off' } : {}),
        memberAddMode,
        ...(memberShareGroupHistoryMode ? { memberShareGroupHistoryMode } : {}),
        participants: participantNodes.map(({ attrs }) => {
            const phoneNumber = toPnJid(attrs.phone_number) || toPnJid(attrs.jid)
            const lid = toLidJid(attrs.jid) || toLidJid(attrs.lid)
            const username = pickUsername(attrs.participant_username, attrs.username, attrs.jid)
            // id is the participant jid exactly as the server addresses
            // them -- the @lid in LID-addressed groups, so it compares
            // equal to key.participant. It is NOT PN-first; the phone
            // number and LID are in phoneNumber/pn and lid. A username is
            // only ever taken from an explicit username attr or an
            // '@name' identity, never derived from a LID/PN jid.
            const id = (attrs.jid && !attrs.jid.startsWith('@') ? WABinary_1.jidNormalizedUser(attrs.jid) : '')
                || phoneNumber || lid
                || (username ? `@${username}` : '')
                || attrs.jid

            return {
                id,
                phoneNumber,
                pn: phoneNumber,
                lid,
                username,
                admin: (attrs.type === 'admin' || attrs.type === 'superadmin' ? attrs.type : null),
                notify: attrs.notify,
                // #3395: failed add on create, join time, history state
                ...(attrs.error ? { error: attrs.error } : {}),
                ...(attrs.join_time ? { joinTime: Number(attrs.join_time) } : {}),
                ...(attrs.group_history_sent === 'true'
                    ? { historySentState: 'HISTORY_SENT' }
                    : attrs.group_history_sent === 'false'
                        ? { historySentState: 'HISTORY_NOT_SENT' }
                        : attrs.group_history_sent_state
                            ? { historySentState: attrs.group_history_sent_state }
                            : {})
            }
        }),
        ephemeralDuration: toFiniteNumber(eph),
        limitSharing,
        advancedChatPrivacy: limitSharing,
    }

    return metadata
}

module.exports = {
    makeGroupsSocket,
    extractGroupMetadata
}
