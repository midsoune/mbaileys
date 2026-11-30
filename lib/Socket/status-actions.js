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

const makeStatusActionMethods = ({ socket, ev, authState, lidMapping, logger }) => {
    const ownJids = [authState?.creds?.me?.id, authState?.creds?.me?.lid].filter(Boolean)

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

    const getActionKey = async (status, expectedKind) => {
        if (getStatusKind(status) !== expectedKind) {
            throw new boom.Boom(`Expected a ${expectedKind === 'group' ? 'group status' : 'personal status'} message`, { statusCode: 400 })
        }
        const key = getStatusKey(status)
        const author = getStatusAuthorJid(status)
        if (!author) throw new boom.Boom('Could not resolve the status author', { statusCode: 400 })
        for (const ownJid of ownJids) {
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

    const likeStatus = async (status, emoji, options = {}) => {
        if (typeof emoji !== 'string' || !emoji.trim()) {
            throw new boom.Boom('Status reaction must be a non-empty string', { statusCode: 400 })
        }
        const key = await getActionKey(status, 'status')
        const author = getStatusAuthorJid(status)
        return socket.sendMessage(STATUS_JID, {
            react: { text: emoji, key }
        }, { ...options, statusJidList: [author] })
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
        return Utils.downloadMediaMessage(status, type, options)
    }

    const likeGroupStatus = async (status, emoji, options = {}) => {
        if (typeof emoji !== 'string' || !emoji.trim()) {
            throw new boom.Boom('Status reaction must be a non-empty string', { statusCode: 400 })
        }
        const key = await getActionKey(status, 'group')
        return socket.sendMessage(key.remoteJid, { react: { text: emoji, key } }, options)
    }

    const viewGroupStatus = async status => socket.readMessages([await getActionKey(status, 'group')])

    return {
        onStatusMessage,
        likeStatus,
        viewStatus,
        commentStatus,
        downloadStatus,
        likeGroupStatus,
        viewGroupStatus
    }
}

module.exports = { makeStatusActionMethods, getStatusKind, getStatusAuthorJid, getStatusKey }
