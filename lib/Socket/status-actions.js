"use strict"

const boom = require("@hapi/boom")
const WABinary = require("../WABinary")
const Utils = require("../Utils")
const { prepareModernMessageContent } = require("../Utils/modern-messages")

const STATUS_JID = WABinary.STORIES_JID
const GROUP_STATUS_FIELDS = new Set(['groupStatusMessage', 'groupStatusMessageV2'])
const WRAPPERS = new Set([
    'deviceSentMessage',
    'documentWithCaptionMessage',
    'editedMessage',
    'ephemeralMessage',
    'groupMentionedMessage',
    'message',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension'
])

const getStatusKey = status => {
    const key = status?.key || status?.fakeObj?.key || status
    if (!key || typeof key !== 'object' || typeof key.id !== 'string' || !key.id) {
        throw new boom.Boom('A status message or message key with an id is required', { statusCode: 400 })
    }
    return key
}

const hasGroupStatus = message => {
    const queue = [message?.message, message?.fakeObj?.message, message?.message?.message]
        .filter(value => value && typeof value === 'object')
    const visited = new WeakSet()
    while (queue.length) {
        const current = queue.shift()
        if (!current || typeof current !== 'object' || visited.has(current)) continue
        visited.add(current)
        for (const [field, value] of Object.entries(current)) {
            if (GROUP_STATUS_FIELDS.has(field)) return true
            if (WRAPPERS.has(field) && value && typeof value === 'object') queue.push(value)
        }
    }
    return false
}

const getStatusKind = status => {
    if (hasGroupStatus(status)) return 'group'
    const key = status?.key || status?.fakeObj?.key || status
    if (WABinary.isJidStatusBroadcast(key?.remoteJid) ||
        WABinary.isJidStatusBroadcast(key?.remoteJidAlt)) return 'status'
    return undefined
}

const getStatusAuthorJid = status => {
    const key = status?.key || status?.fakeObj?.key || status
    const isStatusJid = WABinary.isJidStatusBroadcast(key?.remoteJid)
    const candidates = isStatusJid
        ? [key?.participant, key?.participantAlt, key?.remoteJidAlt, status?.sender, status?.from]
        : [key?.participant, key?.participantAlt, status?.sender, status?.from]
    return candidates.find(jid =>
        typeof jid === 'string' && (WABinary.isJidUser(jid) || WABinary.isLidUser(jid))
    )
}

const makeStatusActionMethods = ({ socket, ev, authState, lidMapping, logger, groupMetadata }) => {
    // read live: the socket is built before pairing, when creds.me is
    // still unset, and the account can change on re-link
    const ownJids = () => [authState?.creds?.me?.id, authState?.creds?.me?.lid].filter(Boolean)

    const aliasesFor = async jid => {
        const aliases = new Set([WABinary.jidNormalizedUser(jid)])
        try {
            const mapped = WABinary.isLidUser(jid)
                ? await lidMapping?.getPNForLID?.(jid)
                : WABinary.isJidUser(jid)
                    ? await lidMapping?.getLIDForPN?.(jid)
                    : undefined
            if (mapped) aliases.add(WABinary.jidNormalizedUser(mapped))
        } catch (error) {
            logger?.debug?.({ err: error }, 'unable to resolve status author alias')
        }
        return aliases
    }

    const sameIdentity = async (left, right) => {
        const leftAliases = await aliasesFor(left)
        const rightAliases = await aliasesFor(right)
        return [...leftAliases].some(alias => rightAliases.has(alias))
    }

    const isOwnStatusAuthor = async (authorJid) => {
        for (const ownJid of ownJids()) {
            if (await sameIdentity(authorJid, ownJid)) return true
        }
        return false
    }

    const getActionKey = async (status, expectedKind) => {
        if (getStatusKind(status) !== expectedKind) {
            throw new boom.Boom(`Expected a ${expectedKind === 'group' ? 'group status' : 'personal status'} message`, { statusCode: 400 })
        }
        const key = getStatusKey(status)
        const author = getStatusAuthorJid(status)
        if (!author) throw new boom.Boom('Could not resolve the status author', { statusCode: 400 })
        for (const ownJid of ownJids()) {
            if (await sameIdentity(author, ownJid)) {
                throw new boom.Boom('Status actions require a status sent by another account', { statusCode: 400 })
            }
        }
        if (expectedKind === 'group') {
            if (!WABinary.isJidGroup(key.remoteJid)) {
                throw new boom.Boom('Group status key requires a group JID', { statusCode: 400 })
            }
            return { ...key, fromMe: false, participant: key.participant || author }
        }
        return {
            ...key,
            fromMe: false,
            remoteJid: STATUS_JID,
            participant: key.participant || author
        }
    }

    const matchesAuthorFilter = async (message, filter) => {
        if (filter === undefined || filter === 'all' || filter === '*') return true
        const requested = Array.isArray(filter) ? filter : [filter]
        if (!requested.length || requested.some(jid => typeof jid !== 'string' || !jid.trim())) {
            throw new boom.Boom('Status author filter must be "all", "*", or JID/LID values', { statusCode: 400 })
        }
        const author = getStatusAuthorJid(message)
        if (!author) return false
        return (await Promise.all(requested.map(jid => sameIdentity(author, jid)))).some(Boolean)
    }

    const onStatusMessage = (listener, options = {}) => {
        if (typeof listener !== 'function') {
            throw new boom.Boom('onStatusMessage requires a listener function', { statusCode: 400 })
        }
        const handler = ({ messages = [], type } = {}) => {
            for (const message of messages) {
                const kind = getStatusKind(message)
                if (!kind || (kind === 'group' && options.includeGroupStatus === false)) continue
                void matchesAuthorFilter(message, options.from ?? 'all')
                    .then(matches => matches && listener({
                        message,
                        authorJid: getStatusAuthorJid(message),
                        kind,
                        type
                    }))
                    .catch(error => logger?.error?.({ err: error }, 'status listener failed'))
            }
        }
        ev.on('messages.upsert', handler)
        return () => ev.off('messages.upsert', handler)
    }

    /**
     * A status audience must use one JID form. WhatsApp rejects a status stanza
     * that mixes PN (@s.whatsapp.net) and LID (@lid) participants with ack 479,
     * which silently drops the like. LID audiences also need the LID addressing
     * mode on the stanza.
     */
    const statusReactionAudience = (authorJid) => {
        const normalizedAuthor = WABinary.jidNormalizedUser(authorJid)
        if (!WABinary.isJidUser(normalizedAuthor) && !WABinary.isLidUser(normalizedAuthor)) {
            throw new boom.Boom('Could not resolve the status author to a PN or LID JID', { statusCode: 400 })
        }
        const preferLid = WABinary.isLidUser(normalizedAuthor)
        const matchesForm = jid => (preferLid ? WABinary.isLidUser(jid) : WABinary.isJidUser(jid))
        const ownJid = preferLid ? authState?.creds?.me?.lid : authState?.creds?.me?.id
        const audience = [normalizedAuthor]
        if (typeof ownJid === 'string' && ownJid) {
            const normalizedOwn = WABinary.jidNormalizedUser(ownJid)
            if (matchesForm(normalizedOwn)) {
                audience.push(normalizedOwn)
            }
        }
        return {
            statusJidList: [...new Set(audience)],
            addressingMode: preferLid ? 'lid' : undefined
        }
    }

    const likeStatus = async (status, emoji, options = {}) => {
        if (typeof emoji !== 'string' || !emoji.trim()) {
            throw new boom.Boom('Status reaction must be a non-empty string', { statusCode: 400 })
        }
        const key = await getActionKey(status, 'status')
        // WhatsApp only applies a status like after the status has been viewed,
        // so view it first (best-effort) before sending the reaction.
        try { await viewStatus(status) } catch (error) { logger?.warn?.({ error }, 'viewStatus before likeStatus failed') }
        const authorJid = getStatusAuthorJid(status) || key.participant
        const { statusJidList, addressingMode } = statusReactionAudience(authorJid)
        const { additionalAttributes, ...restOptions } = options
        return socket.sendMessage(STATUS_JID, {
            react: { text: emoji, key }
        }, {
            ...restOptions,
            statusJidList,
            ...(addressingMode
                ? { additionalAttributes: { ...(additionalAttributes || {}), addressing_mode: addressingMode } }
                : additionalAttributes
                    ? { additionalAttributes }
                    : {})
        })
    }

    const viewStatus = async status => socket.readMessages([await getActionKey(status, 'status')])

    const commentStatus = async (status, comment, options = {}) => {
        if (typeof comment !== 'string' && (!comment || typeof comment !== 'object' || Array.isArray(comment))) {
            throw new boom.Boom('Status comment must be text or message content', { statusCode: 400 })
        }
        if (typeof comment === 'string' && !comment.trim()) {
            throw new boom.Boom('Status comment cannot be empty', { statusCode: 400 })
        }
        const key = await getActionKey(status, 'status')
        const author = getStatusAuthorJid(status)
        const modernContent = prepareModernMessageContent({
            comment: {
                targetMessageKey: key,
                content: typeof comment === 'string' ? { text: comment } : comment
            }
        })
        return socket.sendMessage(author, modernContent, options)
    }

    const downloadStatus = (status, type = 'buffer', options = {}) => {
        if (!getStatusKind(status)) {
            throw new boom.Boom('downloadStatus requires a personal or group status message', { statusCode: 400 })
        }
        return Utils.downloadMediaMessage(status, type, options, {
            reuploadRequest: options.reuploadRequest ?? options.updateMediaMessage ?? socket.updateMediaMessage,
            logger: options.logger
        })
    }

    const likeGroupStatus = async (status, emoji, options = {}) => {
        if (typeof emoji !== 'string' || !emoji.trim()) {
            throw new boom.Boom('Status reaction must be a non-empty string', { statusCode: 400 })
        }
        const key = await getActionKey(status, 'group')
        try { await viewGroupStatus(status) } catch (error) { logger?.warn?.({ error }, 'viewGroupStatus before likeGroupStatus failed') }
        // F14: groupStatus is internal to this action; caller options merge first
        return socket.sendMessage(key.remoteJid, { react: { text: emoji, key } }, { ...options, groupStatus: true })
    }

    const viewGroupStatus = async status => socket.readMessages([await getActionKey(status, 'group')])

    /**
     * WhatsApp only applies a group-status revoke when the stanza also carries
     * a `<meta is_group_status="true" origin="group_status"/>` node (WA Web
     * genMetaNode). Without it the server acks the REVOKE and nothing happens,
     * which is why a plain `{ delete: key }` send looked successful and failed.
     */
    const groupStatusMetaNode = () => ({
        tag: 'meta',
        attrs: { is_group_status: 'true', origin: 'group_status' },
        content: undefined
    })

    const isGroupAdmin = async (jid) => {
        if (typeof groupMetadata !== 'function') return undefined
        let metadata
        try {
            metadata = await groupMetadata(jid)
        }
        catch {
            return undefined
        }
        if (!Array.isArray(metadata?.participants)) return undefined
        const ownAliases = new Set()
        for (const ownJid of ownJids()) {
            for (const alias of await aliasesFor(ownJid)) ownAliases.add(alias)
        }
        for (const participant of metadata.participants) {
            if (participant?.admin !== 'admin' && participant?.admin !== 'superadmin') continue
            const ids = [participant.id, participant.lid, participant.jid, participant.phoneNumber]
                .filter(candidate => typeof candidate === 'string' && candidate)
            for (const id of ids) {
                const aliases = await aliasesFor(id)
                if ([...aliases].some(alias => ownAliases.has(alias))) return true
            }
        }
        return false
    }

    const groupStatusRevokeKeys = async (jid, key, authorJid, fromMe) => {
        if (fromMe) {
            return [{ remoteJid: jid, id: key.id, fromMe: true }]
        }
        const participants = []
        const pushParticipant = candidate => {
            if (typeof candidate !== 'string' || !candidate) return
            const normalized = WABinary.jidNormalizedUser(candidate)
            if (!WABinary.isJidUser(normalized) && !WABinary.isLidUser(normalized)) return
            if (!participants.includes(normalized)) participants.push(normalized)
        }
        pushParticipant(key.participant)
        pushParticipant(authorJid)
        pushParticipant(key.participantAlt)
        for (const candidate of [key.participant, authorJid, key.participantAlt].filter(Boolean)) {
            for (const alias of await aliasesFor(candidate)) pushParticipant(alias)
        }
        return participants.map(participant => ({
            remoteJid: jid,
            id: key.id,
            fromMe: false,
            participant
        }))
    }

    /**
     * Delete a group status. A group admin (or the status author) removes it for
     * everyone. When the connected account is neither, WhatsApp has no remote
     * "delete for me" for group statuses, so `{ forEveryone: false }` removes it
     * from this session only by emitting `messages.delete`.
     */
    const deleteGroupStatus = async (jidOrStatus, keyOrOptions, maybeOptions = {}) => {
        let jid
        let key
        let options
        if (typeof jidOrStatus === 'string') {
            jid = jidOrStatus
            key = keyOrOptions
            options = maybeOptions || {}
        }
        else {
            key = getStatusKey(jidOrStatus)
            jid = key.remoteJid || key.remoteJidAlt
            options = keyOrOptions || {}
        }
        if (typeof jid !== 'string' || !WABinary.isJidGroup(jid)) {
            throw new boom.Boom('deleteGroupStatus needs the @g.us group JID of the group status', { statusCode: 400 })
        }
        if (!key || typeof key !== 'object' || typeof key.id !== 'string' || !key.id.trim()) {
            throw new boom.Boom('deleteGroupStatus needs the group status message key with an id', { statusCode: 400 })
        }
        const authorJid = getStatusAuthorJid({ key })
        const fromMe = key.fromMe === true || (authorJid ? await isOwnStatusAuthor(authorJid) : false)
        const forEveryone = options.forEveryone !== false
        const targetJid = WABinary.jidNormalizedUser(jid)
        if (forEveryone && !fromMe) {
            const admin = await isGroupAdmin(targetJid)
            if (admin === false) {
                throw new boom.Boom('Only a group admin or the status author can delete a group status for everyone; pass { forEveryone: false } to remove it for this session only', {
                    statusCode: 403,
                    data: { jid: targetJid, id: key.id, reason: 'not-a-group-admin' }
                })
            }
        }
        const keys = await groupStatusRevokeKeys(targetJid, key, authorJid, fromMe)
        if (!forEveryone) {
            ev?.emit?.('messages.delete', { keys })
            return { deleted: 'local', keys }
        }
        if (!keys.length) {
            throw new boom.Boom('Could not resolve the group status author from its JID/LID key fields', { statusCode: 400 })
        }
        const sendOptions = options.sendOptions || {}
        const edit = fromMe ? '7' : '8'
        const failures = []
        for (const candidate of keys) {
            try {
                await socket.sendMessage(targetJid, { delete: candidate }, {
                    groupStatus: true,
                    ...sendOptions,
                    additionalAttributes: { ...(sendOptions.additionalAttributes || {}), edit },
                    additionalNodes: [...(sendOptions.additionalNodes || []), groupStatusMetaNode()]
                })
                return { deleted: 'everyone', key: candidate, forEveryone: true }
            }
            catch (error) {
                failures.push({
                    participantType: WABinary.isLidUser(candidate.participant || '') ? 'lid' : 'phone',
                    message: error?.message || String(error)
                })
            }
        }
        throw new boom.Boom(`WhatsApp rejected ${failures.length} group-status revoke attempt(s)`, {
            statusCode: 502,
            data: { jid: targetJid, id: key.id, failures }
        })
    }

    /** Subscribe to group statuses only. `autoDelete: true` deletes each new group status. */
    const onGroupStatusMessage = (listener, options = {}) => {
        if (typeof listener !== 'function') {
            throw new boom.Boom('onGroupStatusMessage requires a listener function', { statusCode: 400 })
        }
        const { autoDelete = false, deleteOptions = {}, ...listenerOptions } = options
        return onStatusMessage(async event => {
            if (event.kind !== 'group') return
            if (autoDelete) {
                try {
                    await deleteGroupStatus(event.message, deleteOptions)
                }
                catch (error) {
                    logger?.error?.({ error, id: event.message?.key?.id }, 'automatic group status delete failed')
                }
            }
            await listener(event)
        }, { ...listenerOptions, includeGroupStatus: true })
    }

    return {
        onStatusMessage,
        onGroupStatusMessage,
        likeStatus,
        viewStatus,
        commentStatus,
        downloadStatus,
        likeGroupStatus,
        viewGroupStatus,
        deleteGroupStatus
    }
}

module.exports = { makeStatusActionMethods, getStatusKind, getStatusAuthorJid, getStatusKey }
