"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const node_cache_1 = __importDefault(require("@cacheable/node-cache"))
const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const path_1 = require("path")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Utils_1 = require("../Utils")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const WAUSync_1 = require("../WAUSync")
const username_1 = require("./username")
const link_preview_1 = require("../Utils/link-preview")
const make_keyed_mutex_1 = require("../Utils/make-mutex")
const message_composer_1 = require("../Utils/message-composer")
const rich_message_utils_1 = require("../Utils/rich-message-utils")
const newsletter_media_1 = require("../Utils/newsletter-media")
const status_actions_1 = require("./status-actions")
const sender_key_memory_1 = require("./sender-key-memory")
const known_groups_1 = require("./known-groups")
const device_cache_1 = require("./device-cache")
const sent_uploads_1 = require("../Utils/sent-uploads")
const send_rate_limiter_1 = require("../Utils/send-rate-limiter")
const { isRegularUser, issueTcTokenIfNeeded, resolveTcTokenJid } = require("../Utils/tc-token-utils")
const { askForKeys } = require("../Utils/key-requests")

// #3001: WhatsApp association names. `HD` is a shortcut for an HD image or video copy.
const { AssociationType } = WAProto_1.proto.MessageAssociation
const messageAssociationTypes = {
    UNKNOWN: AssociationType.UNKNOWN,
    MEDIA_ALBUM: AssociationType.MEDIA_ALBUM,
    BOT_PLUGIN: AssociationType.BOT_PLUGIN,
    EVENT_COVER_IMAGE: AssociationType.EVENT_COVER_IMAGE,
    STATUS_POLL: AssociationType.STATUS_POLL,
    HD_VIDEO_DUAL_UPLOAD: AssociationType.HD_VIDEO_DUAL_UPLOAD,
    STATUS_EXTERNAL_RESHARE: AssociationType.STATUS_EXTERNAL_RESHARE,
    MEDIA_POLL: AssociationType.MEDIA_POLL,
    STATUS_ADD_YOURS: AssociationType.STATUS_ADD_YOURS,
    STATUS_NOTIFICATION: AssociationType.STATUS_NOTIFICATION,
    HD_IMAGE_DUAL_UPLOAD: AssociationType.HD_IMAGE_DUAL_UPLOAD,
    STICKER_ANNOTATION: AssociationType.STICKER_ANNOTATION,
    MOTION_PHOTO: AssociationType.MOTION_PHOTO,
    STATUS_LINK_ACTION: AssociationType.STATUS_LINK_ACTION,
    VIEW_ALL_REPLIES: AssociationType.VIEW_ALL_REPLIES,
    STATUS_ADD_YOURS_AI_IMAGINE: AssociationType.STATUS_ADD_YOURS_AI_IMAGINE,
    STATUS_QUESTION: AssociationType.STATUS_QUESTION,
    STATUS_ADD_YOURS_DIWALI: AssociationType.STATUS_ADD_YOURS_DIWALI,
    STATUS_REACTION: AssociationType.STATUS_REACTION,
    HEVC_VIDEO_DUAL_UPLOAD: AssociationType.HEVC_VIDEO_DUAL_UPLOAD,
    POLL_ADD_OPTION: AssociationType.POLL_ADD_OPTION,
    AV1_VIDEO_DUAL_UPLOAD: AssociationType.AV1_VIDEO_DUAL_UPLOAD,
    STREAMED_HD_VIDEO_DUAL_UPLOAD: AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD,
    ORIGINAL_VIDEO_DUAL_UPLOAD: AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD,
    ORIGINAL_IMAGE_DUAL_UPLOAD: AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD,
    STREAMED_HEVC_VIDEO_DUAL_UPLOAD: AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD ?? 25,
    AVIF_IMAGE_DUAL_UPLOAD: AssociationType.AVIF_IMAGE_DUAL_UPLOAD ?? 26
}

// #2995: the channel delivery schema defines the HD values. WA Web currently publishes
// this attribute for media polls.
const newsletterAssociationTypes = {
    [AssociationType.MEDIA_POLL]: 'media_poll',
    [AssociationType.HD_IMAGE_DUAL_UPLOAD]: 'hd_image_dual_upload',
    [AssociationType.HD_VIDEO_DUAL_UPLOAD]: 'hd_video_dual_upload',
    [AssociationType.HEVC_VIDEO_DUAL_UPLOAD]: 'hevc_video_dual_upload',
    [AssociationType.AV1_VIDEO_DUAL_UPLOAD]: 'av1_video_dual_upload',
    [AssociationType.STREAMED_HD_VIDEO_DUAL_UPLOAD]: 'streamed_hd_video_dual_upload',
    [AssociationType.ORIGINAL_VIDEO_DUAL_UPLOAD]: 'original_video_dual_upload',
    [AssociationType.ORIGINAL_IMAGE_DUAL_UPLOAD]: 'original_image_dual_upload',
    [messageAssociationTypes.STREAMED_HEVC_VIDEO_DUAL_UPLOAD]: 'streamed_hevc_video_dual_upload',
    [messageAssociationTypes.AVIF_IMAGE_DUAL_UPLOAD]: 'avif_image_dual_upload'
}

// Whether the content is view once media; a view once wrapper around anything else does not count
const isViewOnceMedia = (message) => {
    const inner = message.ephemeralMessage?.message ?? message
    const wrapped = (inner.viewOnceMessage || inner.viewOnceMessageV2 || inner.viewOnceMessageV2Extension)?.message
    return !!(wrapped?.imageMessage || wrapped?.videoMessage || wrapped?.ptvMessage || wrapped?.audioMessage)
}

const NEWSLETTER_MEDIA_TYPES = new Set(['audio', 'contact_array', 'document', 'gif', 'image', 'location', 'livelocation', 'ptt', 'ptv', 'sticker', 'sticker_pack', 'url', 'vcard', 'video'])
const getNewsletterMediaPayload = (message) => {
    const key = Utils_1.getContentType(message)
    const payload = key && message[key]
    return payload && typeof payload === 'object' ? payload : undefined
}

const associateMessage = (message, associationType, parentKey, isNewsletterMutation, jid) => {
    const edit = message.message?.protocolMessage
    // Legacy album associations are written on the outer message, including for edits.
    const attachToEdit = associationType !== AssociationType.MEDIA_ALBUM &&
        (isNewsletterMutation || (associationType === AssociationType.MEDIA_POLL && !!edit?.editedMessage))
    const child = attachToEdit ? edit?.editedMessage : message.message
    if (!child || typeof child !== 'object') {
        throw new boom_1.Boom('Association parent message has no content to attach to', { statusCode: 400 })
    }
    if (!parentKey?.id) {
        throw new boom_1.Boom('Association requires a parent message key with an id', { statusCode: 400 })
    }
    const { messageContextInfo, ...payload } = child
    const childContext = {
        ...messageContextInfo,
        messageAssociation: { associationType, parentMessageKey: parentKey }
    }
    if (associationType === AssociationType.MEDIA_POLL) {
        const wrapped = { pollCreationOptionImageMessage: { message: payload }, messageContextInfo: childContext }
        if (attachToEdit && edit) {
            edit.editedMessage = wrapped
        } else {
            message.message = wrapped
        }
    } else if ((associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD ||
            associationType === AssociationType.STICKER_ANNOTATION) && !WABinary_1.isJidNewsletter(jid)) {
        // WA Web wraps HD images and sticker annotations in associatedChildMessage
        // so clients that do not recognize the association skip the child.
        message.message = { associatedChildMessage: { message: payload }, messageContextInfo: childContext }
    } else {
        child.messageContextInfo = childContext
    }
}

const { newsletterAckKey } = newsletter_media_1
const messageAckKey = (jid, id) => newsletterAckKey(WABinary_1.isJidNewsletter(jid) ? jid : WABinary_1.jidNormalizedUser(jid), id)

const assertJidArg = (jid, name = 'jid') => {
    if (typeof jid !== 'string' || !jid.includes('@') || !WABinary_1.jidDecode(jid)?.user) {
        throw new boom_1.Boom(`${name} must be a valid JID`, { statusCode: 400 })
    }
    return jid
}
const assertObjectArg = (value, name) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new boom_1.Boom(`${name} must be an object`, { statusCode: 400 })
    }
    return value
}
// additionalAttributes must never override stanza addressing/identity (32)
const sanitizeAdditionalAttributes = (attrs) => {
    if (!attrs) return attrs
    const { to, id, from, participant, recipient, server_id, ...rest } = attrs
    return rest
}

const makeMessagesSocket = (config, pendingMessageAcks = new Map(), newsletterServerIds, sentToMissedDevices) => {
    const { logger, maxMsgRetryCount, linkPreviewImageThumbnailWidth, generateHighQualityLinkPreview, options: axiosOptions, patchMessageBeforeSending, cachedGroupMetadata, enableRecentMessageCache, recentMessageCache } = config
    let sock
    const baseSock = username_1.makeUsernameSocket(config)
    const { ev, ws, authState, processingMutex, signalRepository, upsertMessage, createCallLink, query, fetchPrivacySettings, sendNode, groupQuery, groupMetadata, groupToggleEphemeral, newsletterWMexQuery, executeUSyncQuery, resolveUsername, resolveUsernames, messageSecretStore, getCloseFriends } = baseSock
    const messageSecurityStore = config.messageSecurityStore ||
        new Utils_1.MessageSecurityStore(authState.keys, logger)

    const userDevicesCache = config.userDevicesCache || new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.USER_DEVICES,
        useClones: false
    })
    const deviceLookups = device_cache_1.makeDeviceLookups()

    // scheduled messages waiting to be revealed/posted, orphan reveal keys, sent id -> revealKeyId (#3163/#3165)
    const scheduledMessageCache = config.scheduledMessageCache || new node_cache_1.default({
        stdTTL: Utils_1.SCHEDULED_MESSAGE_RETENTION_SECONDS,
        useClones: false
    })

    // Sent-status audience cache: status id -> statusJidList it was sent to, so deleteStatus(id) / sendMessage({ delete })
    // can revoke for the exact original audience without the caller remembering it.
    const sentStatusAudience = new Map()
    const STATUS_AUDIENCE_TTL_MS = 24 * 60 * 60 * 1000
    const STATUS_AUDIENCE_MAX = 200
    // Persisted entries are capped and expired through an index record: the auth store cannot be enumerated, so without it
    // every status ever sent left its audience behind forever.
    let statusAudienceChain = Promise.resolve()
    const pruneStatusAudienceIndex = (mutate) => {
        statusAudienceChain = statusAudienceChain.catch(() => undefined).then(async () => {
            const stored = (await authState.keys.get('status-audience', ['__index']).catch(() => ({})))?.__index
            let index = Array.isArray(stored) ? stored.filter(e => e?.id && typeof e.ts === 'number') : []
            index = mutate(index)
            const cutoff = Date.now() - STATUS_AUDIENCE_TTL_MS
            const kept = index.filter(e => e.ts >= cutoff).slice(-STATUS_AUDIENCE_MAX)
            const dropped = index.filter(e => !kept.includes(e))
            const updates = { __index: kept }
            for (const e of dropped) {
                updates[e.id] = null
                sentStatusAudience.delete(e.id)
            }
            await authState.keys.set({ 'status-audience': updates })
        }).catch(() => {})
        return statusAudienceChain
    }
    const rememberStatusAudience = (id, list) => {
        if (!id || !Array.isArray(list) || !list.length) return
        const entry = { list: [...list], ts: Date.now() }
        sentStatusAudience.delete(id)
        sentStatusAudience.set(id, entry)
        const cutoff = Date.now() - STATUS_AUDIENCE_TTL_MS
        for (const [k, v] of sentStatusAudience) {
            if (v.ts < cutoff || sentStatusAudience.size > STATUS_AUDIENCE_MAX) sentStatusAudience.delete(k)
        }
        authState.keys.set({ 'status-audience': { [id]: entry } }).catch(() => {})
        pruneStatusAudienceIndex(index => [...index.filter(e => e.id !== id), { id, ts: entry.ts }])
    }
    const getStatusAudience = async (id) => {
        if (!id) return null
        let entry = sentStatusAudience.get(id)
        if (!entry) {
            entry = (await authState.keys.get('status-audience', [id]).catch(() => ({})))?.[id]
            if (entry?.list?.length) sentStatusAudience.set(id, entry)
        }
        if (!entry?.list?.length || Date.now() - (entry.ts || 0) > STATUS_AUDIENCE_TTL_MS) {
            if (entry) forgetStatusAudience(id)
            return null
        }
        return [...entry.list]
    }
    const forgetStatusAudience = (id) => {
        if (!id) return
        sentStatusAudience.delete(id)
        authState.keys.set({ 'status-audience': { [id]: null } }).catch(() => {})
        pruneStatusAudienceIndex(index => index.filter(e => e.id !== id))
    }

    // Initialize message retry manager if enabled
    const messageRetryManager = enableRecentMessageCache
        ? new Utils_1.MessageRetryManager(logger, maxMsgRetryCount, recentMessageCache)
        : null

    // Share the retry manager on the (single, shared) config object: the receive side (processMessage) is built in a lower
    // layer that cannot see this variable, but it needs the retry cache to resolve poll option names from sent messages when the…
    try { Object.defineProperty(config, 'messageRetryManager', { value: messageRetryManager, enumerable: false, writable: true, configurable: true }) } catch (_) { /* frozen/shared config: retry manager stays on sock */ }

    // Prevent race conditions in Signal session encryption by user
    const encryptionMutex = make_keyed_mutex_1.makeKeyedMutex()
    // #3237: orders group sends against forgetGroupSenderKey (see sender-key-memory.js)
    const senderKeyMemoryGate = sender_key_memory_1.makeSenderKeyMemoryGate()

    // #3481: members of groups already sent to, kept until a notification drops them
    const knownGroups = known_groups_1.makeKnownGroups({ ws, groupMetadata })
    // Created only after a mismatch. A group stays stale until a refresh succeeds, with one attempt a minute.
    // The minute counts for one hash: another one means that something else has changed.
    let groupRefresh
    // The last device lookup of each direct chat after a phash answer, and the hash that caused it (#3483)
    const deviceRefreshes = new Map()
    // IDs of messages we revoked, which must not be sent again to missed devices (#3483)
    const revokedMessages = new Map()
    const rememberBounded = (map, key, value) => {
        map.delete(key)
        map.set(key, value)
        while (map.size > 1024) map.delete(map.keys().next().value)
    }

    let mediaConn
    let mediaConnPromise

    const refreshMediaConn = async (forceGet = false) => {
        if (!forceGet && mediaConn && (Date.now() - mediaConn.fetchDate.getTime()) <= mediaConn.ttl * 1000) {
            return mediaConn
        }

        // Single-flight: concurrent callers (forceGet included) join the fetch
        // already in progress instead of racing to overwrite each other.
        if (mediaConnPromise) {
            return mediaConnPromise
        }

        const pending = (async () => {
            const result = await query({
                tag: 'iq',
                attrs: {
                    type: 'set',
                    xmlns: 'w:m',
                    to: WABinary_1.S_WHATSAPP_NET,
                },
                content: [{ tag: 'media_conn', attrs: {} }]
            })

            const mediaConnNode = WABinary_1.getBinaryNodeChild(result, 'media_conn')

            const node = {
                hosts: WABinary_1.getBinaryNodeChildren(mediaConnNode, 'host').map((host) => ({
                    hostname: host.attrs.hostname,
                    maxContentLengthBytes: +host.attrs.maxContentLengthBytes,
                    fallbackHostname: host.attrs.fallback_hostname || undefined,
                    ip4: host.attrs.ip4 || undefined,
                    ip6: host.attrs.ip6 || undefined,
                    type: host.attrs.type || undefined,
                    fallbackIp4: host.attrs.fallback_ip4 || undefined,
                    fallbackIp6: host.attrs.fallback_ip6 || undefined,
                    downloadTypes: (WABinary_1.getBinaryNodeChild(host, 'download')?.content || []).map(c => c.tag).filter(Boolean),
                })),
                auth: mediaConnNode.attrs.auth,
                ttl: +mediaConnNode.attrs.ttl,
                authTtl: mediaConnNode.attrs.auth_ttl ? +mediaConnNode.attrs.auth_ttl : undefined,
                maxBuckets: mediaConnNode.attrs.max_buckets ? +mediaConnNode.attrs.max_buckets : undefined,
                setIpToken: mediaConnNode.attrs.set_ip_token === '1' || mediaConnNode.attrs.set_ip_token === 'true',
                ipToken: mediaConnNode.attrs.ip_token || undefined,
                fetchDate: new Date()
            }

            logger.debug('fetched media conn')

            mediaConn = node
            return node
        })()

        mediaConnPromise = pending
        try {
            return await pending
        }
        finally {
            // A rejected fetch is never cached: the next call retries instead
            // of re-throwing the same failure forever.
            if (mediaConnPromise === pending) {
                mediaConnPromise = undefined
            }
        }
    }

    // generic send receipt function used for receipts of phone call, read, delivery etc.
    const sendReceipt = async (jid, participant, messageIds, type,
    // `class` attribute; WA Web sends `status` on delivery and read receipts for statuses
    receiptClass, fallbackPeerParticipantPn) => {
        assertJidArg(jid)
        if (!Array.isArray(messageIds) || !messageIds.length || messageIds.some(id => typeof id !== 'string' || !id)) {
            throw new boom_1.Boom('sendReceipt requires a non-empty array of message ids', { statusCode: 400 })
        }
        const node = {
            tag: 'receipt',
            attrs: {
                id: messageIds[0],
            },
        }

        const resolvedClass = receiptClass ?? (WABinary_1.isJidStatusBroadcast(jid) ? 'status' : undefined)
        if (resolvedClass) {
            node.attrs.class = resolvedClass
        }

        const isReadReceipt = type === 'read' || type === 'read-self'

        if (isReadReceipt) {
            node.attrs.t = Utils_1.unixTimestampSeconds().toString()
        }

        if (type === 'sender' && (WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid) || WABinary_1.isHostedPnUser(jid) || WABinary_1.isHostedLidUser(jid))) {
            node.attrs.recipient = WABinary_1.jidNormalizedUser(jid)
            node.attrs.to = participant
        }

        else {
            node.attrs.to = jid
            if (participant) {
                node.attrs.participant = participant
            }
        }

        if (type) {
            node.attrs.type = WABinary_1.isJidNewsletter(jid) ? 'read-self' : type
        }

        if (WABinary_1.isJidStatusBroadcast(jid) && type === 'read' && participant &&
            (WABinary_1.isLidUser(participant) || WABinary_1.isHostedLidUser(participant))) {
            const mappedPn = await signalRepository?.lidMapping?.getPNForLID?.(participant).catch(() => null)
            const peerPn = mappedPn || fallbackPeerParticipantPn
            if (peerPn && (WABinary_1.isPnUser(peerPn) || WABinary_1.isHostedPnUser(peerPn))) {
                node.attrs.peer_participant_pn = WABinary_1.jidNormalizedUser(peerPn)
            }
        }

        const remainingMessageIds = messageIds.slice(1)

        if (remainingMessageIds.length) {
            node.content = [
                {
                    tag: 'list',
                    attrs: {},
                    content: remainingMessageIds.map(id => ({
                        tag: 'item',
                        attrs: { id }
                    }))
                }
            ]
        }

        logger.debug({ count: messageIds.length, type: node.attrs.type }, 'sending receipt for messages')

        await sendNode(node)
    }

    // Correctly bulk send receipts to multiple chats, participants
    const sendReceipts = async (keys, type) => {
        if (!Array.isArray(keys)) {
            throw new boom_1.Boom('sendReceipts requires an array of message keys', { statusCode: 400 })
        }
        if (!keys.length) return
        const groups = new Map()
        for (const { remoteJid, id, participant, participantAlt, fromMe } of keys) {
            if (fromMe || !remoteJid || !id) continue
            const isStatus = WABinary_1.isJidStatusBroadcast(remoteJid)
            const isPsaStatus = isStatus && !!participant && WABinary_1.jidDecode(participant)?.user === '0'
            const effectiveType = type === 'read' && isPsaStatus ? 'read-self' : type
            const receiptClass = isStatus || (WABinary_1.isJidGroup(remoteJid) && messageRetryManager?.isGroupStatusMessage(remoteJid, id)) ? 'status' : undefined
            const peerParticipantPn = isStatus && effectiveType === 'read' && participantAlt &&
                (WABinary_1.isPnUser(participantAlt) || WABinary_1.isHostedPnUser(participantAlt))
                ? WABinary_1.jidNormalizedUser(participantAlt) : undefined
            const groupKey = `${remoteJid}:${participant || ''}:${effectiveType || ''}:${receiptClass || ''}`
            const existing = groups.get(groupKey)
            if (existing) {
                existing.messageIds.push(id)
                if (!existing.peerParticipantPn && peerParticipantPn) existing.peerParticipantPn = peerParticipantPn
            } else {
                groups.set(groupKey, { jid: remoteJid, participant: participant ?? undefined, type: effectiveType, receiptClass, peerParticipantPn, messageIds: [id] })
            }
        }
        for (const group of groups.values()) {
            await sendReceipt(group.jid, group.participant, group.messageIds, group.type, group.receiptClass, group.peerParticipantPn)
        }
    }

    let privacyCache
    let privacyCacheAt = 0
    let privacyPromise
    const getPrivacySettingsCached = async () => {
        if (privacyCache && Date.now() - privacyCacheAt < 30_000) return privacyCache
        privacyPromise ??= fetchPrivacySettings()
            .then(settings => { privacyCache = settings; privacyCacheAt = Date.now(); return settings })
            .finally(() => { privacyPromise = undefined })
        return privacyPromise
    }

    // Bulk read messages. Keys can be from different chats & participants
    const readMessages = async (keys) => {
        if (!Array.isArray(keys)) {
            throw new boom_1.Boom('readMessages requires an array of message keys', { statusCode: 400 })
        }
        if (!keys.length) return
        const privacySettings = await getPrivacySettingsCached()

        // based on privacy settings, we have to change the read type
        const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self'

        await sendReceipts(keys, readType)
    }

    // Mark a voice note played (#3391). Group/newsletter need participant.
    const markPlayed = async (key) => {
        const { remoteJid, id, participant, fromMe } = key || {}
        if (fromMe || !remoteJid || !id) return
        const share = WABinary_1.isJidGroup(remoteJid) || (!WABinary_1.isJidNewsletter(remoteJid) && (await getPrivacySettingsCached()).readreceipts === 'all')
        const attrs = { to: remoteJid, id, type: share ? 'played' : 'played-self', t: String(Date.now()) }
        if (participant && (WABinary_1.isJidGroup(remoteJid) || WABinary_1.isJidBroadcast(remoteJid) || WABinary_1.isJidNewsletter(remoteJid))) {
            attrs.participant = participant
        }
        await sendNode({ tag: 'receipt', attrs })
    }

    // Deduplicate JIDs when both LID and PN versions exist for the SAME user.
    const deduplicateLidPnJids = async (jids) => {
        const list = [...new Set((jids || []).filter(Boolean))]
        const lidJids = list.filter(jid => WABinary_1.isLidUser(jid))
        if (!lidJids.length || !list.some(jid => WABinary_1.isPnUser(jid))) {
            return list
        }
        const lidDevices = new Set(lidJids.map(jid => {
            const decoded = WABinary_1.jidDecode(jid)
            return decoded?.user ? `${decoded.user}:${decoded.device ?? ''}` : undefined
        }).filter(Boolean))
        const drop = new Set()
        await Promise.all(list.filter(jid => WABinary_1.isPnUser(jid)).map(async (pnJid) => {
            try {
                const lid = await signalRepository?.lidMapping?.getLIDForPN?.(WABinary_1.jidNormalizedUser(pnJid))
                const lidUser = lid && WABinary_1.jidDecode(lid)?.user
                const device = WABinary_1.jidDecode(pnJid)?.device
                if (lidUser && lidDevices.has(`${lidUser}:${device ?? ''}`)) {
                    drop.add(pnJid)
                }
            } catch (_) { /* no mapping: keep both identities */ }
        }))
        return list.filter(jid => !drop.has(jid))
    }

    // Normalizes group participant identities into canonical WhatsApp JIDs (LID or PN).
    const normalizeGroupParticipants = async (participants, addressingMode) => {
        if (!Array.isArray(participants) || !participants.length) {
            return []
        }
        const isLidMode = addressingMode === 'lid' || addressingMode === Types_1.WAMessageAddressingMode.LID
        // Work on copies: callers pass cached group metadata, which must not be
        // mutated (a later PN-mode send would inherit LID-rewritten ids).
        const copies = participants.map(participant => participant && typeof participant === 'object' ? { ...participant } : participant)
        const mappingsToStore = []
        // Resolve every participant's LID/PN pair in parallel, preserving order.
        const examined = await Promise.all(copies.map(async (participant) => {
            if (!participant) return {}
            let lid = participant.lid && WABinary_1.isLidUser(participant.lid) ? participant.lid : (participant.id && WABinary_1.isLidUser(participant.id) ? participant.id : undefined)
            let pn = participant.phoneNumber && WABinary_1.isPnUser(participant.phoneNumber)
                ? participant.phoneNumber
                : (participant.pn && WABinary_1.isPnUser(participant.pn) ? participant.pn : (participant.id && WABinary_1.isPnUser(participant.id) ? participant.id : undefined))
            if (lid && !pn && signalRepository?.lidMapping?.getPNForLID) {
                try {
                    const mappedPn = await signalRepository.lidMapping.getPNForLID(lid)
                    if (mappedPn) {
                        pn = WABinary_1.jidDecode(lid)?.device === undefined ? WABinary_1.jidNormalizedUser(mappedPn) : mappedPn
                    }
                } catch (_) {}
            } else if (pn && !lid && signalRepository?.lidMapping?.getLIDForPN) {
                try {
                    const mappedLid = await signalRepository.lidMapping.getLIDForPN(pn)
                    if (mappedLid) {
                        lid = WABinary_1.jidDecode(pn)?.device === undefined ? WABinary_1.jidNormalizedUser(mappedLid) : mappedLid
                    }
                } catch (_) {}
            }
            if (lid && pn) mappingsToStore.push({ lid, pn })
            const canonicalJid = isLidMode ? (lid || pn) : (pn || lid)
            if (canonicalJid) {
                return { canonicalJid }
            }
            let usernameTarget = participant.username
            if (!usernameTarget && typeof participant.id === 'string') {
                const trimmed = participant.id.trim()
                if (trimmed.startsWith('@') && trimmed.length > 1) {
                    usernameTarget = trimmed.slice(1)
                } else if (!trimmed.includes('@') && !/^\d+$/.test(trimmed)) {
                    usernameTarget = trimmed
                }
            }
            if (usernameTarget) {
                return { username: usernameTarget.replace(/^@/, '').toLowerCase().trim() }
            }
            if (participant.id && (WABinary_1.isLidUser(participant.id) || WABinary_1.isPnUser(participant.id))) {
                return { canonicalJid: participant.id }
            }
            logger.warn('[GroupMessage] Participant has no canonical identity or username')
            return {}
        }))
        if (mappingsToStore.length && signalRepository?.lidMapping?.storeLIDPNMappings) {
            try { await signalRepository.lidMapping.storeLIDPNMappings(mappingsToStore) } catch (_) {}
        }
        const resolvedJids = examined.map(entry => entry.canonicalJid).filter(Boolean)
        const usernamesToResolve = examined.map(entry => entry.username).filter(Boolean)
        if (usernamesToResolve.length > 0) {
            const uniqueUsernames = Array.from(new Set(usernamesToResolve))
            const resolveFn = sock?.resolveUsernames || resolveUsernames || (async (list) => {
                const singleFn = sock?.resolveUsername || resolveUsername
                return Promise.all(list.map(u => singleFn(u)))
            })
            const results = await resolveFn(uniqueUsernames)
            const resultMap = new Map(uniqueUsernames.map((username, i) => [username, results[i]]))
            const newMappings = []
            for (const username of usernamesToResolve) {
                const resolution = resultMap.get(username)
                if (!resolution || (!resolution.lid && !resolution.pn && !resolution.jid)) {
                    logger.error('[GroupMessage] Failed to resolve username participant')
                    throw new Types_1.UsernameNotFoundError(username)
                }
                const chosenLid = resolution.lid || (resolution.jid && WABinary_1.isLidUser(resolution.jid) ? resolution.jid : undefined)
                const chosenPn = resolution.pn || (resolution.jid && WABinary_1.isPnUser(resolution.jid) ? resolution.jid : undefined)
                if (chosenLid && chosenPn) newMappings.push({ lid: chosenLid, pn: chosenPn })
                resolvedJids.push(isLidMode ? (chosenLid || chosenPn || resolution.jid) : (chosenPn || chosenLid || resolution.jid))
            }
            if (newMappings.length > 0 && signalRepository?.lidMapping?.storeLIDPNMappings) {
                try { await signalRepository.lidMapping.storeLIDPNMappings(newMappings) } catch (_) {}
            }
        }
        return Array.from(new Set(resolvedJids.filter(Boolean)))
    }

    // Fetch image for groups, user, and newsletter *
    const profilePictureUrl = async (jid, type = 'image', timeoutMs, options = {}) => {
        if (timeoutMs && typeof timeoutMs === 'object') { options = timeoutMs; timeoutMs = undefined }
        assertJidArg(jid)
        if (type !== 'image' && type !== 'preview') {
            throw new boom_1.Boom("profilePictureUrl type must be 'image' or 'preview'", { statusCode: 400 })
        }
        if (WABinary_1.isJidNewsletter(jid)) {
            const node = await newsletterWMexQuery(undefined, Types_1.QueryIds.METADATA, {
                input: { key: jid, type: 'JID', view_role: 'GUEST' },
                fetch_viewer_metadata: true,
                fetch_full_image: type === 'image',
                fetch_creation_time: true
            })
            const result = WABinary_1.getBinaryNodeChild(node, 'result')?.content?.toString()
            if (!result) return null
            let metadata
            try {
                metadata = JSON.parse(result)?.data?.[Types_1.XWAPaths.xwa2_newsletter_metadata]
            } catch (_) {
                return null
            }
            const picture = metadata?.thread_metadata?.picture
            const directPath = type === 'preview'
                ? (picture?.preview_direct_path || picture?.direct_path)
                : picture?.direct_path
            return directPath ? Utils_1.getUrlFromDirectPath(directPath) : null
        }
        const result = await query({
            tag: 'iq',
            attrs: {
                target: WABinary_1.jidNormalizedUser(jid),
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'w:profile:picture'
            },
            content: [{ tag: 'picture', attrs: { type, query: 'url', ...(options.commonGid ? { common_gid: WABinary_1.jidNormalizedUser(options.commonGid) } : {}) } }]
        }, timeoutMs)
        return WABinary_1.getBinaryNodeChild(result, 'picture')?.attrs?.url || null
    }

    // maps receivers to the participant ids of the group, so the fanout uses the group's addressing
    const resolveGroupDirectRecipients = (receivers, participants) => {
        const result = new Set()
        const normalized = (value) => typeof value === 'string' ? WABinary_1.jidNormalizedUser(value) : undefined
        for (const receiver of receivers) {
            const target = normalized(receiver)
            // Domain matters: a LID and a PN with the same digits are different people. Cross-domain matches only via the
            // participant's explicit lid/phoneNumber fields.
            const participant = participants.find(part => target && (
                normalized(part.id) === target ||
                normalized(part.lid) === target ||
                normalized(part.phoneNumber) === target ||
                normalized(part.pn) === target))
            if (participant) {
                result.add(WABinary_1.jidNormalizedUser(participant.id))
            }
        }
        return [...result]
    }
    // Fetch all the devices we've to send a message to
    const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
        if (!Array.isArray(jids)) {
            throw new boom_1.Boom('getUSyncDevices requires an array of JIDs', { statusCode: 400 })
        }
        jids = await deduplicateLidPnJids(jids)
        const meDecoded = WABinary_1.jidDecode(authState.creds.me.id)
        const meLidDecoded = authState.creds.me?.lid ? WABinary_1.jidDecode(authState.creds.me.lid) : undefined
        // Cached rosters are stored after own-device exclusion, but a stale/shared cache may still contain this device; never
        // distribute a sender key to ourselves (PR #3203 guard).
        const isOwnDevice = (device) => {
            const server = device_cache_1.cacheServer(device.server)
            return (server === meDecoded?.server && device.user === meDecoded?.user && device.device === meDecoded?.device) ||
                (server === 'lid' && !!meLidDecoded && device.user === meLidDecoded.user && device.device === meLidDecoded.device)
        }
        // #3462: explicit devices and bots first, then the cached rosters; the rest is asked of WhatsApp.
        // Rosters are keyed by deviceCacheKey (hosted shares the plain roster, LID and PN digits stay apart)
        // and a roster that is not this user's is not used.
        const { deviceResults, toFetch } = await device_cache_1.resolveCachedDevices(jids, useCache, userDevicesCache, logger, isOwnDevice)
        if (!toFetch.length) {
            return deviceResults
        }
        const lookup = deviceLookups.start(toFetch)
        // F6: chunk large fan-outs (a status/group roster in one USync stanza can be refused whole) and never treat a missing
        // reply as "no devices" silently.
        const resultList = []
        for (let i = 0; i < toFetch.length; i += 100) {
            const chunk = toFetch.slice(i, i + 100)
            const usyncQuery = new WAUSync_1.USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol()
            for (const jid of chunk) {
                usyncQuery.withUser(new WAUSync_1.USyncUser().withId(jid))
            }
            const chunkResult = await executeUSyncQuery(usyncQuery)
            if (!chunkResult || !Array.isArray(chunkResult.list)) {
                lookup.end()
                throw new boom_1.Boom('USync device query returned no result', {
                    statusCode: 502,
                    data: { jids: chunk }
                })
            }
            resultList.push(...chunkResult.list)
        }
        const result = { list: resultList }
        if (result) {
            // Extract locally so each result keeps its domain (extractDeviceJids
            // drops the server, which conflates same-digit LID/PN users).
            const meDecoded = WABinary_1.jidDecode(authState.creds.me.id)
            const meLidDecoded = authState.creds.me?.lid ? WABinary_1.jidDecode(authState.creds.me.lid) : undefined
            const deviceMap = {}
            const lidPnPairs = []
            for (const userResult of result.list || []) {
                const decoded = userResult?.id && WABinary_1.jidDecode(userResult.id)
                if (!decoded?.user) continue
                // Learn the LID-PN mapping from the same USync reply, but only when both sides are present: a LID-addressed query echoes
                // the LID back with no PN, and that is not a mapping.
                if ((WABinary_1.isLidUser(userResult.lid) || WABinary_1.isHostedLidUser(userResult.lid)) &&
                    (WABinary_1.isPnUser(userResult.pn) || WABinary_1.isHostedPnUser(userResult.pn))) {
                    lidPnPairs.push({ lid: userResult.lid, pn: userResult.pn })
                }
                const deviceList = userResult.devices?.deviceList
                if (!Array.isArray(deviceList)) continue
                for (const { id: device, keyIndex } of deviceList) {
                    const isMe = (decoded.server === meDecoded?.server && decoded.user === meDecoded?.user) ||
                        (meLidDecoded && decoded.server === 'lid' && decoded.user === meLidDecoded.user)
                    if ((ignoreZeroDevices && device === 0) || (isMe && device === (decoded.server === 'lid' ? meLidDecoded?.device : meDecoded?.device)) || (device !== 0 && !keyIndex)) {
                        continue
                    }
                    const item = { user: decoded.user, server: decoded.server, device, wireJid: WABinary_1.jidEncode(decoded.user, decoded.server, device) }
                    deviceResults.push(item)
                    ;(deviceMap[device_cache_1.deviceCacheKey(decoded)] ??= []).push({ user: item.user, server: item.server, device: item.device })
                }
            }
            if (lidPnPairs.length && signalRepository?.lidMapping?.storeLIDPNMappings) {
                try { await signalRepository.lidMapping.storeLIDPNMappings(lidPnPairs) } catch (_) {}
            }
            // #3675: a list that changed while this query was in flight is not cached from
            // the (older) answer; the change may have named only one address of a pair
            // learned from this answer, so expand changed across lidPnPairs first
            if (lookup.changed.size) {
                for (const { lid, pn } of lidPnPairs) {
                    const keys = [lid, pn].map(jid => device_cache_1.deviceCacheKey(WABinary_1.jidDecode(jid)))
                    if (keys.some(key => lookup.changed.has(key))) keys.forEach(key => lookup.changed.add(key))
                }
            }
            const cacheEntries = Object.entries(deviceMap).filter(([key]) => !lookup.changed.has(key))
            if (cacheEntries.length) {
                if (userDevicesCache.mset) {
                    await userDevicesCache.mset(cacheEntries.map(([key, value]) => ({ key, value })))
                } else {
                    for (const [key, value] of cacheEntries) {
                        await userDevicesCache.set(key, value)
                    }
                }
            }
            for (const key of lookup.changed) {
                if (deviceMap[key]) { try { await userDevicesCache.del(key) } catch (_) {} }
            }
            lookup.end()
            // users the server did not answer for at all: surfaced on
            // the result (and logged), not silently dropped
            const answered = new Set(resultList.map(entry => entry?.id && WABinary_1.jidNormalizedUser(entry.id)).filter(Boolean))
            const missing = toFetch.filter(jid => !answered.has(jid))
            if (missing.length) {
                logger.warn({ missing }, 'USync device query did not answer for every user')
                deviceResults.missing = missing
            }
        }
        // dedupe by wire JID, keeping first occurrence
        const seenWireJids = new Set()
        const deduped = deviceResults.filter(device => {
            if (!device.wireJid || seenWireJids.has(device.wireJid)) return !device.wireJid
            seenWireJids.add(device.wireJid)
            return true
        })
        if (deviceResults.missing) deduped.missing = deviceResults.missing
        return deduped
    }


    // WAWebSendUserMsgJob and WAWebResendUserMsg (#3483): WhatsApp has other devices for this chat than we sent to.
    const sendToMissedDevices = async ({ jid, id, hash }, users, sentTo, resend) => {
        let refresh = deviceRefreshes.get(jid)
        // The same hash means the same devices. Messages that get it share a lookup, and it is not repeated for each
        // one when the lists still differ after it. A device linked since then changes the hash.
        if (refresh?.hash !== hash || performance.now() >= refresh.expiresAt) {
            const done = getUSyncDevices(users, false, false)
            refresh = { hash, done, expiresAt: performance.now() + 60_000 }
            rememberBounded(deviceRefreshes, jid, refresh)
        }
        try {
            await refresh.done
        } catch (err) {
            if (deviceRefreshes.get(jid) === refresh) deviceRefreshes.delete(jid)
            throw err
        }
        // each message has its own missed devices
        const current = await getUSyncDevices(users, true, false)
        // in the chat with yourself both sides have the same devices
        const missed = [...new Map(current.map(device => [device.wireJid, device])).values()]
            .filter(device => device.wireJid && !sentTo.has(device.wireJid))
        if (!missed.length || revokedMessages.has(id)) return
        logger.debug({ jid, devices: missed.map(device => device.wireJid) }, 'sending the message to devices it missed')
        // claimed before the resend so its ack is recognised as the missed-devices one, but F5: released if the resend fails, or
        // the original ack's status update stays suppressed forever
        sentToMissedDevices?.set(messageAckKey(jid, id), true)
        try {
            await resend(missed)
        } catch (err) {
            sentToMissedDevices?.delete(messageAckKey(jid, id))
            throw err
        }
    }

    // Advanced Chat Privacy ("limit sharing"): blocks chat export, automatic media saving and Meta AI features in one chat.
    const advancedChatPrivacyCache = new Map()
    const cacheAdvancedChatPrivacy = async (id, enabled) => {
        advancedChatPrivacyCache.set(id, enabled)
        // PN and LID forms of the same chat share one cached state
        try {
            const alt = WABinary_1.isLidUser(id)
                ? await signalRepository.lidMapping.getPNForLID(id)
                : WABinary_1.isJidUser(id) ? await signalRepository.lidMapping.getLIDForPN(id) : null
            if (alt) advancedChatPrivacyCache.set(WABinary_1.jidNormalizedUser(alt), enabled)
        } catch { }
    }
    ev.on('advanced-chat-privacy.update', (update) => {
        if (update?.id) void cacheAdvancedChatPrivacy(WABinary_1.jidNormalizedUser(update.id), !!update.enabled)
    })

    const setAdvancedChatPrivacy = async (jid, enabled) => {
        if (typeof enabled !== 'boolean') {
            throw new boom_1.Boom('setAdvancedChatPrivacy enabled must be a boolean', { statusCode: 400 })
        }
        const id = WABinary_1.jidNormalizedUser(jid)
        if (WABinary_1.isJidGroup(id)) {
            // Enabling group ACP is gated server-side (426 Upgrade Required from MEX, even for group admins and the latest Baileys
            // version: the server requires the primary phone's capability).
            if (enabled) {
                throw new boom_1.Boom('setAdvancedChatPrivacy: enabling Advanced Chat Privacy for a group is not supported from a linked device (server returns 426 Upgrade Required); enable it from the primary phone. Turning it off works.', { statusCode: 426, data: { id, enabled } })
            }
            const result = await query({
                tag: 'iq',
                attrs: { type: 'get', to: WABinary_1.S_WHATSAPP_NET, xmlns: 'w:mex' },
                content: [{
                    tag: 'query',
                    attrs: { query_id: '24688994337458819' },
                    content: Buffer.from(JSON.stringify({
                        variables: {
                            group_id: id,
                            input: {
                                limit_sharing: {
                                    limit_sharing_enabled: enabled,
                                    limit_sharing_trigger: 'CHAT_SETTING'
                                }
                            }
                        }
                    }), 'utf-8')
                }]
            })
            // MEX errors arrive as JSON ({data:null,errors:[...]}) or, on the first response, an argo blob whose strings still name
            // the error (e.g. "Upgrade Required", "Bad Request").
            const resultText = JSON.stringify(result, (key, value) =>
                value?.type === 'Buffer' ? Buffer.from(value.data).toString('utf-8') : value)
            const errorMatch = resultText.match(/"message":"([^"]+)"|"error_code":(\d+)/)
                || resultText.match(/Upgrade Required|Bad Request/)
            if (errorMatch && !resultText.includes('xwa2_group_update_property":{}')
                && (resultText.includes('"errors"') || resultText.includes('Upgrade Required') || resultText.includes('Bad Request'))) {
                const message = errorMatch[1] || errorMatch[0]
                throw new boom_1.Boom(`setAdvancedChatPrivacy failed: ${message}`, {
                    statusCode: message === 'Upgrade Required' ? 426 : +(errorMatch[2] || 400),
                    data: { id, enabled }
                })
            }
            await cacheAdvancedChatPrivacy(id, enabled)
            ev.emit('advanced-chat-privacy.update', { id, enabled, action: enabled ? 'on' : 'off', trigger: 'CHAT_SETTING' })
            return { id, enabled }
        }
        if (WABinary_1.isJidUser(id) || WABinary_1.isLidUser(id)) {
            // wrapped in limitSharingMessage like WA Web (#3309)
            const messageId = await relayMessage(id, {
                limitSharingMessage: {
                    message: {
                        protocolMessage: {
                            type: WAProto_1.proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
                            limitSharing: {
                                sharingLimited: enabled,
                                trigger: WAProto_1.proto.LimitSharing.TriggerType.CHAT_SETTING,
                                limitSharingSettingTimestamp: Date.now(),
                                initiatedByMe: true
                            }
                        }
                    }
                }
            }, {})
            await cacheAdvancedChatPrivacy(id, enabled)
            ev.emit('advanced-chat-privacy.update', { id, enabled, action: enabled ? 'on' : 'off', trigger: 'CHAT_SETTING' })
            return { id, enabled, messageId }
        }
        throw new boom_1.Boom('setAdvancedChatPrivacy requires a group, user or LID JID', { statusCode: 400 })
    }

    const getAdvancedChatPrivacy = async (jid) => {
        const id = WABinary_1.jidNormalizedUser(jid)
        if (WABinary_1.isJidGroup(id)) {
            const metadata = await groupMetadata(id)
            const enabled = !!metadata.limitSharing
            advancedChatPrivacyCache.set(id, enabled)
            return { id, enabled }
        }
        return { id, enabled: advancedChatPrivacyCache.has(id) ? advancedChatPrivacyCache.get(id) : null }
    }

    const updateMemberLabel = (jid, memberLabel, showAdminBadge) => {
        // #3363 options-object form: updateMemberLabel(jid, label, { showAdminBadge: true })
        if (showAdminBadge && typeof showAdminBadge === 'object') showAdminBadge = showAdminBadge.showAdminBadge
        if (!WABinary_1.isJidGroup(jid)) {
            throw new Error('Jid must a group!')
        }

        const memberLabelProto = {
            label: memberLabel?.slice(0, 30),
            // labelTimestamp بالملي ثانية (Date.now()) — بالثواني واتساب كيفسّرو 1970
            // وكيعتبر اللابل قديم فكيرجّعو للحالة القديمة (كيبان ويختفي فالبلاصة)
            labelTimestamp: Date.now()
        }
        // showAdminBadge (MemberLabel field 3، من WAProto): إلا تعطى، كيتبعث مع اللابل
        // باش يبان/يتخبى شارة الأدمن حدا العضو. إلا ما تعطاش، كيبقى السلوك القديم.
        if (showAdminBadge != null) {
            memberLabelProto.showAdminBadge = !!showAdminBadge
        }

        const protocolMessage = {
            protocolMessage: {
                type: WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: memberLabelProto
            }
        }

        return relayMessage(jid, protocolMessage, {
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        tag_reason: 'user_update',
                        appdata: 'member_tag'
                    }
                }
            ]
        })
    }

    // addAdminTag(jid, false)       -> hide the admin tag addAdminTag(jid, true)        -> show it (optional label as 3rd
    // arg) addAdminTag(jid, 'ANY TEXT')  -> show it with that text as the label
    const addAdminTag = (groupJid, show, label = '') => {
        if (!WABinary_1.isJidGroup(groupJid)) {
            throw new Error('Jid must a group!')
        }
        if (typeof show === 'string') {
            label = show
            show = true
        }
        else if (show === false) {
            label = ''
        }
        const protocolMessage = {
            protocolMessage: {
                type: WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: {
                    label: label?.slice(0, 30) || '',
                    // labelTimestamp بالملي ثانية (Date.now()) — شوف التعليق فـ updateMemberLabel
                    labelTimestamp: Date.now(),
                    showAdminBadge: !!show
                }
            }
        }
        return relayMessage(groupJid, protocolMessage, {
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        tag_reason: 'user_update',
                        appdata: 'member_tag'
                    }
                }
            ]
        })
    }

    // #3491: setting up sessions pauses in between (handshake turns), and the app can close or clear its key store when the
    // connection ends.
    let endedConnections = 0
    const watchConnection = () => {
        const ended = endedConnections
        return () => {
            if (endedConnections === ended && (!ws || ws.isOpen)) return
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }
    }
    const isConnectionClosed = (err) => err instanceof boom_1.Boom &&
        err.output?.statusCode === Types_1.DisconnectReason.connectionClosed

    const assertSessions = async (jids, force) => {
        const checkConnection = watchConnection()
        if (!Array.isArray(jids)) {
            throw new boom_1.Boom('assertSessions requires an array of JIDs', { statusCode: 400 })
        }
        jids = (await deduplicateLidPnJids(jids)).filter(jid => typeof jid === 'string' && jid.includes('@'))
        if (!jids.length) return false
        const jidsRequiringFetch = []
        const addrs = jids.map(jid => signalRepository.jidToSignalProtocolAddress(jid))
        const sessions = await authState.keys.get('session', addrs)
        const hasSession = (jid) => !!sessions[signalRepository.jidToSignalProtocolAddress(jid)]
        if (force) {
            for (const jid of jids) {
                if (!hasSession(jid)) jidsRequiringFetch.push(jid)
            }
        } else {
            // Group by full normalized JID (domain included): grouping by digits conflates same-digit LID/PN users, and rebuilding a
            // PN JID from a normalized JID produced "user@s.whatsapp.net@s.whatsapp.net".
            const userGroups = new Map()
            for (const jid of jids) {
                const normalized = WABinary_1.jidNormalizedUser(jid)
                if (!userGroups.has(normalized)) userGroups.set(normalized, [])
                userGroups.get(normalized).push(jid)
            }
            await Promise.all([...userGroups.entries()].map(async ([normalized, userJids]) => {
                let lidForPN
                const lidSessions = {}
                if (WABinary_1.isPnUser(normalized)) {
                    try {
                        const mapping = await signalRepository.lidMapping.getLIDForPN(normalized)
                        if (mapping && WABinary_1.isLidUser(mapping)) {
                            lidForPN = mapping
                            await signalRepository.migrateSession(userJids, lidForPN)
                            const lidUser = WABinary_1.jidDecode(lidForPN)?.user
                            const lidJids = userJids.map(jid => {
                                const device = WABinary_1.jidDecode(jid)?.device
                                return device !== undefined ? WABinary_1.jidEncode(lidUser, 'lid', device) : WABinary_1.jidNormalizedUser(lidForPN)
                            })
                            Object.assign(lidSessions, await authState.keys.get('session', lidJids.map(jid => signalRepository.jidToSignalProtocolAddress(jid))))
                        }
                    } catch (error) {
                        logger.debug({ err: error?.message }, 'Failed to check LID mapping for user')
                    }
                }
                for (const jid of userJids) {
                    // A session migrated to LID in this pass now exists under the
                    // LID address; the pre-migration snapshot must not refetch it.
                    if (lidForPN && WABinary_1.isPnUser(jid)) {
                        const device = WABinary_1.jidDecode(jid)?.device
                        const lidUser = WABinary_1.jidDecode(lidForPN)?.user
                        const lidJid = device !== undefined ? WABinary_1.jidEncode(lidUser, 'lid', device) : WABinary_1.jidNormalizedUser(lidForPN)
                        if (lidSessions[signalRepository.jidToSignalProtocolAddress(lidJid)]) continue
                        jidsRequiringFetch.push(lidJid)
                    } else if (!hasSession(jid)) {
                        jidsRequiringFetch.push(jid)
                    }
                }
            }))
        }
        const uniqueFetch = [...new Set(jidsRequiringFetch)]
        if (uniqueFetch.length) {
            logger.debug({ count: uniqueFetch.length }, 'fetching sessions')
            let result
            try {
                // #3693: number the request, so its answer can't replace a
                // session that a newer registration started meanwhile
                result = await askForKeys(authState.creds, () => query({
                    tag: 'iq',
                    attrs: { xmlns: 'encrypt', type: 'get', to: WABinary_1.S_WHATSAPP_NET },
                    content: [{
                        tag: 'key',
                        attrs: {},
                        content: uniqueFetch.map(jid => ({ tag: 'user', attrs: { jid } }))
                    }]
                }))
                await Utils_1.parseAndInjectE2ESessions(result, signalRepository, checkConnection)
            } catch (err) {
                // #3491: the connection ended mid-lookup; don't save device
                // lists or go on as if the send could still go out
                if (isConnectionClosed(err)) throw err
                // #3391: refused keys (406 / per-user error) mean cached device
                // rosters are stale; drop them so next send refetches via USync
                const refused = new Set()
                if (result) {
                    for (const user of WABinary_1.getBinaryNodeChildren(WABinary_1.getBinaryNodeChild(result, 'list'), 'user')) {
                        if (user.attrs.jid && WABinary_1.getBinaryNodeChild(user, 'error')?.attrs.code === '406') refused.add(user.attrs.jid)
                    }
                }
                if (!force && (refused.size || err?.data === 406 || err?.output?.statusCode === 406)) {
                    const keys = new Set()
                    for (const jid of uniqueFetch) {
                        if (refused.size && !refused.has(jid)) continue
                        const device = WABinary_1.jidDecode(jid)
                        if (!device?.device) continue
                        keys.add(WABinary_1.jidNormalizedUser(jid))
                        keys.add(device_cache_1.deviceCacheKey(device))
                        try {
                            const alt = WABinary_1.isLidUser(jid)
                                ? await signalRepository.lidMapping?.getPNForLID?.(WABinary_1.jidNormalizedUser(jid))
                                : await signalRepository.lidMapping?.getLIDForPN?.(WABinary_1.jidNormalizedUser(jid))
                            if (alt) keys.add(WABinary_1.jidNormalizedUser(alt))
                        } catch (_) {}
                    }
                    for (const key of keys) {
                        try { await userDevicesCache.del(key) } catch (_) {}
                    }
                    if (keys.size) logger.debug({ count: keys.size }, 'invalidated refused device lists')
                }
                throw err
            }
            return true
        }
        return false
    }

    // Session fetch failures (e.g. a refused pre-key for a removed companion) must not fail a send that can still reach
    // other devices: log and return the error so the caller can rethrow it only if nothing could be encrypted.
    const assertSessionsForSend = async (jids, force) => {
        try {
            await assertSessions(jids, force)
            return undefined
        }
        catch (error) {
            if (isConnectionClosed(error) || (ws && !ws.isOpen)) throw error
            logger.warn({ err: error, count: jids?.length }, 'failed to assert sessions for some devices, sending to the rest')
            return error
        }
    }

    const sendPeerDataOperationMessage = async (pdoMessage, messageId) => {
        // TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated')
        }

        const protocolMessage = {
            protocolMessage: {
                peerDataOperationRequestMessage: pdoMessage,
                type: WAProto_1.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
            }
        }

        const meJid = WABinary_1.jidNormalizedUser(authState.creds.me.id)

        const requestType = pdoMessage.peerDataOperationRequestType
        const PDOType = WAProto_1.proto.Message.PeerDataOperationRequestType
        // WA Web: only on-demand / NSE-backed PDO types use high_force; sticker bootstrap and the rest use high, and
        // privacy_sensitive only goes on on-demand history / recent-conversation requests.
        const pushPriority = [
            PDOType.GENERATE_LINK_PREVIEW,
            PDOType.PLACEHOLDER_MESSAGE_RESEND,
            PDOType.HISTORY_SYNC_ON_DEMAND,
            PDOType.COMPANION_CANONICAL_USER_NONCE_FETCH,
            PDOType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
        ].includes(requestType) ? 'high_force' : 'high'
        const isPrivacySensitive = requestType === PDOType.HISTORY_SYNC_ON_DEMAND
            || requestType === PDOType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
        const msgId = await relayMessage(meJid, protocolMessage, {
            // #3691: caller may fix the request ID before sending, so the
            // phone's answer (stanzaId) can be matched even if it races us
            ...(typeof messageId === 'string' && messageId ? { messageId } : {}),
            additionalAttributes: {
                category: 'peer',
                // eslint-disable-next-line camelcase
                push_priority: pushPriority,
                ...(isPrivacySensitive ? { privacy_sensitive: '1' } : {}),
            },
             additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        appdata: 'default'
                    }
                }
            ]
        })

        return msgId
    }

    // areJidsSameUser compares only the user part, and a PN can share its digits with our LID
    // #3567: hosted devices belong to the account of their own namespace
    const isOwnDevice = (deviceJid) => {
        const meLid = authState.creds.me?.lid
        return WABinary_1.areJidsSameAccount(deviceJid, authState.creds.me.id)
            || (!!meLid && WABinary_1.areJidsSameAccount(deviceJid, meLid))
    }
    // #3567: account key with namespace, so a PN and a LID with the same digits stay apart
    const groupDirectAccount = (jid) => {
        const decoded = WABinary_1.jidDecode(jid)
        return decoded ? `${decoded.user}@${WABinary_1.jidAddressKind(jid)}` : ''
    }
    const HIDDEN_SECRET_ENC_TYPES = new Set([
        WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT,
        WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT,
        WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION,
        WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT
    ])
    const HIDDEN_PROTOCOL_TYPES = new Set([
        WAProto_1.proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE,
        WAProto_1.proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE,
        WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
        WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE,
        WAProto_1.proto.Message.ProtocolMessage.Type.AI_METADATA_OPERATION,
        WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_ROOT_KEY_REQUEST,
        WAProto_1.proto.Message.ProtocolMessage.Type.MEMBERSHIP_FORM_KEY_FINGERPRINT_VERIFICATION,
        WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_ROOT_KEY_SHARE
    ])
    // Whether a recipient that cannot decrypt this message should hide it instead of showing a "waiting for this message"
    // placeholder. Follows WA Web's decryptFailAttributeFromProtobuf (WAWebE2EProtoUtils) for the types this proto knows.
    const shouldHideDecryptFail = (message) => {
        const content = Utils_1.normalizeMessageContent(message)
        if (!content) {
            return false
        }
        const protocol = content.protocolMessage
        return !!(content.reactionMessage ||
            content.encReactionMessage ||
            content.pollUpdateMessage?.vote ||
            content.keepInChatMessage ||
            content.editedMessage ||
            content.pinInChatMessage ||
            content.botInvokeMessage?.message?.protocolMessage?.type ===
                WAProto_1.proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE ||
            content.encEventResponseMessage ||
            (typeof content.secretEncryptedMessage?.secretEncType === 'number' &&
                HIDDEN_SECRET_ENC_TYPES.has(content.secretEncryptedMessage.secretEncType)) ||
            content.messageHistoryNotice ||
            content.statusNotificationMessage ||
            (protocol &&
                (protocol.editedMessage || (typeof protocol.type === 'number' && HIDDEN_PROTOCOL_TYPES.has(protocol.type)))))
    }
    const createParticipantNodes = async (jids, message, extraAttrs, dsmMessage, optional = false, patchInteractive = false, messageId) => {
        let patched = await patchMessageBeforeSending(message, jids)
        // A caller returning per-recipient patches owns the final form (#3241).
        const customPerRecipientPatch = Array.isArray(patched)

        if (!Array.isArray(patched)) {
            patched = jids ? jids.map(jid => ({ recipientJid: jid, ...patched })) : [patched]
        }

        let shouldIncludeDeviceIdentity = false
        const failures = [] // F6: per-device encrypt failures, not silent

        const meId = authState.creds.me.id
        const meLid = authState.creds.me?.lid
        const meLidUser = meLid ? WABinary_1.jidDecode(meLid)?.user : null
        const devicesByUser = new Map()

        for (const patchedMessageWithJid of patched) {
            const { recipientJid: wireJid, ...patchedMessage } = patchedMessageWithJid
            if (!wireJid)
                continue

            // Extract user from JID for grouping
            const decoded = WABinary_1.jidDecode(wireJid)
            const user = decoded?.user

            if (!user)
                continue

            // F17: group/mutex key is canonical (LID form when a mapping is known, peek only -- no USync to pick a lock).
            let groupKey = WABinary_1.jidNormalizedUser(wireJid)
            if (WABinary_1.isPnUser(groupKey) || WABinary_1.isHostedPnUser(groupKey)) {
                const lidForPN = await signalRepository.lidMapping
                    .getLIDForPN(groupKey, { usync: false })
                    .catch(() => null)
                if (lidForPN) {
                    groupKey = WABinary_1.jidNormalizedUser(lidForPN)
                }
            }
            if (!devicesByUser.has(groupKey)) {
                devicesByUser.set(groupKey, []);
            }

            devicesByUser.get(groupKey).push({ recipientJid: wireJid, patchedMessage })
        }

        // Process each user's devices sequentially, but different users in parallel
        const userEncryptionPromises = Array.from(devicesByUser.entries()).map(([user, userDevices]) => encryptionMutex.mutex(user, async () => {
            logger.debug({ deviceCount: userDevices.length }, 'Acquiring encryption lock for user devices');
            const userNodes = []

            // Helper to get encryption JID with LID migration
            const getEncryptionJid = async (wireJid) => {
                if (!WABinary_1.isJidUser(wireJid))
                    return wireJid

                try {
                    const lidForPN = await signalRepository.lidMapping.getLIDForPN(wireJid)

                    if (!lidForPN?.includes('@lid'))
                        return wireJid

                    // Preserve device ID from original wire JID
                    const wireDecoded = WABinary_1.jidDecode(wireJid)
                    const deviceId = wireDecoded?.device || 0
                    const lidDecoded = WABinary_1.jidDecode(lidForPN)
                    const lidWithDevice = WABinary_1.jidEncode(lidDecoded?.user, 'lid', deviceId)

                    // Migrate session to LID for unified encryption layer
                    try {
                        const migrationResult = await signalRepository.migrateSession([wireJid], lidWithDevice)
                        const recipientUser = WABinary_1.jidNormalizedUser(wireJid)
                        const ownPnUser = WABinary_1.jidNormalizedUser(meId)
                        const isOwnDevice = recipientUser === ownPnUser
                        logger.info({ isOwnDevice }, 'Migrated to LID encryption')

                        // Delete PN session after successful migration
                        try {
                            if (migrationResult.migrated) {
                                await signalRepository.deleteSession([wireJid])
                                logger.debug('Deleted PN session')
                            }
                        }
                        catch (deleteError) {
                            logger.warn({ err: deleteError?.message }, 'Failed to delete PN session')
                        }
                        return lidWithDevice
                    }
                    catch (migrationError) {
                        logger.warn({ err: migrationError?.message }, 'Failed to migrate session')
                        return wireJid
                    }
                }
                catch (error) {
                    logger.debug({ err: error?.message }, 'Failed to check LID mapping')
                    return wireJid
                }
            }

            // Encrypt to this user's devices sequentially to prevent session corruption
            for (const { recipientJid: wireJid, patchedMessage } of userDevices) {
              try {
                // DSM logic: Use DSM for own other devices (following whatsmeow implementation)
                let messageToEncrypt = patchedMessage

                if (dsmMessage) {
                    // Check if this is our device (same user, different device)
                    const isOwnUser = isOwnDevice(wireJid)

                    // Exclude exact sender device (whatsmeow: if jid == ownJID || jid == ownLID { continue })
                    const isExactSenderDevice = wireJid === meId || (authState.creds.me?.lid && wireJid === authState.creds.me.lid)

                    if (isOwnUser && !isExactSenderDevice) {
                        messageToEncrypt = dsmMessage
                        logger.debug('Using DSM for own device')
                    }
                }

                if (patchInteractive && !customPerRecipientPatch) {
                    messageToEncrypt = Utils_1.patchInteractiveMessageForDevice(messageToEncrypt, wireJid, messageId)
                }

                const bytes = Utils_1.encodeWAMessage(messageToEncrypt)

                // Get encryption JID with LID migration
                const encryptionJid = await getEncryptionJid(wireJid)

                // ENCRYPT: Use the determined encryption identity (prefers migrated LID)
                let encrypted
                try {
                    encrypted = await signalRepository.encryptMessage({ jid: encryptionJid, data: bytes })
                } catch (err) {
                    // #3458: session was there at assert time, gone now: set it up again once
                    if (!/no session/i.test(err?.message || '') && err?.code !== 'NO_SESSION') throw err
                    logger.warn({ jid: encryptionJid }, 'session gone at encrypt time, setting it up again')
                    await assertSessions([encryptionJid], true)
                    encrypted = await signalRepository.encryptMessage({ jid: encryptionJid, data: bytes })
                }
                const { type, ciphertext } = encrypted

                if (type === 'pkmsg') {
                    shouldIncludeDeviceIdentity = true
                }

                const node = {
                    tag: 'to',
                    attrs: { jid: wireJid }, // Always use original wire identity in envelope
                    content: [
                        {
                            tag: 'enc',
                            attrs: {
                                v: '2',
                                type,
                                ...(extraAttrs || {})
                            },
                            content: ciphertext
                        }
                    ]
                }
                userNodes.push(node)
              }
              catch (error) {
                // one sessionless/refused device drops out, the rest still
                // get it -- but the failure is reported, not swallowed
                failures.push({ jid: wireJid, error })
                logger.warn({ err: error?.message, jid: wireJid }, 'failed to encrypt for device, skipping it')
              }
            }
            logger.debug({ nodesCreated: userNodes.length }, 'Releasing encryption lock for user devices');
            return userNodes
        }))

        // Wait for all users to complete (users are processed in parallel)
        const userNodesArrays = await Promise.all(userEncryptionPromises)
        const nodes = userNodesArrays.flat()
        // Own-device copies are optional when real recipients exist (#3101):
        // failing to encrypt for our own companions must not block the contact.
        if (!nodes.length && !optional) {
            throw new boom_1.Boom('All encryptions failed', {
                statusCode: 500,
                data: { failures: failures.map(({ jid, error }) => ({ jid, message: error?.message })) }
            })
        }
        return { nodes, shouldIncludeDeviceIdentity, failures, partial: failures.length > 0 }
    }

    // Tell each target that a status mentions them: groups get `groupStatusMentionMessage` with `<meta
    // is_group_status_mention="true">`, users `statusMentionMessage` with `<meta is_status_mention="true">` (WASmaxMessageDeliverRegularRPC,…
    const sendStatusMentionNotices = async (statusKey, targets) => {
        const userJid = authState.creds.me.id
        const results = await Promise.allSettled(targets.map(async (target) => {
            const notice = Utils_1.generateWAMessageFromContent(target, Utils_1.generateStatusMentionMessage(statusKey, target), {
                userJid
            })
            await relayMessage(target, notice.message, {
                messageId: notice.key.id,
                additionalNodes: [{ tag: 'meta', attrs: Utils_1.getStatusMentionMetaAttrs(target) }]
            })
        }))
        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                logger.warn({ err: result.reason?.message }, 'failed to send status mention')
            }
        })
    }

    const relayMessageInnerImpl = async (jid, message, options = {}, internal = {}) => {
        assertJidArg(jid)
        assertObjectArg(message, 'message')
        assertObjectArg(options, 'relayMessage options')
        let { messageId: msgId, participant, additionalAttributes, useUserDevicesCache, useCachedGroupMetadata, statusJidList, additionalNodes, AI = false, addBizAttributes, originalMediaType, sealedContent, newsletterSubscriberOnly, newsletterMutation, newsletterMessage, newsletterReactionServerId, newsletterReactionTargetId, groupStatus, groupDirectReceivers, awaitServerAck, customlist, missedDevices } = options
        additionalAttributes = sanitizeAdditionalAttributes(additionalAttributes)
        if (participant !== undefined && (!participant || typeof participant !== 'object' || typeof participant.jid !== 'string' || !participant.jid)) {
            throw new boom_1.Boom('participant must be an object with a jid string', { statusCode: 400 })
        }
        if (statusJidList !== undefined && !Array.isArray(statusJidList)) {
            throw new boom_1.Boom('statusJidList must be an array', { statusCode: 400 })
        }
        if (additionalNodes !== undefined && !Array.isArray(additionalNodes)) {
            throw new boom_1.Boom('additionalNodes must be an array', { statusCode: 400 })
        }
        // Sends whose server ack must be awaited run AFTER the key transaction commits: waiting up to the query timeout inside
        // it blocks every other send for this account (8).
        const deferredSends = []
        const queueAckedSend = (stanza, mutation, track, onDone, ackCallbacks) => {
            deferredSends.push(async () => {
                const serverId = await sendWithAckTracking(stanza, mutation, track, ackCallbacks)
                if (onDone) onDone(serverId)
                return serverId
            })
        }
        let pendingSenderKeyMemory
        let pendingRecentMessage // F6: registered after the send is accepted
        const meId = authState.creds.me.id
        const meLid = authState.creds.me?.lid

        // #3001: track this send's server ack so a later associated child can wait for it.
        // Retry resends (participant) and edits never register — their acks reuse another message's ID.
        const trackParentAck = (!participant && !missedDevices && !additionalAttributes?.edit) || !!awaitServerAck

        let didPushAdditional = false
        let shouldIncludeDeviceIdentity = false
        // self-message with no companion devices: nothing to send, not a failure
        let skipStanzaSend = false
        // #3481/#3483: filled in while the stanza is built, read by the ack tracking
        let distributionHash
        let usedKnownGroup = false
        let onOtherDevices

        const { user, server } = WABinary_1.jidDecode(jid)

        const statusJid = 'status@broadcast'
        const isGroup = server === 'g.us'
        const isPrivate = server === 's.whatsapp.net'
        const isNewsletter = server == 'newsletter'
        if (isNewsletter && Utils_1.normalizeMessageContent(message)?.stickerPackMessage) {
            throw new boom_1.Boom('sticker packs cannot be sent to newsletters', { statusCode: 400 })
        }
        const isStatus = jid === statusJid
        const isLid = server === 'lid'

        // Keep user's original JID choice for envelope addressing
        const finalJid = jid

        // ADDRESSING CONSISTENCY: Match own identity to conversation context
        let ownId = meId

        if (isLid && meLid) {
            ownId = meLid
            logger.debug('Using LID identity for @lid conversation')
        }
        else {
            logger.debug('Using PN identity for @s.whatsapp.net conversation')
        }

        msgId = msgId || Utils_1.generateMessageID(authState.creds.me.id, config.sendAs)
        useUserDevicesCache = useUserDevicesCache !== false
        useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus

        const participants = []
        const destinationJid = !isStatus ? finalJid : statusJid
        const binaryNodeContent = []
        const devices = []

        // stored before the send so a fast addon reply (vote, bot answer) already finds it
        if (!participant && !missedDevices) {
            messageSecretStore.remember(
                { remoteJid: destinationJid, fromMe: true, id: msgId },
                message,
                Utils_1.unixTimestampSeconds()
            )
        }

        const isBotDestination = WABinary_1.isJidBot(destinationJid)
        if (isBotDestination && !participant) {
            // Meta AI / bot DM (whatsmeow send.go): messageSecret + botMetadata
            // persona, Signal-encrypted to the bot's virtual device 0.
            message.messageContextInfo = message.messageContextInfo || {}
            if (!message.messageContextInfo.messageSecret) message.messageContextInfo.messageSecret = crypto_1.randomBytes(32)
            if (!message.messageContextInfo.botMetadata) message.messageContextInfo.botMetadata = { personaId: '867051314767696$760019659443059' }
            if (!additionalNodes?.some(n => n.tag === 'bot')) {
                additionalNodes = [...(additionalNodes || []), { tag: 'bot', attrs: { persona_type: 'default', agent_engagement_type: 'direct_chat', mode_selected: '0' } }]
            }
            messageSecretStore.remember({ remoteJid: destinationJid, fromMe: true, id: msgId }, message, Utils_1.unixTimestampSeconds())
        }
        const normalizedMsg = Utils_1.normalizeMessageContent(message)
        const statusReactionKey = isStatus
            ? (normalizedMsg?.reactionMessage?.key ?? normalizedMsg?.encReactionMessage?.targetMessageKey ?? undefined)
            : undefined
        const isStatusReaction = isStatus && !!(normalizedMsg?.reactionMessage || normalizedMsg?.encReactionMessage)

        // A status audience must always include the sender: take my JID from creds.me, cleaned of its device suffix, and add it
        // when the caller left it out of statusJidList (or gave no list).
        if (isStatus && !isStatusReaction && !participant) {
            const myJid = WABinary_1.jidNormalizedUser(authState.creds.me.id)
            const cleaned = [...new Set((statusJidList || []).map(jid =>
                typeof jid === 'string' ? WABinary_1.jidNormalizedUser(jid) : jid
            ))]
            statusJidList = cleaned.includes(myJid) ? cleaned : [myJid, ...cleaned]
        }

        // the target of a revoke, cleaned up once the revoke has been sent
        const protocolMsg = normalizedMsg?.protocolMessage
        const revokedKey =
            !participant && protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.REVOKE && protocolMsg.key?.id
                ? protocolMsg.key
                : undefined
        if (revokedKey?.id) {
            // a revoked message must not be sent again to devices it missed (#3483)
            internal.revokedId = revokedKey.id
            rememberBounded(revokedMessages, revokedKey.id, true)
        }

        if (!additionalAttributes?.edit && normalizedMsg?.reactionMessage?.text === '') {
            additionalAttributes = { ...additionalAttributes, edit: '7' }
        }

        const meMsg = {
            deviceSentMessage: {
                destinationJid,
                message
            },
            messageContextInfo: message.messageContextInfo || {}
        }

        const extraAttrs = {}

        const regexGroupOld = /^(\d{1,15})-(\d+)@g\.us$/

        const messages = Utils_1.normalizeMessageContent(message)

        // a scheduled message hides its content: shape the stanza like the sealed (original) message (WA Web does)
        const shapeMessage = sealedContent ? (Utils_1.normalizeMessageContent(sealedContent) || sealedContent) : messages

        const pollMessage = shapeMessage.pollCreationMessage ||
            shapeMessage.pollCreationMessageV2 ||
            shapeMessage.pollCreationMessageV3 ||
            shapeMessage.pollCreationMessageV4 ||
            shapeMessage.pollCreationMessageV5 ||
            shapeMessage.pollCreationMessageV6


        if (participant) {
            let partJid = participant.jid
            if (partJid && (partJid.startsWith('@') || (!partJid.includes('@') && !/^\d+$/.test(partJid)))) {
                const resolution = await (sock?.resolveUsername || resolveUsername)(partJid)
                if (resolution && (resolution.lid || resolution.pn || resolution.jid)) {
                    partJid = resolution.lid || resolution.pn || resolution.jid
                    participant = { ...participant, jid: partJid }
                } else {
                    throw new Types_1.UsernameNotFoundError(partJid)
                }
            }

            // when the retry request is not for a group only send to the specific device that asked for a retry otherwise the
            // message is sent out to every device that should be a recipient
            if (!isGroup && !isStatus) {
                additionalAttributes = { ...additionalAttributes, 'device_fanout': 'false' }
            }

            const { user, device } = WABinary_1.jidDecode(participant.jid)

            devices.push({
                user,
                device,
                wireJid: participant.jid // Use the participant JID as wire JID
            })
        }

        await authState.keys.transaction(async () => {
            const isChatTheme = message.protocolMessage?.type === WAProto_1.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING
            const mediaType = originalMediaType || (isChatTheme ? 'chat_theme' : getMediaType(shapeMessage))

            if (mediaType) {
                extraAttrs['mediatype'] = mediaType
            }
            if (participant?.count) {
                extraAttrs['count'] = String(participant.count)
            }

            if (shouldHideDecryptFail(sealedContent || message)) {
                extraAttrs['decrypt-fail'] = 'hide'
            }

            // WA Web tags native flow responses so the receiver can match them to the flow (WAWebBackendJobsCommon)
            const nativeFlowResponseName = shapeMessage.interactiveResponseMessage?.nativeFlowResponseMessage?.name
            if (nativeFlowResponseName) {
                extraAttrs['native_flow_name'] = nativeFlowResponseName
            }

            if (isGroup && groupDirectReceivers && !participant) {
                // group direct send (WAWebGroupHistorySendGroupMsgJobUtils): pairwise to the receivers + me, not sender-key. Only used
                // by sendGroupHistoryToMembers. The receivers are checked against the live roster, not a cache that can lag.
                const groupData = await groupMetadata(jid)
                const groupAddressingMode = groupData?.addressingMode || 'lid'
                const meForGroup = WABinary_1.jidNormalizedUser(groupAddressingMode === 'lid' && meLid ? meLid : meId)
                additionalAttributes = {
                    ...additionalAttributes,
                    addressing_mode: groupAddressingMode
                }
                const groupParticipants = groupData?.participants || []
                // the bundle and its notice already name every receiver, so one that left in the meantime fails the send
                const departed = groupDirectReceivers.filter(receiver => !resolveGroupDirectRecipients([receiver], groupParticipants).length)
                if (departed.length) {
                    throw new boom_1.Boom('some receivers are no longer participants of the group', {
                        statusCode: 409,
                        data: { receivers: departed }
                    })
                }
                const recipients = resolveGroupDirectRecipients(groupDirectReceivers, groupParticipants)
                if (!recipients.length) {
                    throw new boom_1.Boom('no receivers given for a group direct send', { statusCode: 400 })
                }
                const groupDevices = await getUSyncDevices([...new Set([...recipients, meForGroup])], !!useUserDevicesCache, false)
                const { user: mePnUser } = WABinary_1.jidDecode(meId)
                const meLidUser = meLid ? WABinary_1.jidDecode(meLid).user : undefined
                const meRecipients = []
                const otherRecipients = []
                for (const device of groupDevices) {
                    // fork getUSyncDevices shape: { user, device, wireJid } (no .jid)
                    const deviceJid = device.wireJid || device.jid
                    if (!deviceJid || deviceJid === meId || (meLid && deviceJid === meLid) || WABinary_1.isJidBot(deviceJid)) {
                        continue
                    }
                    if (isOwnDevice(deviceJid)) {
                        meRecipients.push(deviceJid)
                    }
                    else {
                        otherRecipients.push(deviceJid)
                    }
                }
                const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients])
                const emptyResult = { nodes: [], shouldIncludeDeviceIdentity: false }
                const [meResult, otherResult] = await Promise.all([
                    meRecipients.length
                        ? createParticipantNodes(meRecipients, message, extraAttrs, undefined, !!otherRecipients.length)
                        : emptyResult,
                    otherRecipients.length
                        ? createParticipantNodes(otherRecipients, message, extraAttrs)
                        : emptyResult
                ]).catch(err => { throw sessionError ?? err })
                // every receiver needs at least one device node, or the bundle would name a receiver it never reached
                const deliveredUsers = new Set(otherResult.nodes.map(node => groupDirectAccount(node.attrs.jid)))
                const undelivered = recipients.filter(recipient =>
                    !isOwnDevice(recipient) && !deliveredUsers.has(groupDirectAccount(recipient)))
                if (undelivered.length) {
                    throw new boom_1.Boom('could not encrypt the message for every receiver', {
                        statusCode: 500,
                        data: { receivers: undelivered }
                    })
                }
                participants.push(...meResult.nodes, ...otherResult.nodes)
                shouldIncludeDeviceIdentity =
                    shouldIncludeDeviceIdentity ||
                        meResult.shouldIncludeDeviceIdentity ||
                        otherResult.shouldIncludeDeviceIdentity
                // WAWebSendMsgCreateFanoutStanza adds an empty skmsg <enc> to group direct sends
                binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', ...extraAttrs } })
            }
            else if (isStatusReaction && !participant) {
                // #3150 WAWebSendStatusReactionAction: status reactions/likes fan out pairwise (GROUP_DIRECT) to the status poster and
                // our own other devices with an empty skmsg <enc>, never via sender-key broadcast.
                const meForStatus = WABinary_1.jidNormalizedUser(meLid || meId)
                const rawTargets = []
                if (statusReactionKey?.participant) {
                    rawTargets.push(statusReactionKey.participant)
                } else if (statusReactionKey?.fromMe) {
                    rawTargets.push(meForStatus)
                } else if (statusJidList?.length) {
                    rawTargets.push(...statusJidList)
                }
                if (!rawTargets.length) {
                    throw new boom_1.Boom('Status reaction requires the status participant in key.participant or statusJidList', {
                        statusCode: 400
                    })
                }
                // WAWebLidStatusMigrationUtils.matWidConvert: resolve PN targets to LID when mapped, else keep PN
                const resolvedTargets = await Promise.all(
                    rawTargets.map(async target => {
                        const normalized = WABinary_1.jidNormalizedUser(target)
                        if (isOwnDevice(normalized)) {
                            return meForStatus
                        }
                        if (WABinary_1.isPnUser(normalized)) {
                            const lid = await signalRepository.lidMapping.getLIDForPN(normalized).catch(() => null)
                            if (lid) {
                                return WABinary_1.jidNormalizedUser(lid)
                            }
                        }
                        return normalized
                    })
                )
                const targetUsers = [...new Set([...resolvedTargets, meForStatus])]
                const statusDevices = await getUSyncDevices(targetUsers, !!useUserDevicesCache, false)
                const meRecipients = []
                const otherRecipients = []
                const seenDevices = new Set()
                for (const device of statusDevices) {
                    // fork getUSyncDevices shape: { user, device, wireJid } (no .jid)
                    const deviceJid = device.wireJid || device.jid
                    if (
                        !deviceJid ||
                        seenDevices.has(deviceJid) ||
                        deviceJid === meId ||
                        (meLid && deviceJid === meLid) ||
                        WABinary_1.isJidBot(deviceJid) ||
                        WABinary_1.isHostedLidUser(deviceJid) ||
                        WABinary_1.isHostedPnUser(deviceJid) ||
                        device.server === 'hosted.lid' ||
                        device.server === 'hosted' ||
                        device.device === 99
                    ) {
                        continue
                    }
                    seenDevices.add(deviceJid)
                    if (isOwnDevice(deviceJid)) {
                        meRecipients.push(deviceJid)
                    } else {
                        otherRecipients.push(deviceJid)
                    }
                }
                const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients])
                // fork createParticipantNodes throws on an empty list; own-status reactions
                // legitimately have no other recipients (and vice versa)
                const emptyResult = { nodes: [], shouldIncludeDeviceIdentity: false }
                const [meResult, otherResult] = await Promise.all([
                    meRecipients.length
                        ? createParticipantNodes(meRecipients, meMsg, extraAttrs, undefined, !!otherRecipients.length)
                        : emptyResult,
                    otherRecipients.length
                        ? createParticipantNodes(otherRecipients, message, extraAttrs)
                        : emptyResult
                ]).catch(err => { throw sessionError ?? err })
                participants.push(...meResult.nodes, ...otherResult.nodes)
                shouldIncludeDeviceIdentity =
                    shouldIncludeDeviceIdentity ||
                        meResult.shouldIncludeDeviceIdentity ||
                        otherResult.shouldIncludeDeviceIdentity
                // WAWebSendMsgCreateFanoutStanza / WAWebStatusPublishRequestArgs: empty skmsg <enc>, no phash
                binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg' } })
            }
            else if (isStatusReaction && participant) {
                // #3150 retry resend: pairwise to the one device that asked, no SKDM/phash;
                // stanza attrs (to=status@broadcast, participant=device) are set below
                const retryAttrs = {
                    ...extraAttrs,
                    ...(participant.count ? { count: String(participant.count) } : {})
                }
                const sessionError = await assertSessionsForSend([participant.jid])
                const result = await createParticipantNodes(
                    [participant.jid],
                    isOwnDevice(participant.jid) ? meMsg : message,
                    retryAttrs
                ).catch(err => { throw sessionError ?? err })
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity
                for (const node of result.nodes) {
                    binaryNodeContent.push(...(node.content || []))
                }
            }
            else if (isGroup || isStatus) {
                // #3481: after a distribution mismatch the next send asks again, at most once a minute;
                // between attempts the caches still serve, so an outage doesn't stop every send
                let refreshing
                const refresh = isGroup && !participant ? groupRefresh?.get(jid) : undefined
                if (refresh?.stale && Date.now() >= refresh.notBefore) {
                    refresh.notBefore = Date.now() + 60_000
                    refreshing = refresh
                    useCachedGroupMetadata = false
                    useUserDevicesCache = false
                }
                const isEdit =
                    Number(normalizedMsg?.secretEncryptedMessage?.secretEncType) ===
                        WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT ||
                    protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
                const canCompareDevices =
                    isGroup &&
                    !!meLid &&
                    !participant &&
                    trackParentAck &&
                    !isEdit &&
                    !additionalAttributes?.edit &&
                    !additionalAttributes?.phash &&
                    !groupStatus &&
                    !Utils_1.hasGroupStatusWrapper(message)
                const [groupData, senderKeyMap] = await Promise.all([
                    (async () => {
                        let groupData = useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined

                        if (groupData && Array.isArray(groupData?.participants)) {
                            logger.trace({ participants: groupData.participants.length }, 'using cached group metadata')
                        }

                        else if (!isStatus) {
                            if (participant) {
                                groupData = await groupMetadata(jid)
                            } else {
                                // a list from an earlier message is used only when the ack can tell that it is out of date
                                const fresh = !useCachedGroupMetadata || !canCompareDevices
                                const known = await knownGroups.get(jid, fresh)
                                groupData = known.metadata
                                usedKnownGroup = known.shared
                            }
                        }

                        return groupData
                    })(),

                    (async () => {
                        if (!participant && !isStatus) {
                            const result = await authState.keys.get('sender-key-memory', [jid])
                            return result[jid] || {}
                        }

                        return {}

                    })()
                ])

                if (!participant) {
                    const groupAddressingMode = groupData?.addressingMode || (isLid ? Types_1.WAMessageAddressingMode.LID : Types_1.WAMessageAddressingMode.PN)
                    let participantsList = []

                    if (groupData && !isStatus) {
                        participantsList = await normalizeGroupParticipants(groupData.participants, groupAddressingMode)
                    }

                    if (isStatus && statusJidList) {
                        participantsList.push(...statusJidList)
                    }

                    if (!isStatus) {
                        additionalAttributes = {
                            ...additionalAttributes,
                            addressing_mode: groupAddressingMode
                        }
                    }

                    const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false)
                    devices.push(...additionalDevices)
                    if (refreshing) refreshing.stale = false
                    if (
                        (config.detectGroupDistributionMismatch || usedKnownGroup) &&
                        canCompareDevices &&
                        meLid &&
                        !participantsList.some(participantJid => WABinary_1.isJidMetaAI(participantJid) || WABinary_1.isJidBot(participantJid))
                    ) {
                        distributionHash = known_groups_1.groupDistributionHash(devices, meLid)
                        additionalAttributes = { ...additionalAttributes, phash: distributionHash }
                    }
                }

                if (revokedKey && protocolMsg?.key) {
                    const currentKey = protocolMsg.key
                    const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid'
                    const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId
                    const remoteJid = currentKey.remoteJid || destinationJid
                    const participantJid = currentKey.participant
                        ? WABinary_1.jidNormalizedUser(currentKey.participant)
                        : currentKey.fromMe ? WABinary_1.jidNormalizedUser(groupSenderIdentity) : undefined
                    if (remoteJid !== currentKey.remoteJid || participantJid !== currentKey.participant) {
                        protocolMsg.key = {
                            ...currentKey,
                            remoteJid,
                            ...(participantJid ? { participant: participantJid } : {})
                        }
                    }
                }

                const patched = await patchMessageBeforeSending(message, devices.map(d => d.wireJid).filter(Boolean))
                const bytes = Utils_1.encodeWAMessage(patched)

                // This should match the group's addressing mode and conversation context
                const groupAddressingMode = groupData?.addressingMode || (isLid ? 'lid' : 'pn')
                const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId

                const { ciphertext, senderKeyDistributionMessage, senderKeyReplaced } = await signalRepository.encryptGroupMessage({
                    group: destinationJid,
                    data: bytes,
                    meId: groupSenderIdentity
                })
                // #3609: the stored key was missing/damaged and a new one was made; the memory read
                // above names holders of the old key, so every device needs this distribution again
                const effectiveSenderKeyMap = senderKeyReplaced ? {} : senderKeyMap

                const senderKeyJids = []
                const newRecipients = new Set()
                let newKeyHolders = []

                // ensure a connection is established with every device
                for (const device of devices) {
                    // This preserves the LID migration results from getUSyncDevices
                    const deviceJid = device.wireJid
                    // senderKeyMap is the stored object: do not change it (#3462), or a failed or
                    // simultaneous send would mark devices as holding a key they never got
                    const hasKey = !!effectiveSenderKeyMap[deviceJid] || newRecipients.has(deviceJid)
                    if ((!hasKey || !!participant) && !newRecipients.has(deviceJid)) {
                        senderKeyJids.push(deviceJid)
                        newRecipients.add(deviceJid)
                    }
                }

                // if there are some participants with whom the session has not been established
                // if there are, we re-send the senderkey
                if (senderKeyJids.length) {
                    logger.debug({ count: senderKeyJids.length }, 'sending new sender key')
                    const senderKeyMsg = {
                        senderKeyDistributionMessage: {
                            axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
                            groupId: destinationJid
                        }
                    }

                    const anyDeviceHasKey = devices.some(device => effectiveSenderKeyMap[device.wireJid])
                    const sessionError = await assertSessionsForSend(senderKeyJids, false)
                    try {
                        const result = await createParticipantNodes(senderKeyJids, senderKeyMsg, extraAttrs)
                        shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity
                        participants.push(...result.nodes)
                        // only devices that actually got the sender key are marked, once the send is accepted
                        newKeyHolders = result.nodes
                    }
                    catch (err) {
                        // devices that already hold the key can still read the message
                        if (!anyDeviceHasKey) {
                            throw sessionError ?? err
                        }
                        logger.warn({ err }, 'sender key distribution failed for all new devices, continuing for keyed devices')
                    }
                }

                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: { v: '2', type: 'skmsg', ...extraAttrs },
                    content: ciphertext
                })

                pendingSenderKeyMemory = newKeyHolders.length ? { jid, newKeyHolders } : undefined
            }

            else if (isNewsletter) {
                const originalPayload = getNewsletterMediaPayload(Utils_1.normalizeMessageContent(message) ?? message)
                let patched = newsletterMutation === 'revoke'
                    ? {}
                    : (patchMessageBeforeSending ? await patchMessageBeforeSending(message, []) : message)
                const normalizedMessage = Utils_1.normalizeMessageContent(patched) ?? patched
                // Channel posts carry the poll in pollCreationMessageV5. The
                // builder already emits V5 for @newsletter; a raw relayMessage
                // or a patch hook handing back a chat wrapper (V1/V2/V3/V6, or
                // the V4 future-proof wrapper) is rewrapped here so the stanza
                // below always encodes the channel shape.
                if (!newsletterMutation && patched && !patched.pollCreationMessageV5) {
                    const chatPollKey = ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3', 'pollCreationMessageV6']
                        .find(key => patched[key])
                    const v4Inner = patched.pollCreationMessageV4?.message
                    const v4Poll = v4Inner?.pollCreationMessageV3 || v4Inner?.pollCreationMessageV2 || v4Inner?.pollCreationMessage
                    if (chatPollKey || v4Poll) {
                        const pollCreationRaw = chatPollKey ? patched[chatPollKey] : v4Poll
                        patched = { ...patched, pollCreationMessageV5: pollCreationRaw }
                        for (const key of ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3', 'pollCreationMessageV4', 'pollCreationMessageV6']) {
                            delete patched[key]
                        }
                    }
                }
                if (!newsletterMutation && normalizedMessage.reactionMessage) {
                    // #3141 WASmaxMessagePublishNewsletterRPC: channel reactions use
                    // <reaction code="..."/> (edit="7" when revoking), not <plaintext>
                    const reactionKey = normalizedMessage.reactionMessage.key
                    if (
                        typeof reactionKey?.remoteJid === 'string' &&
                        WABinary_1.jidNormalizedUser(reactionKey.remoteJid) !== WABinary_1.jidNormalizedUser(jid)
                    ) {
                        throw new boom_1.Boom('Channel reaction key must match the destination channel', { statusCode: 400 })
                    }
                    // patchMessageBeforeSending may change the target, so the saved server ID only applies to the original one
                    const savedServerId =
                        newsletterReactionServerId && reactionKey?.id === newsletterReactionTargetId
                            ? newsletterReactionServerId
                            : undefined
                    const serverId =
                        reactionKey?.server_id ||
                        reactionKey?.newsletter_server_id ||
                        savedServerId ||
                        (reactionKey?.id ? newsletterServerIds?.get(newsletterAckKey(jid, reactionKey.id)) : undefined)
                    if (!serverId) {
                        throw new boom_1.Boom(
                            'Channel reactions require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
                            { statusCode: 400 }
                        )
                    }
                    const reaction = normalizedMessage.reactionMessage.text
                    const stanza = {
                        tag: 'message',
                        attrs: {
                            to: jid,
                            id: msgId,
                            type: 'reaction',
                            server_id: serverId,
                            ...(reaction ? {} : { edit: '7' }),
                            ...(additionalAttributes || {})
                        },
                        content: [
                            {
                                tag: 'reaction',
                                attrs: reaction ? { code: reaction } : {}
                            }
                        ]
                    }
                    logger.debug({ msgId }, 'sending newsletter reaction')
                    queueAckedSend(stanza, true, false, () => {
                        if (newsletterMessage) {
                            newsletterMessage.status = Types_1.WAMessageStatus.SERVER_ACK
                        }
                    })
                    return
                }
                // #3144: link-preview posts carry mediatype="url" on new posts too, not only edits
                const mediaType = normalizedMessage.extendedTextMessage?.matchedText?.trim()
                    ? 'url'
                    : normalizedMessage.ptvMessage
                        ? 'ptv'
                        : getMediaType(normalizedMessage)
                const isMedia = NEWSLETTER_MEDIA_TYPES.has(mediaType)
                const payload = getNewsletterMediaPayload(normalizedMessage)
                const entry = (payload && newsletter_media_1.newsletterMediaHandles.get(payload)) ||
                    (originalPayload && newsletter_media_1.newsletterMediaHandles.get(originalPayload))
                const handle = entry && payload && newsletter_media_1.isSameNewsletterUpload(entry, payload) ? entry.handle : undefined
                const pollCreation = normalizedMessage.pollCreationMessage ??
                    normalizedMessage.pollCreationMessageV2 ??
                    normalizedMessage.pollCreationMessageV3 ??
                    normalizedMessage.pollCreationMessageV4 ??
                    normalizedMessage.pollCreationMessageV5 ??
                    normalizedMessage.pollCreationMessageV6
                const isPollResult = !!(normalizedMessage.pollResultSnapshotMessage || normalizedMessage.pollResultSnapshotMessageV3)
                const type = isMedia
                    ? 'media'
                    : newsletterMutation
                        ? 'text'
                        : pollCreation || isPollResult
                            ? 'poll'
                            : getTypeMessage(patched)
                // WA Web merges every meta attribute into one <meta> child.
                const meta = {}
                if (!newsletterMutation && pollCreation) {
                    meta.polltype = 'creation'
                    meta.contenttype = pollCreation.pollContentType === WAProto_1.proto.Message.PollContentType.IMAGE ? 'image' : 'text'
                } else if (!newsletterMutation && isPollResult) {
                    meta.polltype = 'result_snapshot'
                }
                // Channel questions/replies are classified on the stanza meta, not only in the protobuf:
                // <meta questiontype="question"|"reply"/> (no underscore, like polltype/contenttype).
                // normalizeMessageContent unwraps questionMessage/questionReplyMessage, so check both shapes.
                const questionContext = normalizedMessage.extendedTextMessage?.contextInfo
                if (!newsletterMutation && (patched.questionMessage || questionContext?.isQuestion)) {
                    meta.questiontype = 'question'
                } else if (!newsletterMutation && (patched.questionReplyMessage || questionContext?.questionReplyQuotedMessage)) {
                    meta.questiontype = 'reply'
                }
                const associationType = patched.messageContextInfo?.messageAssociation?.associationType
                const wireAssociation = typeof associationType === 'number' ? newsletterAssociationTypes[associationType] : undefined
                if (!newsletterMutation && isMedia && wireAssociation) {
                    meta.message_association_type = wireAssociation
                }
                if (newsletterSubscriberOnly === true && (type === 'text' || isMedia || pollCreation || isPollResult)) {
                    meta.is_wamo_sub = 'true'
                }
                if (Object.keys(meta).length) {
                    binaryNodeContent.push({ tag: 'meta', attrs: meta })
                }
                binaryNodeContent.push({
                    tag: 'plaintext',
                    attrs: isMedia ? { mediatype: mediaType } : {},
                    ...(newsletterMutation === 'revoke' ? {} : { content: Utils_1.encodeNewsletterMessage(patched) })
                })
                const stanza = {
                    tag: 'message',
                    attrs: {
                        to: jid,
                        id: msgId,
                        type,
                        ...(!newsletterMutation && isMedia && handle ? { media_id: handle } : {}),
                        ...(newsletterMutation ? { edit: newsletterMutation === 'edit' ? '3' : '8' } : {}),
                        ...(additionalAttributes || {})
                    },
                    content: binaryNodeContent
                }
                logger.debug({ msgId }, 'sending newsletter message')
                if (newsletterMutation) {
                    queueAckedSend(stanza, true, false, (serverId) => {
                        if (serverId && newsletterMessage) {
                            newsletterMessage.key.server_id = serverId
                            newsletterMessage.status = Types_1.WAMessageStatus.SERVER_ACK
                        }
                    })
                } else {
                    const serverId = await sendWithAckTracking(stanza, false, false)
                    if (serverId && newsletterMessage) {
                        newsletterMessage.key.server_id = serverId
                        newsletterMessage.status = Types_1.WAMessageStatus.SERVER_ACK
                    }
                }
                return
            }

            else {

                if (missedDevices) {
                    // #3483: only the devices this message missed, no fanout to the rest
                    devices.push(...missedDevices)
                    additionalAttributes = { ...additionalAttributes, device_fanout: 'false' }
                }
                else if (!participant) {
                    const targetUserServer = isLid ? 'lid' : 's.whatsapp.net'
                    devices.push({
                        user,
                        device: 0,
                        wireJid: WABinary_1.jidEncode(user, targetUserServer, 0)
                    })

                    // F2: own-user comparison is canonical (namespace included): a LID whose digits equal our PN is a different account, not
                    // us.
                    if (!WABinary_1.areJidsSameAccount(jid, ownId) && (!isLid || meLid)) {
                        const ownUserServer = isLid ? 'lid' : 's.whatsapp.net';
                        const ownUserForAddressing = isLid ? WABinary_1.jidDecode(meLid).user : WABinary_1.jidDecode(meId).user
                        devices.push({
                            user: ownUserForAddressing,
                            device: 0,
                            wireJid: WABinary_1.jidEncode(ownUserForAddressing, ownUserServer, 0)
                        })
                    }

                    if (additionalAttributes?.['category'] !== 'peer') {
                        // Clear placeholders and enumerate actual devices
                        devices.length = 0

                        // Use conversation-appropriate sender identity
                        const senderIdentity = isLid && meLid
                            ? WABinary_1.jidEncode(WABinary_1.jidDecode(meLid)?.user, 'lid', undefined)
                            : WABinary_1.jidEncode(WABinary_1.jidDecode(meId)?.user, 's.whatsapp.net', undefined)

                        // Enumerate devices for sender and target with consistent addressing.
                        const users = WABinary_1.areJidsSameAccount(jid, ownId) ? [senderIdentity] : [senderIdentity, jid]
                        const sessionDevices = await getUSyncDevices(users, false, false)
                        devices.push(...sessionDevices)
                        if (trackParentAck && !additionalAttributes?.edit && (isPrivate || isLid) && !WABinary_1.isJidBot(destinationJid)) {
                            // #3483: a phash in the ack means WhatsApp's device lists are not ours
                            const sentTo = new Set(sessionDevices.map(device => device.wireJid))
                            const resendOptions = {
                                messageId: msgId,
                                additionalAttributes,
                                additionalNodes,
                                originalMediaType,
                                sealedContent,
                                groupStatus,
                                customlist
                            }
                            onOtherDevices = hash => Utils_1.runDetached(
                                () => sendToMissedDevices({ jid, id: msgId, hash }, users, sentTo, missed =>
                                    relayMessageInner(jid, message, { ...resendOptions, missedDevices: missed })),
                                logger,
                                { op: 'sendToMissedDevices', msgId }
                            )
                        }
                        logger.debug({ deviceCount: devices.length }, 'Device enumeration complete with unified addressing')
                    }
                }

                const allJids = []
                const meJids = []
                const otherJids = []

                for (const { wireJid } of devices) {
                    const isExactSenderDevice = wireJid === meId || (meLid && wireJid === meLid)
                    if (isExactSenderDevice) {
                        logger.debug('Skipping exact sender device (whatsmeow pattern)')
                        continue
                    }

                    // Check if this is our device (could match either PN or LID user)
                    const isMe = isOwnDevice(wireJid)
                    const jid = wireJid

                    if (isMe) {
                        meJids.push(jid)
                    }

                    else {
                        otherJids.push(jid)
                    }

                    allJids.push(jid)
                }

                const isSelfDestination = isOwnDevice(destinationJid)
                const isPeerCategory = additionalAttributes?.['category'] === 'peer'

                // A message to someone else must reach at least one of their devices: encrypting only for our own companions (or for
                // nobody) is not a successful send.
                if (!participant && !missedDevices && !isSelfDestination && !otherJids.length) {
                    throw new boom_1.Boom(`No devices found for ${destinationJid}`, { statusCode: 404 })
                }

                // Self-message with no companion devices: nothing to encrypt
                // for and no stanza worth sending, but not a failure either.
                const selfOnlyNoCompanions = !participant && isSelfDestination && !isPeerCategory && !meJids.length && !otherJids.length
                if (!meJids.length && !otherJids.length && !selfOnlyNoCompanions) {
                    throw new boom_1.Boom(`No recipient devices found for ${destinationJid}`, { statusCode: 404 })
                }
                skipStanzaSend = selfOnlyNoCompanions

                const sessionError = await assertSessionsForSend([...otherJids, ...meJids], false)

                const emptyResult = { nodes: [], shouldIncludeDeviceIdentity: false }
                const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
                    // For own devices: use DSM if available (1:1 chats only)
                    meJids.length
                        // #3177: category=peer must not be wrapped in deviceSentMessage;
                        // the primary phone ignores DSM-wrapped peer requests.
                        ? createParticipantNodes(meJids, isPeerCategory ? message : (meMsg || message), extraAttrs, undefined, !!otherJids.length, !isPeerCategory, msgId)
                        : emptyResult,
                    otherJids.length
                        ? createParticipantNodes(otherJids, message, extraAttrs, isPeerCategory ? undefined : meMsg, false, !isPeerCategory, msgId)
                        : emptyResult
                ]).catch(err => { throw sessionError ?? err })

                participants.push(...meNodes)

                participants.push(...otherNodes)

                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2
            }

            if (participants.length) {
                if (additionalAttributes?.['category'] === 'peer') {
                  if (additionalNodes && additionalNodes.length > 0) {
                        binaryNodeContent.push(...additionalNodes)
                        didPushAdditional = true
                    }
                    const peerNode = participants[0]?.content?.[0]

                    if (peerNode) {
                        binaryNodeContent.push(peerNode) // push only enc
                    }
                }

                else {
                    binaryNodeContent.push({
                        tag: 'participants',
                        attrs: {},
                        content: participants
                    })
                }
            }

            // #3296: tell our other devices which chat a 1:1 message belongs to (WAWebSendMsgCreateFanoutStanza /
            // WAWebSendMsgCreateDeviceStanza).
            const isPeerMessage = additionalAttributes?.['category'] === 'peer'
            const peerRecipientAttrs = {}
            const shouldAttachPeerRecipientAttrs =
                !isGroup &&
                !isStatus &&
                !isNewsletter &&
                !isPeerMessage &&
                !WABinary_1.isJidBroadcast(destinationJid) &&
                isRegularUser(destinationJid) &&
                (!participant || isOwnDevice(participant.jid))
            if (shouldAttachPeerRecipientAttrs) {
                if (isLid) {
                    if (!additionalAttributes?.['recipient_pn']) {
                        const peerPn =
                            meLid && WABinary_1.areJidsSameAccount(destinationJid, meLid)
                                ? meId
                                : await signalRepository.lidMapping.getPNForLID?.(destinationJid).catch(() => null)
                        const normalizedPeerPn = peerPn ? WABinary_1.jidNormalizedUser(peerPn) : undefined
                        if (normalizedPeerPn && WABinary_1.isPnUser(normalizedPeerPn)) {
                            peerRecipientAttrs.peer_recipient_pn = normalizedPeerPn
                        }
                    }
                    if (baseSock.serverProps?.usernameContactDisplay) {
                        const peerUsername = baseSock.getKnownUsername?.(destinationJid)
                        if (peerUsername) {
                            peerRecipientAttrs.peer_recipient_username = peerUsername
                        }
                    }
                }
                else if (WABinary_1.isPnUser(WABinary_1.jidNormalizedUser(destinationJid)) && !additionalAttributes?.['recipient_pn']) {
                    const peerPn = WABinary_1.jidNormalizedUser(destinationJid) // turns @c.us into @s.whatsapp.net
                    const peerLid = WABinary_1.areJidsSameAccount(peerPn, meId)
                        ? meLid
                        : await signalRepository.lidMapping.getLIDForPN?.(peerPn, { useUSync: false }).catch(() => null)
                    const normalizedPeerLid = peerLid ? WABinary_1.jidNormalizedUser(peerLid) : undefined
                    if (normalizedPeerLid && WABinary_1.isLidUser(normalizedPeerLid)) {
                        peerRecipientAttrs.peer_recipient_lid = normalizedPeerLid
                    }
                }
            }

            const stanza = {
                tag: 'message',
                attrs: {
                    to: destinationJid,
                    id: msgId,
                    type: getTypeMessage(sealedContent || message),
                    // WAWebSendMsgCommonApi.getEditAttrValue: event/message edits carry edit="1"
                    ...(Number(normalizedMsg?.secretEncryptedMessage?.secretEncType) ===
                            WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT ||
                        Number(normalizedMsg?.secretEncryptedMessage?.secretEncType) ===
                            WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT ||
                        protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
                        ? { edit: '1' } : {}),
                    ...peerRecipientAttrs,
                    ...(additionalAttributes || {})
                },
                content: binaryNodeContent
            }

            // #3391: retry resend from stored message keeps its edit marker
            if (participant && !stanza.attrs.edit) {
                const secretType = normalizedMsg?.secretEncryptedMessage?.secretEncType
                if (protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.REVOKE && protocolMsg.key) {
                    stanza.attrs.edit = isGroup && !protocolMsg.key.fromMe ? '8' : '7'
                } else if (
                    protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
                    secretType === WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.MESSAGE_EDIT ||
                    secretType === 'MESSAGE_EDIT' || secretType === 2 ||
                    secretType === WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT ||
                    secretType === 'EVENT_EDIT' || secretType === 1 ||
                    secretType === WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT ||
                    secretType === 'POLL_EDIT'
                ) {
                    stanza.attrs.edit = '1'
                } else if (normalizedMsg?.pinInChatMessage) {
                    stanza.attrs.edit = '2'
                } else if (normalizedMsg?.keepInChatMessage?.key?.fromMe &&
                    normalizedMsg.keepInChatMessage.keepType === WAProto_1.proto.KeepType.UNDO_KEEP_FOR_ALL) {
                    stanza.attrs.edit = '7'
                }
            }

            // if the participant to send to is explicitly specified (generally retry recp) ensure the message is only sent to that
            // person if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
            if (participant) {
                if (WABinary_1.isJidGroup(destinationJid) || isStatusReaction) {
                    stanza.attrs.to = destinationJid
                    stanza.attrs.participant = participant.jid
                }

                else if (isOwnDevice(participant.jid)) {
                    stanza.attrs.to = participant.jid
                    stanza.attrs.recipient = destinationJid
                }

                else {
                    stanza.attrs.to = participant.jid
                }
            }

            else {
                stanza.attrs.to = destinationJid
            }

            if (shouldIncludeDeviceIdentity) {
                stanza.content.push({
                    tag: 'device-identity',
                    attrs: {},
                    content: Utils_1.encodeSignedDeviceIdentity(authState.creds.account, true)
                })

                logger.debug('adding device identity')
            }

            // patch attach <tctoken> for private 1:1 messages (PN or LID) to bypass 463 / reach-out timelock
            if ((isPrivate || isLid) && !participant && additionalAttributes?.['category'] !== 'peer') {
                try {
                    const keysArr = [destinationJid]
                    // if destinationJid is @s.whatsapp.net, also try the @lid equivalent
                    if (!isLid) {
                        try {
                            const lidForPn = await signalRepository.lidMapping.getLIDForPN(destinationJid)
                            // getLIDForPN returns "125207020859643:0@lid" but token stored as "125207020859643@lid"
                            // Strip device suffix ":X" to get bare LID key
                            const bareLid = lidForPn ? lidForPn.replace(/:(\d+)@lid$/, '@lid') : null
                            if (bareLid) keysArr.push(bareLid)
                        } catch (_) { }
                    }
                    const tctokenMap = await authState.keys.get('tctoken', keysArr)
                    let tcEntry = null
                    let tcKey = null
                    for (const k of keysArr) {
                        // an expired token (~28-day window) draws a 463; skip it so the cstoken fallback can run
                        if (tctokenMap?.[k]?.token && !Utils_1.isTcTokenExpired(tctokenMap[k].timestamp, baseSock.serverProps?.tcTokenLifetime)) { tcEntry = tctokenMap[k]; tcKey = k; break }
                    }
                    if (tcEntry?.token) {
                        const tokenBuf = Buffer.isBuffer(tcEntry.token) ? tcEntry.token : Buffer.from(tcEntry.token)
                        if (tokenBuf.length) {
                            stanza.content.push({ tag: 'tctoken', attrs: {}, content: tokenBuf })
                            logger.info('[wsapme] attached tctoken to outgoing message')
                        }
                    }
                    else if (authState.creds.nctSalt?.length) {
                        const lidKey = keysArr.find(k => k.endsWith('@lid'))
                        if (lidKey) {
                            const csToken = Utils_1.computeCsToken(authState.creds.nctSalt, lidKey.split('@')[0])
                            stanza.content.push({ tag: 'cstoken', attrs: {}, content: Buffer.from(csToken) })
                            logger.info('[wsapme] attached cstoken fallback to outgoing message')
                        }
                    }
                } catch (err) {
                    logger.warn({ err: err?.message }, '[wsapme] failed to attach tctoken')
                }
            }

            if (isGroup && regexGroupOld.test(jid) && !message.reactionMessage) {
                stanza.content.push({
                    tag: 'multicast',
                    attrs: {}
                })
            }

            const hasPollCreationMeta = additionalNodes?.some(node =>
                node.tag === 'meta' && node.attrs?.polltype === 'creation'
            )
            const isPollEdit = Number(shapeMessage.secretEncryptedMessage?.secretEncType) ===
                WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT
            const isEventEdit = Number(shapeMessage.secretEncryptedMessage?.secretEncType) ===
                WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
            if ((pollMessage && !hasPollCreationMeta) || shapeMessage.pollUpdateMessage || shapeMessage.eventMessage || isPollEdit || isEventEdit || shapeMessage.eventInviteMessage) {
                stanza.content.push({
                    tag: 'meta',
                    attrs: shapeMessage.eventMessage ? { event_type: 'creation'
                    } : isEventEdit ? { event_type: 'edit'
                    } : isPollEdit ? { polltype: 'edit'
                    } : shapeMessage.eventInviteMessage ? { context_source: 'event_invitation'
                    } : shapeMessage.pollUpdateMessage ? {
                        // as a phone's vote; without content_type the server acks but does not deliver (#2870)
                        polltype: 'vote',
                        content_type: 'add_on'
                    } : isNewsletter ? {
                        polltype: 'creation',
                        contenttype: pollMessage?.pollContentType === 2 ? 'image' : 'text'
                    } : {
                        polltype: 'creation',
                        ...(pollMessage?.pollContentType === 2 ? { contenttype: 'image' } : {})
                    }
                })
            }

            if (AI && (isPrivate || isLid)) {
                const botNode = {
                    tag: 'bot',
                    attrs: {
                        biz_bot: '1'
                    }
                }

                const filteredBizBot = WABinary_1.getBinaryFilteredBizBot(additionalNodes ? additionalNodes : [])

                if (filteredBizBot) {
                    stanza.content.push(...additionalNodes)
                    didPushAdditional = true
                }

                else {
                    stanza.content.push(botNode)
                }
            }

            let alreadyHasBizNode = false
            if (!didPushAdditional && additionalNodes && additionalNodes.length > 0) {
                stanza.content.push(...additionalNodes)
                alreadyHasBizNode = !addBizAttributes && additionalNodes.some(node => node.tag === 'biz')
            }

            if ((!alreadyHasBizNode && Utils_1.shouldIncludeBizBinaryNode(shapeMessage)) || addBizAttributes) {
                const bizNode = WABinary_1.getBizBinaryNode(shapeMessage)
                stanza.content.push(bizNode)
            }

            // Retries resend the stored post, so the wrapper alone also marks it (WAWebHandleRetryRequest)
            const isGroupStatusSend = isGroup && (!!groupStatus || Utils_1.hasGroupStatusWrapper(message))
            if (isGroupStatusSend && !participant && Utils_1.hasGroupStatusWrapper(message)) {
                messageRetryManager?.rememberGroupStatusMessage?.(destinationJid, msgId)
            }
            if (isGroupStatusSend) {
                const meta = binaryNodeContent.find(node => node.tag === 'meta')
                if (meta) {
                    meta.attrs.is_group_status = 'true'
                }
                else {
                    binaryNodeContent.push({ tag: 'meta', attrs: { is_group_status: 'true' } })
                }
            }

            // #3365: personal custom-list status carries the WhatsApp Web
            // <meta customlist="..."> marker; group statuses reject lists.
            const audienceMetadata = normalizedMsg?.contextInfo?.statusAudienceMetadata ||
                Object.values(normalizedMsg || {}).find(v => v && typeof v === 'object')?.contextInfo?.statusAudienceMetadata
            if ((customlist || audienceMetadata) && isGroup) {
                throw new boom_1.Boom(
                    'statusAudience/closeFriends lists are only for personal status@broadcast statuses; group statuses do not support custom lists',
                    { statusCode: 400 })
            }
            if (isStatus && (customlist || audienceMetadata) && !isStatusReaction && !protocolMsg) {
                const meta = binaryNodeContent.find(node => node.tag === 'meta')
                if (meta) {
                    meta.attrs.customlist = String(customlist || 'true')
                } else {
                    binaryNodeContent.push({ tag: 'meta', attrs: { customlist: String(customlist || 'true') } })
                }
            }

            // #3150 WAWebSendMsgMetaNode: status reactions and group status addons carry <meta content_type="add_on">
            const isGroupStatusAddonSend = isGroupStatusSend && !Utils_1.hasGroupStatusWrapper(message) && Utils_1.isGroupStatusAddon(message) && !protocolMsg
            if (isStatusReaction || isGroupStatusAddonSend) {
                const meta = binaryNodeContent.find(node => node.tag === 'meta')
                if (meta) {
                    meta.attrs.content_type = 'add_on'
                } else {
                    binaryNodeContent.push({ tag: 'meta', attrs: { content_type: 'add_on' } })
                }
            }

            logger.debug({ msgId, devices: participants.length }, 'sending message')

            // #2995: WA Web clients need the HD-image association on the wire <meta> too.
            // (Channels carry it in the newsletter branch above instead.)
            if (!isNewsletter) {
                const wireAssociationType = (sealedContent || message).messageContextInfo?.messageAssociation?.associationType
                if (wireAssociationType === AssociationType.HD_IMAGE_DUAL_UPLOAD) {
                    binaryNodeContent.push({ tag: 'meta', attrs: { message_association_type: 'hd_image_dual_upload' } })
                }
            }

            // #3026: WA Web marks view once media on the stanza too, not only in the protobuf (WAWebSendMsgMetaNode)
            if (isViewOnceMedia(sealedContent || message)) {
                binaryNodeContent.push({ tag: 'meta', attrs: { view_once: 'true' } })
            }
            // No stanza phash on 1:1 sends: adding it (2026-12-16) made the server silently drop 1:1 messages (no ack/receipt) while
            // groups kept working.
            if (participant?.count) {
                stanza.attrs.count = String(participant.count)
            }

            // #3001: register the send so an associated child can wait for this message's ack.
            if (skipStanzaSend) {
                pendingSenderKeyMemory = undefined
                logger.debug({ msgId }, 'self-message with no companion devices, nothing to send')
            }
            else if (awaitServerAck) {
                queueAckedSend(stanza, true, trackParentAck, undefined, { distributionHash, onOtherDevices })
            }
            else if (trackParentAck) {
                await sendWithAckTracking(stanza, false, true, { distributionHash, onOtherDevices })
            } else {
                await sendNode(stanza)
            }

            // F6: only remember for retries once the send is accepted (below, after ack-awaited sends); registering here left a
            // server-rejected message answerable to retry receipts.
            if (messageRetryManager && !participant && !missedDevices) {
                pendingRecentMessage = () => messageRetryManager.addRecentMessage(destinationJid, msgId, message, {
                    groupStatus: isGroupStatusSend,
                    // who a retry resend may go to: the status audience, or a group-direct receiver subset; undefined keeps the chat-wide
                    // rule (group members / the private peer)
                    recipients: isStatus && !isStatusReaction
                        ? statusJidList
                        : groupDirectReceivers?.length
                            ? groupDirectReceivers
                            : undefined
                })
            }

        }, meId)

        // Ack-awaited sends run now, outside the key transaction (8). A server rejection propagates and leaves sender-key memory
        // / revoke cleanup untouched, so receivers are not marked as holding a key they never received (9).
        for (const send of deferredSends) {
            await send()
        }
        pendingRecentMessage?.()
        if (pendingSenderKeyMemory) {
            const { jid: groupJid, newKeyHolders } = pendingSenderKeyMemory
            const current = (await authState.keys.get('sender-key-memory', [groupJid]))[groupJid] || {}
            const next = { ...current }
            // Filled in a loop: Object.fromEntries and a spread could take V8 4 MB more for a group with 511 devices.
            for (const { attrs } of newKeyHolders) next[attrs.jid] = true
            await authState.keys.set({ 'sender-key-memory': { [groupJid]: next } })
        }
        if (revokedKey?.id) {
            void messageSecretStore.forget([{ ...revokedKey, remoteJid: destinationJid }])
            messageRetryManager?.deleteRecentMessage(destinationJid, revokedKey.id)
        }
        if (isStatus && !participant) {
            if (revokedKey?.id) {
                forgetStatusAudience(revokedKey.id)
            } else if (!isStatusReaction && !protocolMsg) {
                rememberStatusAudience(msgId, statusJidList)
            }
        }

        if (!participant && !missedDevices) {
            await messageSecurityStore.recordSent(msgId, jid, meId)
        }
        return msgId
    }

    const relayMessageInner = async (jid, message, options = {}) => {
        const internal = {}
        try {
            return await relayMessageInnerImpl(jid, message, options, internal)
        } catch (err) {
            // the revoke did not go out, so the message may still reach missed devices (#3483)
            if (internal.revokedId) revokedMessages.delete(internal.revokedId)
            throw err
        }
    }

    // F25: optional token-bucket throttle (config.sendRateLimit).
    const sendRateLimiter = send_rate_limiter_1.makeSendRateLimiter(config.sendRateLimit)

    const relayMessage = async (jid, message, options = {}) => {
        if (sendRateLimiter && !options.skipRateLimit && !options.participant &&
            options.additionalAttributes?.['category'] !== 'peer') {
            await sendRateLimiter.acquire(WABinary_1.jidNormalizedUser(jid) || jid)
        }
        if (!WABinary_1.isJidGroup(jid)) {
            const result = await relayMessageInner(jid, message, options)
            // Issue a trusted_contact token to the peer after a 1:1 send,
            // like WA Web (once per 7-day bucket; never breaks the send).
            if (options.issueTcToken !== false && !options.participant &&
                options.additionalAttributes?.['category'] !== 'peer' && isRegularUser(jid)) {
                await issueTcTokenIfNeeded(
                    { authState, signalRepository, getPrivacyTokens, user: authState.creds.me, serverProps: baseSock.serverProps },
                    jid, logger)
            }
            return result
        }
        const release = await senderKeyMemoryGate.enterSend(jid)
        try {
            return await relayMessageInner(jid, message, options)
        } finally {
            release()
        }
    }

    // #3237: the next group send gives this device the sender key again; the others keep theirs.
    const forgetGroupSenderKey = async (groupJid, deviceJid) => {
        if (!WABinary_1.isJidGroup(groupJid) || !deviceJid) return
        const { lidMapping } = signalRepository
        const alternate = await (sender_key_memory_1.isLidAddress(deviceJid)
            ? lidMapping.getPNForLID(deviceJid)
            : lidMapping.getLIDForPN(deviceJid, { useUSync: false })
        ).catch((err) => {
            logger.warn({ err, deviceJid }, 'failed to map the device that needs the sender key')
            return null
        })
        await senderKeyMemoryGate.runForget(groupJid, () =>
            authState.keys.transaction(async () => {
                const memory = (await authState.keys.get('sender-key-memory', [groupJid]))[groupJid]
                const next = sender_key_memory_1.forgetDeviceFromMemory(memory, deviceJid, alternate)
                if (next !== undefined) {
                    await authState.keys.set({ 'sender-key-memory': { [groupJid]: next } })
                }
            }, `sender-key-memory:${groupJid}`)
        )
    }

    // #3001: server-ack tracking, generalized from the channel-only tracking upstream added for newsletter posts.
    const ackTimeout = Number.isFinite(config.defaultQueryTimeoutMs) && config.defaultQueryTimeoutMs > 0
        ? config.defaultQueryTimeoutMs
        : 60_000
    const ackRetention = 2 * ackTimeout
    const waitForAck = async (entry) => {
        entry.waiters = (entry.waiters ?? 0) + 1
        let ack
        try {
            ack = await Utils_1.promiseTimeout(ackTimeout, resolve => {
                void entry.result.then(resolve)
            })
        } finally {
            entry.waiters--
            if (!entry.waiters && entry.expired) {
                entry.finish()
            }
        }
        if (ack instanceof boom_1.Boom) {
            throw ack
        }
        WABinary_1.assertNodeErrorFree(ack)
        if (ack.attrs.error) {
            throw new boom_1.Boom('Server rejected the message', { statusCode: Number(ack.attrs.error) || 502 })
        }
    }
    const sendWithAckTracking = async (stanza, mutation, trackParentAck, { distributionHash, onOtherDevices } = {}) => {
        // Both channels and caller-supplied message IDs can reuse an ID across destinations.
        const jid = stanza.attrs.to
        const key = messageAckKey(jid, stanza.attrs.id)
        const isNewsletter = WABinary_1.isJidNewsletter(jid)
        const pending = pendingMessageAcks.get(key)
        if (mutation && pending && !pending.mutation) {
            await waitForAck(pending)
        }
        if (pendingMessageAcks.has(key)) {
            if (isNewsletter || mutation) {
                // An ack-awaited send with a duplicate ID cannot be tracked
                // separately; resolving untracked would hide a rejection (27).
                throw new boom_1.Boom('A send is already awaiting acknowledgement for this message id', { statusCode: 409 })
            }
            // A reused ID makes it impossible to tell which distribution the ACK describes. This send may be the
            // only one of the two with a hash (#3481); the same holds for a missed-devices resend (#3483).
            if (pending?.distributionHash || distributionHash) {
                if (pending) pending.distributionHash = undefined
                knownGroups.forget(jid)
            }
            if (pending?.onOtherDevices || onOtherDevices) {
                if (pending) pending.onOtherDevices = undefined
            }
            logger.warn('duplicate message id already awaiting ack, sending untracked')
            await sendNode(stanza)
            return
        }
        if (isNewsletter && !mutation) {
            newsletterServerIds?.delete(key)
        }
        let response
        let settled = false
        let finish
        const result = new Promise(resolve => {
            finish = ack => {
                if (settled) return
                settled = true
                response = ack
                // #3481/#3483: what the ack's phash says about the devices this message went to
                try {
                    if (ack && !(ack instanceof boom_1.Boom)) {
                        if (entry.onOtherDevices && !ack.attrs.error && !WABinary_1.getBinaryNodeChild(ack, 'error') && ack.attrs.phash) {
                            entry.onOtherDevices(ack.attrs.phash)
                        }
                        // it can be refused because the group has changed, such as its addressing mode
                        if (entry.distributionHash && ack.attrs.error) {
                            knownGroups.forget(jid)
                        }
                        if (
                            entry.distributionHash &&
                            !ack.attrs.error &&
                            ack.attrs.phash &&
                            /^2:[A-Za-z0-9+/]{8}$/.test(ack.attrs.phash) &&
                            ack.attrs.phash !== entry.distributionHash
                        ) {
                            groupRefresh ??= new Map()
                            const hash = ack.attrs.phash
                            const last = groupRefresh.get(jid)
                            rememberBounded(groupRefresh, jid, {
                                stale: true,
                                hash,
                                notBefore: last?.hash === hash ? last.notBefore : 0
                            })
                            knownGroups.forget(jid)
                            if (config.detectGroupDistributionMismatch) {
                                ev.emit('messages.distribution-mismatch', {
                                    key: { remoteJid: jid, id: stanza.attrs.id, fromMe: true }
                                })
                            }
                        }
                    }
                } catch (err) {
                    logger.warn({ err }, 'failed to handle the phash in a message ack')
                }
                clearTimeout(expiry)
                if (pendingMessageAcks.get(key) === entry) {
                    pendingMessageAcks.delete(key)
                }
                resolve(ack ??
                    new boom_1.Boom(isNewsletter
                        ? 'Timed out waiting for a channel acknowledgement'
                        : 'Timed out waiting for a message acknowledgement', {
                        statusCode: Types_1.DisconnectReason.timedOut
                    }))
            }
        })
        // A child may still be waiting when query timeouts are disabled.
        // A child that is still waiting keeps the entry until its own deadline.
        const expire = () => {
            if (entry.waiters) {
                entry.expired = true
            } else {
                finish()
            }
        }
        const expiry = setTimeout(expire, ackRetention)
        expiry?.unref()
        const entry = { mutation, result, finish, cancelExpiry: () => clearTimeout(expiry) }
        if (distributionHash) entry.distributionHash = distributionHash
        if (onOtherDevices) entry.onOtherDevices = onOtherDevices
        pendingMessageAcks.set(key, entry)
        try {
            const sending = sendNode(stanza)
            await (mutation || isNewsletter ? Promise.all([sending, waitForAck(entry)]) : sending)
        } catch (err) {
            const retainMutation = (mutation || isNewsletter) && err instanceof boom_1.Boom && err.output.statusCode === Types_1.DisconnectReason.timedOut
            if (!retainMutation && pendingMessageAcks.get(key) === entry) {
                finish()
            }
            throw err
        }
        // Use only the ACK captured by this send, even if the same ID has since been reused.
        if (response && !(response instanceof boom_1.Boom) && !response.attrs.error && !WABinary_1.getBinaryNodeChild(response, 'error')) {
            return response.attrs.server_id
        }
    }
    const clearMessageAcks = () => {
        const error = new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        for (const pending of pendingMessageAcks.values()) {
            pending.finish(error)
        }
    }
    // #3386: sent messages whose own event waits because processing is busy. The app was told they were sent, so when the
    // socket ends they are handed over without waiting for the queue any longer.
    const waitingOwnMessages = new Set()
    const upsertOwnMessage = async (fullMsg) => {
        if (waitingOwnMessages.delete(fullMsg)) {
            await upsertMessage(fullMsg, 'append')
        }
    }
    const emitOwnMessage = (...fullMsgs) => {
        if (!config.emitOwnEvents) {
            return
        }
        for (const fullMsg of fullMsgs) {
            waitingOwnMessages.add(fullMsg)
        }
        process.nextTick(() => {
            processingMutex.mutex(async () => {
                for (const fullMsg of fullMsgs) {
                    await upsertOwnMessage(fullMsg)
                }
            }).catch(error => logger.error({ error }, 'failed to emit own message event'))
        })
    }
    const upsertWaitingOwnMessages = () => {
        if (!waitingOwnMessages.size) {
            return Promise.resolve()
        }
        // hold the listeners: end() removes them right after the close
        const releaseEvents = ev.hold?.()
        return (async () => {
            for (const fullMsg of [...waitingOwnMessages]) {
                await upsertOwnMessage(fullMsg).catch(error =>
                    logger.error({ error, msgId: fullMsg.key?.id }, 'failed to emit own message event on end'))
            }
        })().finally(() => releaseEvents?.())
    }
    // end() is this fork's destroy(): hand the waiting messages over first (bounded, like the #3378 hold cap), so their
    // events come before the close.
    const end = (error) => {
        if (!waitingOwnMessages.size) {
            return baseSock.end(error)
        }
        return (async () => {
            let capTimer
            await Promise.race([
                upsertWaitingOwnMessages(),
                new Promise(resolve => {
                    capTimer = setTimeout(resolve, 5000)
                    capTimer.unref?.()
                })
            ]).finally(() => clearTimeout(capTimer))
            return baseSock.end(error)
        })()
    }
    // No registerConnectionEndHandler in this fork: the base socket emits connection.update close.
    ev.on('connection.update', ({ connection }) => {
        if (connection === 'close') {
            knownGroups.forgetAll()
            endedConnections++
            clearMessageAcks()
            void upsertWaitingOwnMessages()
        }
    })

    const getTypeMessage = (msg) => {
        const message = Utils_1.normalizeMessageContent(msg)
        if (message.protocolMessage?.type === WAProto_1.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING) {
            return 'media'
        }
        else if (message.pollCreationMessage || message.pollCreationMessageV2 || message.pollCreationMessageV3 || message.pollCreationMessageV4 || message.pollCreationMessageV5 || message.pollCreationMessageV6 || message.pollUpdateMessage || Number(message.secretEncryptedMessage?.secretEncType) === WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION || Number(message.secretEncryptedMessage?.secretEncType) === WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_EDIT) {
            return 'poll'
        }
        else if (message.reactionMessage) {
            return 'reaction'
        }
        else if (message.eventMessage || message.encEventResponseMessage ||
            Number(message.secretEncryptedMessage?.secretEncType) ===
                WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT) {
            return 'event'
        }
        else if (getMediaType(message)) {
            return 'media'
        }
        else {
            return 'text'
        }
    }

    const getMediaType = (message) => {
        // wrappers normalizeMessageContent does not unwrap
        const wrapped = message.deviceSentMessage?.message ||
            message.spoilerMessage?.message ||
            message.newsletterAdminProfileMessage?.message
        if (wrapped) {
            return getMediaType(wrapped)
        }
        if (message.instantImageMessage) {
            return 'instant_image'
        }
        else if (message.instantVideoMessage) {
            return 'instant_video'
        }
        else if (message.imageMessage) {
            return 'image'
        }
        else if (message.stickerMessage) {
            return message.stickerMessage.isLottie ? '1p_sticker' : message.stickerMessage.isAvatar ? 'avatar_sticker' : 'sticker'
        }
        else if (message.videoMessage) {
            return message.videoMessage.gifPlayback ? 'gif' : 'video'
        }
        else if (message.audioMessage) {
            return message.audioMessage.ptt ? 'ptt' : 'audio'
        }
        else if (message.ptvMessage) {
            return 'ptv'
        }
        else if (message.albumMessage) {
            return 'collection'
        }
        else if (message.contactMessage) {
            return 'vcard'
        }
        else if (message.documentMessage) {
            return 'document'
        }
        else if (message.stickerPackMessage || message.audioStickerPackMessage) {
            return 'sticker_pack'
        }
        else if (message.contactsArrayMessage) {
            return 'contact_array'
        }
        else if (message.locationMessage) {
            return message.locationMessage.isLive ? 'livelocation' : 'location'
        }
        else if (message.musicMessage) {
            return 'music'
        }
        else if (message.eventInviteMessage || message.groupInviteMessage) {
            return 'url'
        }
        else if (message.audioStickerMessage) {
            return 'sticker'
        }
        else if (message.liveLocationMessage) {
            return 'livelocation'
        }
        else if (message.messageHistoryBundle) {
            // EncMediaType.GroupHistory (WAWebBackendJobsCommon)
            return 'group_history'
        }
        else if (message.listMessage) {
            return 'list'
        }
        else if (message.listResponseMessage) {
            return 'list_response'
        }
        else if (message.buttonsResponseMessage) {
            return 'buttons_response'
        }
        else if (message.orderMessage) {
            return 'order'
        }
        else if (message.productMessage) {
            return 'product'
        }
        else if (message.interactiveResponseMessage) {
            return 'native_flow_response'
        }
        else if (/https:\/\/wa\.me\/c\/\d+/.test(message.extendedTextMessage?.text)) {
            return 'cataloglink'
        }
        else if (/https:\/\/wa\.me\/p\/\d+\/\d+/.test(message.extendedTextMessage?.text)) {
            return 'productlink'
        }
        else if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) {
            return 'url'
        }
    }



    const getPrivacyTokens = async (jids) => {
        const t = Utils_1.unixTimestampSeconds().toString()
        // WA Web addresses trusted_contact tokens to the peer's LID
        // (sniffer capture 2026-12-24); cache-only mapping, PN fallback.
        jids = await Promise.all(jids.map(async (jid) => {
            const userJid = WABinary_1.jidNormalizedUser(jid)
            if (WABinary_1.isLidUser(userJid) || !signalRepository?.lidMapping?.getLIDForPN)
                return userJid
            return resolveTcTokenJid(userJid, (pn) => signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false }))
        }))

        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'privacy'
            },
            content: [
                {
                    tag: 'tokens',
                    attrs: {},
                    content: jids.map(jid => ({
                        tag: 'token',
                        attrs: {
                            jid,
                            t,
                            type: 'trusted_contact'
                        }
                    }))
                }
            ]
        })

        return result
    }

    const ephemeralGroupCache = new Map()
    const getEphemeralGroup = (jid) => {
        if (!WABinary_1.isJidGroup(jid)) throw new TypeError("Jid should originate from a group!")
        const cached = ephemeralGroupCache.get(jid)
        if (cached && Date.now() - cached.at < 60_000) {
            return cached.promise
        }
        const promise = groupQuery(jid, 'get', [{
            tag: 'query',
            attrs: { request: 'interactive' }
        }])
            .then((groups) => WABinary_1.getBinaryNodeChild(groups, 'group'))
            .then((metadata) => Number(WABinary_1.getBinaryNodeChild(metadata, 'ephemeral')?.attrs?.expiration) || 0)
        ephemeralGroupCache.set(jid, { at: Date.now(), promise })
        // Failures are not cached: the next send retries the query.
        promise.catch(() => {
            if (ephemeralGroupCache.get(jid)?.promise === promise) ephemeralGroupCache.delete(jid)
        })
        return promise
    }

    const waUploadToServer = Utils_1.getWAUploadToServer(config, refreshMediaConn)
    if (config.reuseUploads !== false) {
        // #3484: a file sent again points to this upload instead of uploading anew
        sent_uploads_1.rememberUploads(waUploadToServer)
    }

    const uploadGroupHistory = async (encryptedFile, fileEncSha256, timeoutMs = 60000) => {
        if (!Buffer.isBuffer(encryptedFile) && !(encryptedFile instanceof Uint8Array)) {
            throw new TypeError('uploadGroupHistory requires encrypted bytes')
        }
        if (!Buffer.isBuffer(fileEncSha256) && !(fileEncSha256 instanceof Uint8Array)) {
            throw new TypeError('uploadGroupHistory requires the encrypted file SHA-256')
        }
        const { filePath } = await Utils_1.getRawMediaUploadData(encryptedFile, 'md-msg-hist', logger)
        try {
            const uploaded = await waUploadToServer(filePath, {
                mediaType: 'md-msg-hist',
                fileEncSha256B64: Buffer.from(fileEncSha256).toString('base64'),
                timeoutMs
            })
            if (!uploaded?.directPath) {
                throw new boom_1.Boom('Group-history upload returned no direct path', { statusCode: 500 })
            }
            return uploaded
        }
        finally {
            try {
                await require('fs').promises.unlink(filePath)
            }
            catch (error) {
                logger.warn({ err: error, filePath }, 'Could not remove temporary group-history upload file')
            }
        }
    }

    // Sends recent group messages to new members, like WhatsApp's "Send message history".
    const sendGroupHistoryToMembers = async (groupJid, receivers, messages, options = {}) => {
        if (!WABinary_1.isJidGroup(groupJid)) {
            throw new boom_1.Boom('group history can only be sent to a group', { statusCode: 400 })
        }
        if (!receivers.length) {
            throw new boom_1.Boom('no history receivers given', { statusCode: 400 })
        }
        // WA Web names the receivers by their participant id, so a LID group gets LIDs
        const cachedMeta = cachedGroupMetadata ? await cachedGroupMetadata(groupJid) : undefined
        const resolvesAll = (participants) => receivers.every(receiver => resolveGroupDirectRecipients([receiver], participants).length > 0)
        // a cache from before a receiver joined must not reject them, so an incomplete match reads the live roster
        const groupData = Array.isArray(cachedMeta?.participants) && resolvesAll(cachedMeta.participants)
            ? cachedMeta
            : await groupMetadata(groupJid)
        // a PN receiver in a LID group (or the reverse) resolves through the LID mapping,
        // the roster often carries no phoneNumber field to match against
        const mappedReceivers = await Promise.all(receivers.map(async receiver => {
            if (resolveGroupDirectRecipients([receiver], groupData?.participants || []).length) return receiver
            const normalized = WABinary_1.jidNormalizedUser(receiver)
            const mapped = WABinary_1.isJidUser(normalized)
                ? await signalRepository?.lidMapping?.getLIDForPN?.(normalized).catch(() => null)
                : WABinary_1.isLidUser(normalized)
                    ? await signalRepository?.lidMapping?.getPNForLID?.(normalized).catch(() => null)
                    : null
            return mapped ? WABinary_1.jidNormalizedUser(mapped) : receiver
        }))
        const historyReceivers = resolveGroupDirectRecipients(mappedReceivers, groupData?.participants || [])
        if (!historyReceivers.length) {
            throw new boom_1.Boom('none of the receivers is a participant of the group', { statusCode: 400 })
        }
        if (options.timeLimitSeconds !== undefined &&
            !(Number.isFinite(options.timeLimitSeconds) && options.timeLimitSeconds > 0)) {
            throw new boom_1.Boom('timeLimitSeconds must be a positive number', { statusCode: 400 })
        }
        // a longer window than WA Web's 30 days is not allowed; shorter ones share less
        const timeLimitSeconds = Math.min(options.timeLimitSeconds ?? Utils_1.GROUP_HISTORY_TIME_LIMIT_SECONDS, Utils_1.GROUP_HISTORY_TIME_LIMIT_SECONDS)
        const selectionNow = Utils_1.unixTimestampSeconds()
        const selected = Utils_1.selectGroupHistoryMessages(groupJid, messages, {
            now: selectionNow,
            limit: options.limit,
            timeLimitSeconds
        })
        if (!selected.length) {
            throw new boom_1.Boom('none of the messages can be shared as group history', { statusCode: 400 })
        }
        const pins = Utils_1.selectOutOfWindowPinnedMessages(groupJid, options.pinnedMessages || [], selected, {
            now: selectionNow,
            timeLimitSeconds
        })
        // only comments on bundled messages (in-window or pinned), so every imported comment has its parent
        const bundledById = new Map()
        for (const { key } of [...selected, ...pins]) {
            if (!key.id)
                continue
            const sameId = bundledById.get(key.id)
            if (sameId)
                sameId.push(key)
            else
                bundledById.set(key.id, [key])
        }
        const sameAuthor = (a, b) => a.fromMe || b.fromMe
            ? !!a.fromMe === !!b.fromMe
            : !!a.participant && WABinary_1.areJidsSameUser(a.participant, b.participant || undefined)
        const hasBundledParent = (parent) => {
            const candidates = parent?.id ? bundledById.get(parent.id) : undefined
            if (!parent || !candidates)
                return false
            // a parent that names its author must match it; an ID-only parent may use the only candidate
            if (parent.fromMe || parent.participant)
                return candidates.some(key => sameAuthor(key, parent))
            return candidates.length === 1
        }
        const comments = (options.commentMessages || []).filter(msg => !!msg.key?.id &&
            !!msg.key.remoteJid &&
            WABinary_1.jidNormalizedUser(msg.key.remoteJid) === WABinary_1.jidNormalizedUser(groupJid) &&
            !Utils_1.isExpiredDisappearingMessage(msg, selectionNow) &&
            hasBundledParent(msg.commentMetadata?.commentParentKey))
        // like the other inputs, the theme must belong to this group
        const theme = options.themeMessage?.key?.remoteJid &&
            WABinary_1.jidNormalizedUser(options.themeMessage.key.remoteJid) === WABinary_1.jidNormalizedUser(groupJid) &&
            !Utils_1.isExpiredDisappearingMessage(options.themeMessage, selectionNow)
            ? options.themeMessage
            : undefined
        const pollLists = Utils_1.buildPollAddOptionLists(selected, options.pollAddOptionMessages || [], selectionNow)
        // receivers stop decoding past this many records, so a larger bundle would import nothing
        const recordCount = selected.length +
            pins.length +
            comments.length +
            (theme ? 1 : 0) +
            pollLists.reduce((total, list) => total + 1 + list.messages.length, 0)
        if (recordCount > Utils_1.GROUP_HISTORY_MAX_RECORDS) {
            throw new boom_1.Boom('group history bundle has too many records', { statusCode: 413 })
        }
        const encodedHistory = Utils_1.encodeGroupHistory({
            messages: selected.map(Utils_1.toGroupHistoryWebMessageInfo),
            ...(pins.length ? { outOfWindowPinnedMessages: pins.map(Utils_1.toGroupHistoryWebMessageInfo) } : {}),
            ...(comments.length ? { commentMessages: comments.map(Utils_1.toGroupHistoryWebMessageInfo) } : {}),
            ...(theme ? { themeMessage: Utils_1.toGroupHistoryWebMessageInfo(theme) } : {}),
            ...(pollLists.length ? { uncountedAssociatedMessageLists: pollLists } : {})
        })
        // receivers refuse bundles past these limits, so an oversized one is not uploaded at all
        if (encodedHistory.length > Utils_1.GROUP_HISTORY_MAX_INFLATED_BYTES) {
            throw new boom_1.Boom('group history bundle is too large', { statusCode: 413 })
        }
        // Official Android bundles are zlib-compressed (captured 2026-12-17: decrypted bundle starts 78 01 and inflates to the
        // GroupHistory proto); a raw proto bundle decrypts but the phone reports it cannot download it.
        const plaintext = Utils_1.compressGroupHistory(encodedHistory)
        // AES-CBC padding adds up to 16 bytes and the MAC 10
        if (plaintext.length + 26 > Utils_1.GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
            throw new boom_1.Boom('group history bundle is too large', { statusCode: 413 })
        }
        const { mediaKey, encFilePath, fileSha256, fileEncSha256 } = await Utils_1.encryptedStream(plaintext, 'group-history', {
            logger
        })
        let directPath
        try {
            // a message whose timer ran out while the bundle was built must not be uploaded
            const uploadNow = Utils_1.unixTimestampSeconds()
            const bundledRecords = [
                ...selected,
                ...pins,
                ...comments,
                ...(theme ? [theme] : []),
                ...pollLists.flatMap(list => list.messages)
            ]
            if (bundledRecords.some(msg => Utils_1.isExpiredDisappearingMessage(msg, uploadNow))) {
                throw new boom_1.Boom('a bundled message expired while the bundle was built', { statusCode: 409 })
            }
            ;
            ({ directPath } = await waUploadToServer(encFilePath, {
                mediaType: 'group-history',
                fileEncSha256B64: fileEncSha256.toString('base64'),
                timeoutMs: options.mediaUploadTimeoutMs
            }))
        }
        finally {
            await require('fs').promises.unlink(encFilePath).catch(() => { })
        }
        // the bundle has no field for a full URL, so an upload without a direct path cannot be downloaded
        if (!directPath) {
            throw new boom_1.Boom('group history upload returned no direct path', { statusCode: 502 })
        }
        // metadata receivers normally use the group's addressing mode; an explicit override (e.g. PN in a LID group) only
        // changes the metadata, delivery still goes pairwise to historyReceivers
        const metadataReceivers = Array.isArray(options.metadataReceivers) && options.metadataReceivers.length
            ? options.metadataReceivers.map(jid => WABinary_1.jidNormalizedUser(jid))
            : historyReceivers
        const metadata = {
            historyReceivers: metadataReceivers,
            // the timestamp of the oldest bundled message
            oldestMessageTimestampInWindow: Utils_1.toNumber(selected[selected.length - 1].messageTimestamp),
            messageCount: selected.length,
            ...(theme ? { includesChatTheme: true } : {})
        }
        const userJid = authState.creds.me.id
        const bundleSecret = crypto_1.randomBytes(32)
        const reportingNode = Utils_1.buildGroupHistoryReportingNode(Utils_1.generateGroupHistoryReportingTokens(encodedHistory, bundleSecret, WABinary_1.jidNormalizedUser(authState.creds.me?.lid || userJid), groupJid))
        const ephemeralExpiration = groupData?.ephemeralDuration || 0
        const historyContextInfo = {
            ...(ephemeralExpiration ? { disappearingMode: { initiator: 'CHANGED_IN_CHAT', trigger: 'UNKNOWN' } } : {})
        }
        const bundle = Utils_1.generateWAMessageFromContent(groupJid, {
            messageHistoryBundle: {
                mimetype: Utils_1.GROUP_HISTORY_MIMETYPE,
                fileSha256,
                fileEncSha256,
                mediaKey,
                directPath,
                mediaKeyTimestamp: Utils_1.unixTimestampSeconds(),
                // official phone bundles carry the non-E2EE media domain; without
                // it the receiving phone cannot download the bundle
                contextInfo: {
                    ...historyContextInfo,
                    mediaDomainInfo: {
                        mediaKeyDomain: 'MEDIA_KEY_DOMAIN_NON_E2EE',
                        e2EeMediaKey: crypto_1.randomBytes(32)
                    }
                },
                messageHistoryMetadata: metadata
            },
            messageContextInfo: { messageSecret: bundleSecret }
        }, { userJid, ephemeralExpiration })
        const sendNotice = options.sendNotice !== false
        // WAWebSendHistoryBundleAction: the notice only follows an acknowledged bundle, so the send waits for this stanza's own
        // ack (an error ack rejects) before the notice goes out The bundle goes pairwise (group-direct) to the receivers only, like…
        await relayMessage(groupJid, bundle.message, {
            messageId: bundle.key.id,
            groupDirectReceivers: historyReceivers,
            additionalNodes: reportingNode ? [reportingNode] : undefined,
            awaitServerAck: sendNotice
        })
        if (sendNotice) {
            // relayMessage returned after the server acked the bundle
            bundle.status = Types_1.WAMessageStatus.SERVER_ACK
        }
        emitOwnMessage(bundle)
        const result = { bundle, sharedMessageKeys: selected.map(msg => msg.key) }
        if (!sendNotice) {
            return result
        }
        const notice = Utils_1.generateWAMessageFromContent(groupJid, { messageHistoryNotice: { contextInfo: historyContextInfo, messageHistoryMetadata: metadata } }, { userJid, ephemeralExpiration })
        try {
            // the notice is a sender-key group send, so it takes the group relay lock like any other
            await relayMessage(groupJid, notice.message, { messageId: notice.key.id, additionalNodes: [{ tag: 'meta', attrs: { appdata: 'group_history' } }] })
        }
        catch (err) {
            // the bundle is already delivered; report the notice failure without losing the result
            logger.warn({ err: err?.message }, 'failed to send the group history notice')
            result.noticeError = err instanceof Error ? err : new Error(String(err))
            return result
        }
        emitOwnMessage(notice)
        result.notice = notice
        return result
    }

    const sendGroupHistory = async (groupJid, targetJid, { media, metadata } = {}) => {
        if (!WABinary_1.isJidGroup(groupJid)) {
            throw new boom_1.Boom('sendGroupHistory requires a group JID', { statusCode: 400 })
        }
        if (typeof targetJid !== 'string' || !(WABinary_1.isJidUser(targetJid) || WABinary_1.isLidUser(targetJid))) {
            throw new boom_1.Boom('sendGroupHistory requires a user JID as the history recipient', { statusCode: 400 })
        }
        if (!media?.directPath || !media?.fileSha256 || !media?.fileEncSha256 || !media?.mediaKey) {
            throw new boom_1.Boom('sendGroupHistory requires an uploaded history bundle', { statusCode: 400 })
        }
        if (!metadata || !Array.isArray(metadata.historyReceivers) || !metadata.historyReceivers.length) {
            throw new boom_1.Boom('Group-history metadata must explicitly include the target in historyReceivers', { statusCode: 400 })
        }

        const meId = authState.creds.me.id
        const group = await groupMetadata(groupJid)
        const [recipient] = resolveGroupDirectRecipients([targetJid], group?.participants || [])
        if (!recipient) {
            throw new boom_1.Boom('sendGroupHistory target is not a participant of the group', { statusCode: 400 })
        }
        const metadataIncludesTarget = metadata.historyReceivers.some(receiver =>
            typeof receiver === 'string' &&
            (receiver === targetJid || receiver === recipient ||
                resolveGroupDirectRecipients([receiver], group?.participants || [])[0] === recipient))
        if (!metadataIncludesTarget) {
            throw new boom_1.Boom('Group-history metadata must explicitly include the target in historyReceivers', { statusCode: 400 })
        }

        const message = {
            messageHistoryBundle: {
                mimetype: media.mimetype || Utils_1.GROUP_HISTORY_MIMETYPE,
                fileSha256: media.fileSha256,
                mediaKey: media.mediaKey,
                fileEncSha256: media.fileEncSha256,
                directPath: media.directPath,
                mediaKeyTimestamp: media.mediaKeyTimestamp,
                // only the intended recipient is named: this send reaches nobody else
                messageHistoryMetadata: { ...metadata, historyReceivers: [recipient] }
            },
            messageContextInfo: { messageSecret: crypto_1.randomBytes(32) }
        }

        const id = Utils_1.generateMessageID(meId, config.sendAs)
        // Pairwise (group-direct) fanout to the recipient and our own devices only. The old sender-key stanza could be decrypted
        // by every group member who already held the group sender key, leaking the bundle (and its media key) to the whole group.
        await relayMessage(groupJid, message, {
            messageId: id,
            groupDirectReceivers: [recipient]
        })
        return { id, key: { remoteJid: groupJid, fromMe: true, id } }
    }


    const sendMetaStep = async (jid, first = {}, options = {}) => {
        if (!first || typeof first !== 'object' || Array.isArray(first)) {
            throw new boom_1.Boom('sendMetaStep first argument must be an object', { statusCode: 400 })
        }
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new boom_1.Boom('sendMetaStep options must be an object', { statusCode: 400 })
        }
        if (options.allowBotAttribution !== true) {
            // this message appears forwarded from the Meta AI bot:
            // impersonation is never the silent default
            throw new boom_1.Boom(
                'sendMetaStep attributes the message to the Meta AI bot and can get the account banned -- ' +
                'pass { allowBotAttribution: true } to opt in explicitly',
                { statusCode: 400 })
        }
        logger.warn('sendMetaStep: allowBotAttribution opt-in, message will appear forwarded from the Meta AI bot')

        const Status = WAProto_1.proto.BotProgressIndicatorMetadata.BotPlanningStepMetadata.PlanningStepStatus
        const steps = []
        let description = String(first.description ?? first.title ?? '')
        let text = first.text
        const responseId = crypto_1.randomUUID()
        const estimatedCompletionTime = options.estimatedCompletionTime
        const toStep = (input = {}) => {
            const requestedStatus = typeof input.status === 'string'
                ? Status[input.status.toUpperCase()]
                : input.status
            const status = requestedStatus !== undefined
                ? requestedStatus
                : input.disabled
                    ? Status.FINISHED
                    : Status.EXECUTING

            return {
                statusTitle: String(input.title ?? ''),
                statusBody: String(input.body ?? ''),
                status: status ?? Status.EXECUTING,
                ...(input.reasoning !== undefined ? { isReasoning: Boolean(input.reasoning) } : {}),
                ...(Array.isArray(input.sections) ? {
                    sections: input.sections.map(section => ({
                        sectionTitle: String(section?.title ?? ''),
                        sectionBody: String(section?.body ?? '')
                    }))
                } : {}),
                ...(Array.isArray(input.sources) ? {
                    sourcesMetadata: input.sources.map(source => ({
                        sourceTitle: String(source?.title ?? ''),
                        sourceUrl: String(source?.url ?? '')
                    }))
                } : {})
            }
        }
        const forwardContextInfo = {
            forwardingScore: 1,
            isForwarded: true,
            forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' },
            forwardOrigin: WAProto_1.proto.ContextInfo.ForwardOrigin.META_AI
        }
        const build = () => {
            const responseText = String(text ?? steps[steps.length - 1]?.statusTitle ?? description)
            const unifiedResponse = {
                response_id: responseId,
                sections: [{
                    view_model: {
                        primitive: {
                            text: responseText,
                            __typename: 'GenAIMarkdownTextUXPrimitive'
                        },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                }]
            }

            return {
                messageContextInfo: {
                    deviceListMetadata: {},
                    deviceListMetadataVersion: 2,
                    botMetadata: {
                        botResponseId: responseId,
                        progressIndicatorMetadata: {
                            progressDescription: description,
                            stepsMetadata: steps.map(step => ({ ...step })),
                            ...(estimatedCompletionTime !== undefined
                                ? { estimatedCompletionTime }
                                : {})
                        }
                    }
                },
                botForwardedMessage: {
                    message: {
                        richResponseMessage: {
                            messageType: WAProto_1.proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
                            submessages: [{ messageType: WAProto_1.proto.AIRichResponseSubMessageType.AI_RICH_RESPONSE_TEXT, messageText: responseText }],
                            unifiedResponse: {
                                data: Buffer.from(JSON.stringify(unifiedResponse))
                            },
                            contextInfo: forwardContextInfo
                        }
                    }
                }
            }
        }

        steps.push(toStep(first))
        const sentMessage = await sock.sendMessage(jid, {
            raw: true,
            ...build()
        }, { ...options, quoted: options.quoted })

        const handle = {
            key: sentMessage.key,
            message: sentMessage,
            steps,
            update: async () => {
                const message = {
                    botForwardedMessage: {
                        message: {
                            protocolMessage: {
                                key: sentMessage.key,
                                type: WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                                editedMessage: build(),
                                timestampMs: Date.now()
                            }
                        }
                    }
                }
                const editId = Utils_1.generateMessageID(authState.creds.me?.id, config.sendAs)
                await relayMessage(sentMessage.key.remoteJid || jid, message, {
                    messageId: editId,
                    additionalAttributes: { edit: '1' },
                    participant: options.deviceJid ? { jid: options.deviceJid } : undefined,
                    useCachedGroupMetadata: options.useCachedGroupMetadata,
                    statusJidList: options.statusJidList,
                    additionalNodes: options.additionalNodes,
                    AI: options.ai
                })
                return { key: sentMessage.key, editId, message }
            },
            step: async (next = {}, stepOptions = {}) => {
                if (!next || typeof next !== 'object' || Array.isArray(next)) {
                    throw new boom_1.Boom('sendMetaStep.step argument must be an object', { statusCode: 400 })
                }
                if (!stepOptions || typeof stepOptions !== 'object' || Array.isArray(stepOptions)) {
                    throw new boom_1.Boom('sendMetaStep.step options must be an object', { statusCode: 400 })
                }
                if (stepOptions.keepPrevious !== true) {
                    for (const step of steps) {
                        if (step.status === Status.EXECUTING || step.status === Status.PLANNED) {
                            step.status = Status.FINISHED
                        }
                    }
                }
                steps.push(toStep(next))
                text = next.text
                if (next.description !== undefined) description = String(next.description)
                return handle.update()
            },
            done: async (last) => {
                for (const step of steps) {
                    step.status = Status.FINISHED
                }
                if (typeof last === 'string') {
                    description = last
                } else if (last && typeof last === 'object') {
                    if (last.title !== undefined || last.body !== undefined) {
                        steps.push(toStep({ ...last, status: Status.FINISHED, disabled: true }))
                    }
                    if (last.description) description = String(last.description)
                    text = last.text
                }
                return handle.update()
            }
        }

        handle.finish = handle.done
        return handle
    }

    // Best-effort revoke of already-sent parts of a composite send (16).
    const rollbackSentMessages = async (jid, keys) => {
        for (const key of [...keys].reverse()) {
            try {
                await relayMessage(jid, {
                    protocolMessage: { key, type: WAProto_1.proto.Message.ProtocolMessage.Type.REVOKE }
                }, {
                    messageId: Utils_1.generateMessageID(authState.creds.me?.id, config.sendAs),
                    additionalAttributes: { edit: '7' }
                })
            } catch (error) {
                logger.warn({ err: error?.message }, 'failed to roll back part of a composite send')
            }
        }
    }

    const sendMotionPhoto = async (jid, content, options = {}) => {
        assertJidArg(jid)
        assertObjectArg(options, 'options')
        if (!content || typeof content !== 'object' || content.image == null || content.video == null) {
            throw new boom_1.Boom('motionPhoto requires both image and video media', { statusCode: 400 })
        }

        const presentationOffsetMs = content.presentationOffsetMs ?? 0
        if (!Number.isSafeInteger(presentationOffsetMs) || presentationOffsetMs < 0) {
            throw new boom_1.Boom('motionPhoto.presentationOffsetMs must be a non-negative safe integer', { statusCode: 400 })
        }

        const userJid = authState.creds.me.id
        const pairedMediaType = WAProto_1.proto.ContextInfo.PairedMediaType
        const associationType = WAProto_1.proto.MessageAssociation.AssociationType
        const mediaOptions = {
            logger,
            userJid,
            jid,
            newsletter: WABinary_1.isJidNewsletter(jid),
            upload: sent_uploads_1.shareUploads((encFilePath, uploadOptions) => waUploadToServer(encFilePath, {
                ...uploadOptions,
                newsletter: WABinary_1.isJidNewsletter(jid)
            }), waUploadToServer),
            mediaCache: config.mediaCache,
            options: config.options,
            fetchAgent: config.fetchAgent
        }

        const preparedImage = await Utils_1.prepareWAMessageMedia({
            image: content.image,
            ...(content.caption !== undefined ? { caption: content.caption } : {})
        }, mediaOptions)
        const preparedVideo = await Utils_1.prepareWAMessageMedia({
            video: content.video,
            ...(content.videoCaption !== undefined ? { caption: content.videoCaption } : {})
        }, mediaOptions)

        const imageMessage = preparedImage.imageMessage
        const videoMessage = preparedVideo.videoMessage
        if (!imageMessage || !videoMessage) {
            throw new boom_1.Boom('Could not prepare motion photo image and video media', { statusCode: 500 })
        }

        imageMessage.contextInfo = {
            ...(content.contextInfo || {}),
            pairedMediaType: pairedMediaType.MOTION_PHOTO_PARENT
        }
        videoMessage.contextInfo = {
            ...(videoMessage.contextInfo || {}),
            pairedMediaType: pairedMediaType.MOTION_PHOTO_CHILD
        }
        videoMessage.motionPhotoPresentationOffsetMs = presentationOffsetMs

        const parentMessage = Utils_1.generateWAMessageFromContent(jid, {
            messageContextInfo: {},
            imageMessage
        }, {
            userJid,
            quoted: options.quoted,
            ephemeralExpiration: options.ephemeralExpiration,
            messageId: options.messageId || Utils_1.generateMessageID(userJid, config.sendAs)
        })

        const childMessage = Utils_1.generateWAMessageFromContent(jid, {
            messageContextInfo: {
                messageAssociation: {
                    associationType: associationType.MOTION_PHOTO,
                    parentMessageKey: parentMessage.key
                }
            },
            associatedChildMessage: {
                message: { videoMessage }
            }
        }, {
            userJid,
            ephemeralExpiration: options.ephemeralExpiration,
            messageId: Utils_1.generateMessageID(userJid, config.sendAs)
        })

        const relayOptions = {
            participant: options.deviceJid ? { jid: options.deviceJid } : undefined,
            useCachedGroupMetadata: options.useCachedGroupMetadata,
            statusJidList: options.statusJidList,
            additionalNodes: options.additionalNodes,
            AI: options.ai
        }

        await relayMessage(jid, parentMessage.message, {
            ...relayOptions,
            messageId: parentMessage.key.id,
            awaitServerAck: true
        })
        try {
            await relayMessage(jid, childMessage.message, {
                ...relayOptions,
                messageId: childMessage.key.id,
                awaitServerAck: true
            })
        } catch (error) {
            await rollbackSentMessages(jid, [parentMessage.key])
            throw error
        }
        emitOwnMessage(parentMessage, childMessage)

        return { parent: parentMessage, child: childMessage }
    }

    const sendInstantMedia = async (jid, media, mediaKind, options = {}) => {
        if (typeof jid !== 'string' || !jid.trim()) {
            throw new boom_1.Boom('Instant media requires a target JID', { statusCode: 400 })
        }
        if (media == null) {
            throw new boom_1.Boom(`sendInstant${mediaKind === 'image' ? 'Image' : 'Video'} requires a media source`, { statusCode: 400 })
        }

        const { quoted, caption, mimetype, ...transportOptions } = options
        const fullMsg = await Utils_1.generateWAMessage(jid, {
            [mediaKind]: typeof media === 'string' ? { url: media } : media,
            ...(caption !== undefined ? { caption } : {}),
            ...(mimetype ? { mimetype } : {})
        }, {
            logger,
            userJid: authState.creds.me.id,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: config.options,
            ...transportOptions,
            ...(quoted ? { quoted } : {})
        })

        const standardField = `${mediaKind}Message`
        const instantField = `instant${mediaKind[0].toUpperCase()}${mediaKind.slice(1)}Message`
        const generatedMedia = fullMsg.message?.[standardField]
        if (!generatedMedia) {
            throw new boom_1.Boom(`Unable to generate an encrypted ${mediaKind} message`, { statusCode: 500 })
        }

        const instantContent = { ...fullMsg.message }
        delete instantContent[standardField]
        instantContent[instantField] = generatedMedia
        fullMsg.message = WAProto_1.proto.Message.create(instantContent)

        await relayMessage(jid, fullMsg.message, {
            messageId: fullMsg.key.id,
            useCachedGroupMetadata: transportOptions.useCachedGroupMetadata,
            statusJidList: transportOptions.statusJidList,
            additionalAttributes: transportOptions.additionalAttributes,
            additionalNodes: transportOptions.additionalNodes,
            mediaTypeOverride: `instant_${mediaKind}`
        })

        emitOwnMessage(fullMsg)
        return fullMsg
    }

    // Keeps a scheduled message you sent, so the post notification can show it and it can be unscheduled (#3165)
    const rememberScheduledMessage = async (key, sealed, scheduledTimestamp) => {
        const pending = {
            key: { remoteJid: key.remoteJid, fromMe: true, id: key.id, participant: key.participant },
            encIv: Buffer.from(sealed.encIv).toString('base64'),
            encPayload: Buffer.from(sealed.encPayload).toString('base64'),
            outerMessageSecret: Buffer.from(sealed.messageSecret).toString('base64'),
            revealKey: Buffer.from(sealed.revealKey).toString('base64'),
            scheduledTimestamp
        }
        try {
            await scheduledMessageCache.set(Utils_1.pendingScheduledMessageCacheKey(sealed.revealKeyId), pending, Utils_1.scheduledMessageRetentionSeconds())
            await scheduledMessageCache.set(Utils_1.sentScheduledMessageCacheKey(key.id), sealed.revealKeyId, Utils_1.scheduledMessageRetentionSeconds())
        } catch (error) {
            logger.warn({ err: error?.message }, 'scheduled message sent, but it could not be stored')
        }
    }

    // Cancels a message you scheduled with this socket, before it is posted.
    const unscheduleMessage = async (jid, key) => {
        assertJidArg(jid)
        if (!key?.id) {
            throw new boom_1.Boom('The scheduled message key needs an id', { statusCode: 400 })
        }
        const revealKeyId = await scheduledMessageCache.get(Utils_1.sentScheduledMessageCacheKey(key.id))
        if (!revealKeyId) {
            throw new boom_1.Boom('No scheduled message from this socket has this key', { statusCode: 404 })
        }
        const target = {
            remoteJid: jid,
            fromMe: true,
            id: key.id,
            ...(key.participant ? { participant: key.participant } : {})
        }
        // Wait for the server ack: on rejection the reveal key must stay cached
        // so the message can still be revealed/unscheduled later (17).
        await relayMessage(jid, { protocolMessage: { key: target, type: WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE } }, {
            messageId: Utils_1.generateMessageID(authState.creds.me?.id, config.sendAs),
            additionalAttributes: { edit: '7' },
            additionalNodes: [Utils_1.buildScheduledMessageMetaNode(revealKeyId)],
            awaitServerAck: true
        })
        await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
        await scheduledMessageCache.del(Utils_1.sentScheduledMessageCacheKey(key.id))
        ev.emit('messages.update', [
            { key: target, update: { message: null, messageStubType: WAProto_1.proto.WebMessageInfo.StubType.REVOKE } }
        ])
    }

    const scheduleMessage = async (jid, content, scheduledAt, options = {}) => {
        if (typeof jid !== 'string' || !jid.trim() ||
            !(WABinary_1.isJidGroup(jid) || WABinary_1.isJidUser(jid) || WABinary_1.isLidUser(jid))) {
            throw new boom_1.Boom('Native scheduled messages require a direct-chat or group JID', { statusCode: 400 })
        }
        if (!content || typeof content !== 'object' || Array.isArray(content)) {
            throw new boom_1.Boom('scheduleMessage requires a message content object', { statusCode: 400 })
        }
        const supportedContent = Object.hasOwn(content, 'text') ||
            Object.hasOwn(content, 'image') ||
            Object.hasOwn(content, 'video')
        if (!supportedContent || Object.hasOwn(content, 'album')) {
            throw new boom_1.Boom('Native scheduled messages support a single text, image, or video message', { statusCode: 400 })
        }

        Utils_1.normalizeScheduledTime(scheduledAt)
        const userJid = authState.creds.me.id
        const { secureMetaServiceLabel, ...messageContent } = content
        // F14: caller options merge first; internal fields are forced last
        const fullMsg = await Utils_1.generateWAMessage(jid, messageContent, {
            ...options,
            logger,
            userJid,
            getUrlInfo: text => link_preview_1.getUrlInfo(text, {
                thumbnailWidth: linkPreviewImageThumbnailWidth,
                fetchOpts: { timeout: 3000, ...(axiosOptions || {}), ...(config.fetchAgent ? { agent: config.fetchAgent } : {}) },
                logger,
                uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
            }),
            getProfilePicUrl: profilePictureUrl,
            getCallLink: createCallLink,
            upload: waUploadToServer,
            mediaCache: config.mediaCache,
            options: {
                ...config.options,
                ...(options.allowLocalFiles !== undefined ? { allowLocalFiles: options.allowLocalFiles } : {})
            },
            fetchAgent: config.fetchAgent
        })
        const originalMessage = fullMsg.message
        const schedule = Utils_1.createScheduledMessageEnvelope(fullMsg.message, scheduledAt)
        fullMsg.message = schedule.content
        fullMsg.scheduledMessageMetadata = {
            revealKeyId: schedule.revealKeyId,
            revealKey: schedule.revealKey,
            scheduledTime: String(schedule.scheduledTime)
        }

        const additionalNodes = Array.isArray(options.additionalNodes) ? [...options.additionalNodes] : []
        // No <bot biz_bot> node here: with it the server accepts the stanza but never releases the scheduled message
        // (live-tested 2026-12-11; sendMessage+scheduleAt, which never adds it, works).
        additionalNodes.push(schedule.additionalNode)

        await relayMessage(jid, fullMsg.message, {
            messageId: fullMsg.key.id,
            useCachedGroupMetadata: options.useCachedGroupMetadata,
            addBizAttributes: Boolean(secureMetaServiceLabel),
            statusJidList: options.statusJidList,
            additionalAttributes: options.additionalAttributes,
            additionalNodes,
            sealedContent: originalMessage,
            // Wait for the server ack: a scheduled stanza the server rejects
            // (ack error=400/419) must throw, not resolve as if scheduled.
            awaitServerAck: true
        })
        await rememberScheduledMessage(fullMsg.key, schedule, schedule.scheduledTime)

        emitOwnMessage(fullMsg)
        return fullMsg
    }

    const parseMention = text => {
        if (typeof text !== 'string') {
            throw new TypeError('parseMention requires a string')
        }
        return [...text.matchAll(/@([0-9]{5,20})(?![0-9])/g)]
            .map(([, user]) => `${user}@s.whatsapp.net`)
    }

    const getName = (jid, store = config.store || sock?.store) => {
        if (typeof jid !== 'string' || !jid.trim()) {
            throw new TypeError('getName requires a JID')
        }

        // A custom resolver supplied in the socket config wins over the store-based lookup (e.g. an app that resolves names from
        // its own DB instead of the in-memory store). It may be async; callers await it.
        if (typeof config.getName === 'function') {
            return config.getName(jid, store)
        }

        const normalizedJid = WABinary_1.jidNormalizedUser(jid)
        const lookup = (collection, key) =>
            collection?.get?.(key) || collection?.[key]
        const contact = lookup(store?.contacts, jid) || lookup(store?.contacts, normalizedJid)
        const group = lookup(store?.groupMetadata, jid) || lookup(store?.groupMetadata, normalizedJid)
        const chat = lookup(store?.chats, jid) || lookup(store?.chats, normalizedJid)

        if (WABinary_1.isJidGroup(jid)) {
            return group?.subject || chat?.name || jid
        }

        const ownJid = sock?.user?.id || authState.creds.me?.id
        if (ownJid && normalizedJid === WABinary_1.jidNormalizedUser(ownJid)) {
            return sock?.user?.name || authState.creds.me?.name || contact?.name || jid
        }

        return contact?.name || contact?.notify || contact?.verifiedName || jid
    }

    const react = async (jid, keyOrMessage, emoji, options = {}) => {
        const key = keyOrMessage?.key || keyOrMessage
        if (!key || typeof key !== 'object' || !key.id) {
            throw new TypeError('react requires a message key or a message with a key')
        }
        if (typeof emoji !== 'string') {
            throw new TypeError('react requires an emoji string')
        }
        return sock.sendMessage(jid, {
            react: {
                text: emoji,
                key: { ...key, remoteJid: key.remoteJid || jid }
            }
        }, options)
    }

    // Vote in a poll: votePoll(pollMsg, ['Option A']) — empty list withdraws.
    const votePoll = async (pollMsg, options, sendOptions = {}) => {
        const key = pollMsg?.key || pollMsg
        if (!key || typeof key !== 'object' || !key.id || !key.remoteJid) {
            throw new TypeError('votePoll requires the poll message (or its key with remoteJid and id)')
        }
        const votes = typeof options === 'string' ? [options] : options
        if (!Array.isArray(votes) || votes.some(vote => typeof vote !== 'string')) {
            throw new TypeError('votePoll options must be an option name or an array of option names')
        }
        if (WABinary_1.isJidNewsletter(key.remoteJid)) {
            // Channel votes are server-aggregated, not the encrypted chat
            // pollUpdate this sends; no captured wire form exists yet, so
            // refuse instead of emitting a malformed channel stanza.
            // Sending a quiz to a channel: newsletterSendQuiz / sendMessage
            // with { poll: { pollType: 1, correctAnswer, ... } }.
            throw new TypeError('votePoll/voteQuiz do not support @newsletter polls yet (channel voting wire form unverified)')
        }
        return sock.sendMessage(key.remoteJid, {
            pollUpdate: {
                pollCreationMessageKey: key,
                votes,
                ...(pollMsg?.message ? { pollMessage: pollMsg } : {})
            }
        }, sendOptions)
    }

    // Answer a quiz poll: voteQuiz(quizMsg, 'Yes') — exactly one answer, a quiz vote cannot be withdrawn. Same encrypted
    // pollUpdate as votePoll; the quiz fields (pollType/correctAnswer) live on the creation message.
    const voteQuiz = async (quizMsg, answer, sendOptions = {}) => {
        const answers = typeof answer === 'string' ? [answer] : answer
        if (!Array.isArray(answers) || answers.length !== 1 || typeof answers[0] !== 'string' || !answers[0]) {
            throw new TypeError('voteQuiz requires exactly one answer option name')
        }
        const content = Utils_1.normalizeMessageContent(quizMsg?.message) || quizMsg?.message
        const v4Inner = content?.pollCreationMessageV4?.message
        const poll = content?.pollCreationMessageV6 || content?.pollCreationMessageV5 ||
            content?.pollCreationMessageV3 || content?.pollCreationMessageV2 ||
            content?.pollCreationMessage ||
            v4Inner?.pollCreationMessageV3 || v4Inner?.pollCreationMessageV2 || v4Inner?.pollCreationMessage
        // pollType arrives as 1 from the builder and as 'QUIZ' after a proto decode.
        if (poll && poll.pollType !== 1 && poll.pollType !== 'QUIZ' && !poll.correctAnswer) {
            throw new TypeError('voteQuiz: message is not a quiz poll (no pollType/correctAnswer), use votePoll')
        }
        return votePoll(quizMsg, answers, sendOptions)
    }

    // Post a quiz to a channel: newsletterSendQuiz(channelJid, { name, values, correctAnswer }, options?)
    // Same send as sendMessage(channelJid, { poll: { ..., pollType: 1 } }): the
    // builder wraps it in pollCreationMessageV5, relayMessage sends
    // <message to type="poll"><meta polltype="creation" contenttype="text"/>
    // <plaintext>proto</plaintext></message> and waits for the channel ACK, so
    // the returned message carries key.server_id. options are sendMessage
    // options (messageId, newsletterSubscriberOnly, ...).
    const newsletterSendQuiz = async (jid, quiz, options = {}) => {
        if (!WABinary_1.isJidNewsletter(jid)) {
            throw new TypeError('newsletterSendQuiz requires a @newsletter channel JID')
        }
        if (!quiz || typeof quiz !== 'object' || Array.isArray(quiz)) {
            throw new TypeError('newsletterSendQuiz requires { name, values, correctAnswer }')
        }
        const { name, question, text, values, options: quizOptions, correctAnswer, answer, hideParticipantName, allowAdd, endTime, messageSecret, contextInfo } = quiz
        const quizValues = values ?? quizOptions
        const hasImages = Array.isArray(quizValues) && quizValues.some(value => value && typeof value === 'object' && value.image != null)
        if (hasImages) {
            // Image quiz: values are { name|optionName, image }; photoPoll sends
            // the V5 IMAGE quiz, then one MEDIA_POLL child image per option.
            return sock.sendMessage(jid, {
                photoPoll: {
                    name: name || question || text,
                    values: quizValues.map(value => ({ name: value?.name ?? value?.optionName, image: value?.image })),
                    pollType: 1,
                    correctAnswer: correctAnswer ?? answer,
                    ...(hideParticipantName !== undefined ? { hideParticipantName } : {}),
                    ...(allowAdd !== undefined ? { allowAdd } : {}),
                    ...(endTime !== undefined ? { endTime } : {}),
                    ...(messageSecret !== undefined ? { messageSecret } : {}),
                    ...(contextInfo !== undefined ? { contextInfo } : {})
                }
            }, options)
        }
        return sock.sendMessage(jid, {
            poll: {
                name: name || question || text,
                ...(values ? { values } : { options: quizOptions }),
                pollType: 1,
                correctAnswer: correctAnswer ?? answer,
                ...(hideParticipantName !== undefined ? { hideParticipantName } : {}),
                ...(allowAdd !== undefined ? { allowAdd } : {}),
                ...(endTime !== undefined ? { endTime } : {}),
                ...(messageSecret !== undefined ? { messageSecret } : {}),
                ...(contextInfo !== undefined ? { contextInfo } : {})
            }
        }, options)
    }

    const sendAlbum = async (jid, album, options = {}) => {
        if (!Array.isArray(album) || !album.length) {
            throw new TypeError('sendAlbum requires a non-empty array of image or video items')
        }
        for (const [index, item] of album.entries()) {
            const hasImage = item && typeof item === 'object' && item.image != null
            const hasVideo = item && typeof item === 'object' && item.video != null
            if (Array.isArray(item) || hasImage === hasVideo) {
                throw new TypeError(`Album item ${index + 1} must contain exactly one image or video`)
            }
        }
        return sock.sendMessage(jid, { album }, options)
    }

    // Shared prep for the audio-sticker send: upload sticker + audio,
    // return the prepared stickerMessage with the audio nested inside it.
    const prepareAudioStickerParts = async (sticker, audio, options = {}) => {
        if (!sticker) {
            throw new TypeError('sendAudioSticker requires a sticker buffer or URL')
        }
        if (!audio) {
            throw new TypeError('sendAudioSticker requires audio bytes or an audioMessage object')
        }

        let audioMessage
        if (Buffer.isBuffer(audio)) {
            let opusAudio = audio
            if (!/opus/i.test(options.audioMimetype || '')) {
                opusAudio = await Utils_1.toOpusAudio(audio)
            }
            const preparedAudio = await Utils_1.prepareWAMessageMedia({
                audio: opusAudio,
                ptt: true,
                mimetype: 'audio/ogg; codecs=opus'
            }, { upload: waUploadToServer, fetchAgent: config.fetchAgent, options: config.options })
            audioMessage = preparedAudio.audioMessage
        }
        else if (typeof audio === 'object' && !Array.isArray(audio)) {
            audioMessage = audio
        }
        else {
            throw new TypeError('sendAudioSticker requires audio bytes or an audioMessage object')
        }

        const preparedSticker = await Utils_1.prepareWAMessageMedia(
            { sticker },
            { upload: waUploadToServer, fetchAgent: config.fetchAgent, options: config.options }
        )
        if (!preparedSticker.stickerMessage) {
            throw new boom_1.Boom('Could not prepare sendAudioSticker sticker', { statusCode: 500 })
        }
        if (options.width) preparedSticker.stickerMessage.width = options.width
        if (options.height) preparedSticker.stickerMessage.height = options.height
        if (typeof options.isAnimated !== 'undefined') {
            preparedSticker.stickerMessage.isAnimated = options.isAnimated
        }
        preparedSticker.stickerMessage.audioMessage = audioMessage
        return { preparedSticker, audioMessage }
    }

    // (2026-12-06, bexx 1.0.0): الستيكر الصوتي كيتبعت بلا غلاف — { stickerMessage } مباشرة بدل audioStickerMessage (134)، مع
    // ContextInfo { mediaDomainInfo, experienceIds: [13001] } — الشكل اللي واتساب كيرندر بيه الصوت.
    const transportRelayOptions = (options = {}) => ({
        participant: options.deviceJid ? { jid: options.deviceJid } : options.participant,
        useCachedGroupMetadata: options.useCachedGroupMetadata,
        useUserDevicesCache: options.useUserDevicesCache,
        statusJidList: options.statusJidList,
        additionalNodes: options.additionalNodes,
        additionalAttributes: options.additionalAttributes,
        AI: options.ai,
        awaitServerAck: options.awaitServerAck
    })
    const relayHelperMessage = async (jid, message, messageId, options = {}) => {
        assertJidArg(jid)
        const outgoing = options.ephemeralExpiration && !message.ephemeralMessage
            ? { ephemeralMessage: { message } }
            : message
        const id = await relayMessage(jid, outgoing, { ...transportRelayOptions(options), messageId })
        if (options.emitOwnEvents !== false) {
            const fullMsg = { key: { remoteJid: jid, fromMe: true, id }, message: outgoing, messageTimestamp: Utils_1.unixTimestampSeconds() }
            emitOwnMessage(fullMsg)
        }
        return id
    }

    const sendAudioSticker = async (jid, sticker, audio, options = {}) => {
        assertJidArg(jid)
        assertObjectArg(options, 'options')
        const { preparedSticker } = await prepareAudioStickerParts(sticker, audio, options)
        const stickerMessage = preparedSticker.stickerMessage
        stickerMessage.stickerSentTs = Date.now()
        stickerMessage.contextInfo = {
            ...(stickerMessage.contextInfo || {}),
            mediaDomainInfo: {
                mediaKeyDomain: 1, // MEDIA_KEY_DOMAIN_E2EE
                e2EeMediaKey: stickerMessage.mediaKey
            },
            experienceIds: [13001]
        }
        const fullMsg = Utils_1.generateWAMessageFromContent(jid, {
            stickerMessage,
            messageContextInfo: { messageSecret: crypto_1.randomBytes(32) }
        }, {
            userJid: authState.creds.me.id,
            quoted: options.quoted,
            ephemeralExpiration: options.ephemeralExpiration,
            messageId: options.messageId
        })
        return relayHelperMessage(jid, fullMsg.message, fullMsg.key.id, { ...options, ephemeralExpiration: undefined })
    }

    // Deprecated alias (since 7.7.0, removal not before 8.0.0): use sendAudioSticker. Same function, same shape.
    const sendAudioStickerNaked = sendAudioSticker

    // The bot's anti-call handler calls conn.rejectCall(callId, from); the method did not exist on the socket, so enabling
    // anticall threw TypeError.
    const rejectCall = async (callId, from) => {
        const stanza = {
            tag: 'call',
            attrs: {
                from: authState.creds.me?.id,
                to: from
            },
            content: [
                {
                    tag: 'reject',
                    attrs: {
                        'call-id': callId,
                        'call-creator': from,
                        count: '0'
                    }
                }
            ]
        }
        await query(stanza)
    }

    const endCall = async (callId, from, reason = 'rejected', options = {}) => {
        if (reason && typeof reason === 'object') {
            options = reason
            reason = options.reason
        }
        const creator = options.creator || from
        const stanza = {
            tag: 'call',
            attrs: {
                from: authState.creds.me?.id,
                to: from
            },
            content: [Utils_1.buildTerminateCallNode(callId, creator, {
                reason: options.omitReason ? undefined : reason,
                durationMs: options.durationMs,
                audioDurationMs: options.audioDurationMs
            })]
        }
        const result = await query(stanza)
        if (options.durationMs !== undefined || options.audioDurationMs !== undefined) {
            await reportCallDuration(callId, from, creator, options)
        }
        return result
    }

    // Accept is signaling only; it does not start VoIP audio in this fork.
    const acceptCall = async (callId, to, creator = to, options = {}) => {
        if (creator && typeof creator === 'object') {
            options = creator
            creator = options.creator || to
        }
        return sendCallControl(to, Utils_1.buildAcceptCallNode(callId, creator, options))
    }

    const muteCall = async (callId, to, creator = to, muted = true) => {
        if (typeof creator === 'boolean') {
            muted = creator
            creator = to
        }
        return sendCallControl(to, Utils_1.buildMuteCallNode(callId, creator, muted))
    }

    const reportCallDuration = async (callId, peer, creator = peer, options = {}) => {
        if (creator && typeof creator === 'object') {
            options = creator
            creator = options.creator || peer
        }
        return sendCallControl('@call', Utils_1.buildCallDurationNode(callId, creator, peer, options))
    }

    // In-call control stanzas (capture-derived, meowcaller datasheets): group calls address them to the @call pseudo-JID,
    // 1:1 calls to the peer (LID).
    const sendCallControl = async (to, child, waitAck = true) => {
        const stanza = {
            tag: 'call',
            attrs: { to, id: Utils_1.generateMessageID(authState.creds.me?.id, config.sendAs) },
            content: [child]
        }
        // Voice-chat offers get no ack from @call; waiting on query() hangs.
        if (!waitAck) {
            await sendNode(stanza)
            return stanza
        }
        return query(stanza)
    }

    const raiseHand = async (callId, to, creator, raised = true) => sendCallControl(to, {
        tag: 'user_action',
        attrs: { 'call-id': callId, 'call-creator': creator, action: 'raise_hand' },
        content: [{ tag: 'raise_hand', attrs: { 'raise-hand-state': raised ? '1' : '0' } }]
    })

    const screenShare = async (callId, to, creator, started = true, screenShareId) => sendCallControl(to, {
        tag: 'screen_share',
        attrs: {
            'call-id': callId,
            'call-creator': creator,
            screenshare_state: started ? '1' : '2',
            version: '2',
            ...(screenShareId !== undefined ? { screen_share_id: String(screenShareId) } : {})
        }
    })

    // Group voice chats (experimental, signaling only, no VoIP audio): start/join/wave/leave
    // a drop-in audio room in a group, addressed to @call like other group-call controls.
    // Names follow original Baileys' baileys-voip docs (startVoiceChat/joinVoiceChat/wave/waveAll).
    const voiceChatArgs = (callId, creator, groupJid, options = {}) => {
        if (callId && typeof callId === 'object') {
            options = callId
            callId = options.callId || options.id
            creator = options.creator || options.callCreator
            groupJid = options.groupJid || options.group
        }
        if (groupJid && typeof groupJid === 'object') {
            options = groupJid
            groupJid = options.groupJid || options.group
        }
        if (!callId || !creator) {
            throw new boom_1.Boom('voice chat requires callId and creator', { statusCode: 400 })
        }
        if (groupJid && !WABinary_1.isJidGroup(groupJid)) {
            throw new boom_1.Boom('voice chat groupJid must be a group JID (@g.us)', { statusCode: 400 })
        }
        return { callId, creator, groupJid, options }
    }

    const startVoiceChat = async (groupJid, options = {}) => {
        if (groupJid && typeof groupJid === 'object') {
            options = groupJid
            groupJid = options.groupJid || options.group
        }
        if (!WABinary_1.isJidGroup(groupJid || '')) {
            throw new boom_1.Boom('startVoiceChat requires a group JID (@g.us)', { statusCode: 400 })
        }
        const callId = options.callId || options.id || crypto_1.randomBytes(16).toString('hex').toUpperCase()
        const creator = (options.creator || authState.creds.me?.lid || authState.creds.me?.id || '').replace(/:\d+(?=@)/, '')
        if (!creator) throw new boom_1.Boom('startVoiceChat requires a logged-in account', { statusCode: 401 })
        let phash = options.phash
        if (!phash && !options.targets?.length) {
            const meta = await groupMetadata(groupJid)
            const lids = (meta.participants || []).map(participant => participant.lid || participant.id).filter(Boolean)
            if (!lids.some(jid => jid.replace(/:\d+(?=@)/, '') === String(creator).replace(/:\d+(?=@)/, ''))) lids.push(creator)
            phash = Utils_1.computeVoiceChatPhash(lids)
        }
        const selfDevice = authState.creds.me?.lid || creator
        const participants = options.participants || [{ jid: creator, devices: [selfDevice] }, ...(options.targets || [])]
        const result = await sendCallControl(options.to || `${callId}@call`, Utils_1.buildVoiceChatStartNode(callId, creator, groupJid, { ...options, phash, participants }), true)
        if (result?.attrs?.error) throw new boom_1.Boom(`startVoiceChat rejected: ${result.attrs.error}`, { statusCode: Number(result.attrs.error) || 400 })
        return { callId, creator, groupJid, phash, result }
    }

    const joinVoiceChat = async (callId, creator, groupJid, options) => {
        const args = voiceChatArgs(callId, creator, groupJid, options)
        const result = await sendCallControl(args.options.to || `${args.callId}@call`, Utils_1.buildVoiceChatJoinNode(args.callId, args.creator, args.groupJid, args.options), true)
        return { callId: args.callId, creator: args.creator, groupJid: args.groupJid, result }
    }

    // users omitted/empty = wave the whole group; pass JIDs to wave only those members.
    const waveVoiceChat = async (callId, creator, groupJid, options) => {
        if (Array.isArray(groupJid)) {
            options = { ...(options || {}), users: groupJid }
            groupJid = options.groupJid || options.group
        }
        const args = voiceChatArgs(callId, creator, groupJid, options)
        const users = args.options.users || args.options.toUsers
        let phash = args.options.phash
        if (!users?.length && !phash && args.groupJid) {
            const meta = await groupMetadata(args.groupJid)
            const lids = (meta.participants || []).map(participant => participant.lid || participant.id).filter(Boolean)
            phash = Utils_1.computeVoiceChatPhash(lids)
        }
        const to = users?.length === 1 ? users[0] : `${args.callId}@call`
        const result = await sendCallControl(args.options.to || to, Utils_1.buildVoiceChatWaveNode(args.callId, args.creator, { ...args.options, groupJid: args.groupJid, users, phash }), false)
        return { callId: args.callId, creator: args.creator, groupJid: args.groupJid, users: users?.length ? users : undefined, result }
    }

    const waveAllVoiceChat = async (callId, creator, groupJid, options) => {
        if (groupJid && typeof groupJid === 'object' && !Array.isArray(groupJid)) {
            options = { ...groupJid, users: undefined }
            groupJid = options.groupJid || options.group
        }
        return waveVoiceChat(callId, creator, groupJid, { ...(options || {}), users: undefined })
    }

    const leaveVoiceChat = async (callId, creator, groupJid, options) => {
        const args = voiceChatArgs(callId, creator, groupJid, options)
        const result = await sendCallControl(args.options.to || '@call', Utils_1.buildTerminateCallNode(args.callId, args.creator, {
            reason: args.options.reason,
            durationMs: args.options.durationMs,
            audioDurationMs: args.options.audioDurationMs
        }), false)
        return { callId: args.callId, creator: args.creator, groupJid: args.groupJid, result }
    }

    // WAWebKeyManagementSendKeyRequestApi (#3289). The answer is an APP_STATE_SYNC_KEY_SHARE message; the chats layer asks
    // through this when a collection is blocked on a key we do not have.
    Utils_1.registerAppStateKeyRequester(ev, keyIds => relayMessage(
        WABinary_1.jidNormalizedUser(authState.creds.me.id),
        {
            protocolMessage: {
                type: WAProto_1.proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
                appStateSyncKeyRequest: { keyIds: keyIds.map(id => ({ keyId: Buffer.from(id, 'base64') })) }
            }
        },
        {
            additionalAttributes: { category: 'peer', push_priority: 'high' },
            additionalNodes: [{ tag: 'meta', attrs: { appdata: 'default' } }]
        }
    ))

    // WhatsApp security code (60 digits) + QR payload for a 1:1 chat.
    const getSecurityCode = async (jid) => {
        const peerJid = WABinary_1.jidNormalizedUser(jid)
        if (!peerJid || WABinary_1.isJidGroup(peerJid) || WABinary_1.isJidBroadcast(peerJid) || WABinary_1.isJidNewsletter(peerJid)) {
            throw new boom_1.Boom('getSecurityCode requires a 1:1 user JID', { statusCode: 400 })
        }
        const meJid = WABinary_1.jidNormalizedUser(authState.creds.me.id)
        const resolveLid = async (userJid, known) => known ||
            (WABinary_1.isLidUser(userJid) ? userJid : undefined) ||
            await signalRepository?.lidMapping?.getLIDForPN(userJid).catch(() => undefined)
        const meLid = await resolveLid(meJid, authState.creds.me.lid)
        const peerLid = await resolveLid(peerJid)
        const devices = await getUSyncDevices([meJid, peerJid], false, false)
        // Pre-key bundle queries reject PN device JIDs (bad-request) in the
        // LID era; the same devices answer under their LID JIDs.
        const lidUserOf = (userJid) => WABinary_1.jidDecode(userJid === meJid ? meLid : peerLid)?.user
        const deviceJids = [...new Set(devices.map(d => {
            const owner = d.user === WABinary_1.jidDecode(meJid)?.user ? meJid : peerJid
            const lidUser = lidUserOf(owner)
            return lidUser ? WABinary_1.jidEncode(lidUser, 'lid', d.device) : d.wireJid
        }).filter(Boolean))]
        if (meLid) deviceJids.push(WABinary_1.jidEncode(WABinary_1.jidDecode(meLid).user, 'lid', WABinary_1.jidDecode(authState.creds.me.id)?.device || 0))
        const result = { tag: 'iq', content: [] }
        for (const deviceJid of [...new Set(deviceJids)]) {
            try {
                result.content.push(await query({
                    tag: 'iq',
                    attrs: { xmlns: 'encrypt', type: 'get', to: WABinary_1.S_WHATSAPP_NET },
                    content: [{ tag: 'key', attrs: {}, content: [{ tag: 'user', attrs: { jid: deviceJid } }] }]
                }))
            } catch { /* removed companion device: skip its key */ }
        }
        const identityByDevice = new Map()
        const walk = (node) => {
            if (!node || typeof node !== 'object') return
            if (node.tag === 'user' && node.attrs?.jid && Array.isArray(node.content)) {
                const identity = node.content.find(c => c.tag === 'identity')
                if (identity?.content) identityByDevice.set(node.attrs.jid, Buffer.from(identity.content))
            }
            if (Array.isArray(node.content)) node.content.forEach(walk)
        }
        walk(result)
        const keysFor = (userJid, lidJid) => {
            const users = new Set([WABinary_1.jidDecode(userJid)?.user, WABinary_1.jidDecode(lidJid || '')?.user].filter(Boolean))
            const keys = []
            for (const [deviceJid, key] of identityByDevice) {
                if (users.has(WABinary_1.jidDecode(deviceJid)?.user)) keys.push(key)
            }
            return [...new Map(keys.map(k => [Buffer.from(k).toString('hex'), k])).values()]
        }
        const localKeys = keysFor(meJid, meLid)
        if (authState.creds.signedIdentityKey?.public &&
            !localKeys.some(k => Buffer.from(k).subarray(k.length === 33 ? 1 : 0).equals(Buffer.from(authState.creds.signedIdentityKey.public)))) {
            localKeys.push(Buffer.from(authState.creds.signedIdentityKey.public))
        }
        const remoteKeys = keysFor(peerJid, peerLid)
        if (!localKeys.length || !remoteKeys.length) {
            throw new boom_1.Boom('getSecurityCode: identity keys not returned for one side', { statusCode: 404, data: { local: localKeys.length, remote: remoteKeys.length } })
        }
        const identityOf = async (userJid, knownLid, username) => {
            const decoded = WABinary_1.jidDecode(userJid)
            const isLid = decoded.server === 'lid' || decoded.server === 'hosted.lid'
            let lid = knownLid || (isLid ? userJid : undefined)
            if (!lid && signalRepository?.lidMapping?.getLIDForPN) {
                lid = await signalRepository.lidMapping.getLIDForPN(userJid).catch(() => undefined) || undefined
            }
            return {
                identifier: isLid ? userJid : decoded.user,
                identityKeys: userJid === meJid ? localKeys : remoteKeys,
                lid,
                username
            }
        }
        const local = await identityOf(meJid, meLid, authState.creds.me.username)
        const remote = await identityOf(peerJid, peerLid)
        return {
            jid: peerJid,
            ...Utils_1.computeSecurityCode(local, remote),
            localDeviceCount: localKeys.length,
            remoteDeviceCount: remoteKeys.length
        }
    }

    sock = {
        ...baseSock,
        end,
        destroy: end,
        rejectCall,
        endCall,
        acceptCall,
        muteCall,
        reportCallDuration,
        raiseHand,
        screenShare,
        startVoiceChat,
        joinVoiceChat,
        waveVoiceChat,
        waveAllVoiceChat,
        leaveVoiceChat,
        getPrivacyTokens,
        issueTcTokenIfNeeded: (jid, options) => issueTcTokenIfNeeded(
            { authState, signalRepository, getPrivacyTokens, user: authState.creds.me, serverProps: baseSock.serverProps }, jid, logger, options),
        assertSessions,
        relayMessage,
        forgetGroupSenderKey,
        sendReceipt,
        sendReceipts,
        readMessages,
        markPlayed,
        profilePictureUrl,
        getUSyncDevices,
        userDevicesCache,
        deviceLookups,
        refreshMediaConn,
        waUploadToServer,
        uploadGroupHistory,
        sendGroupHistory,
        sendGroupHistoryToMembers,
        react,
        votePoll,
        sendPollVote: votePoll,
        voteQuiz,
        sendQuizVote: voteQuiz,
        newsletterSendQuiz,
        sendNewsletterQuiz: newsletterSendQuiz,
        getSecurityCode,
        parseMention,
        getName,
        sendAlbum,
        sendAudioSticker,
        sendAudioStickerNaked,
        messageSecurityStore,
        
        setChatTheme: (jid, theme, options = {}) =>
            Utils_1.setChatTheme(sock, jid, theme, { ...options, logger, mediaOptions: config.options }),
        setChatBubbles: (jid, colorSchemeId, options = {}) =>
            Utils_1.setChatBubbles(sock, jid, colorSchemeId, { ...options, logger }),
        setChatWallpaper: (jid, image, options = {}) =>
            Utils_1.setChatWallpaper(sock, jid, image, { ...options, logger, mediaOptions: config.options }),
        uploadChatWallpaper: (image, options = {}) =>
            Utils_1.uploadChatWallpaper(sock, image, { ...options, logger, mediaOptions: config.options }),
        getChatThemeChange: (message, options = {}) =>
            Utils_1.getChatThemeChange(message, { meId: authState.creds.me?.id, ...options }),
        getEphemeralGroup,
        fetchPrivacySettings,
        messageRetryManager,
        createParticipantNodes,
        sendPeerDataOperationMessage,
        updateMemberLabel,
        addAdminTag,
        setAdvancedChatPrivacy,
        getAdvancedChatPrivacy,
        // aliases matching the proto/server naming
        setLimitSharing: setAdvancedChatPrivacy,
        getLimitSharing: getAdvancedChatPrivacy,
        // F15: bounded wait, full-key match, listener always removed.
        // options.timeoutMs (default 60s; 0 waits forever, explicitly).
        updateMediaMessage: async (message, options = {}) => {
            const content = Utils_1.assertMediaContent(message.message)
            const mediaKey = content.mediaKey
            if (content.directPath) {
                // the server no longer has the file, so the next message with it must upload it again (#3484)
                sent_uploads_1.getSentUploads(waUploadToServer)?.forget(content.directPath)
            }
            const meId = authState.creds.me.id
            const node = await Utils_1.encryptMediaRetryRequest(message.key, mediaKey, meId)
            const timeoutMs = options.timeoutMs === undefined ? 60000 : options.timeoutMs
            if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
                throw new boom_1.Boom('updateMediaMessage timeoutMs must be a non-negative number', { statusCode: 400 })
            }
            // same id in another chat is a different message: match the chat too (either addressing form), and the participant when
            // both sides carry one
            const chatForms = new Set(
                [message.key.remoteJid, message.key.remoteJidAlt]
                    .filter(Boolean)
                    .map(jid => WABinary_1.jidNormalizedUser(jid))
            )
            const participantForms = new Set(
                [message.key.participant, message.key.participantAlt]
                    .filter(Boolean)
                    .map(jid => WABinary_1.jidNormalizedUser(jid))
            )
            const matches = (key) => key?.id === message.key.id
                && !!key.remoteJid
                && chatForms.has(WABinary_1.jidNormalizedUser(key.remoteJid))
                && (!participantForms.size || !key.participant
                    || participantForms.has(WABinary_1.jidNormalizedUser(key.participant)))
            let listener
            let closeListener
            let timer
            const waitForUpdate = new Promise((resolve, reject) => {
                listener = async (update) => {
                    const result = (update || []).find(c => matches(c.key))
                    if (!result) {
                        return
                    }
                    if (result.error) {
                        reject(result.error)
                        return
                    }
                    try {
                        const media = await Utils_1.decryptMediaRetryData(result.media, mediaKey, result.key.id)
                        if (media.result !== WAProto_1.proto.MediaRetryNotification.ResultType.SUCCESS) {
                            const resultStr = WAProto_1.proto.MediaRetryNotification.ResultType[media.result]
                            throw new boom_1.Boom(`Media re-upload failed by device (${resultStr})`, { data: media, statusCode: Utils_1.getStatusCodeForMediaRetry(media.result) || 404 })
                        }
                        content.directPath = media.directPath
                        content.url = Utils_1.getUrlFromDirectPath(content.directPath)
                        logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful')
                        resolve()
                    } catch (err) {
                        reject(err)
                    }
                }
                closeListener = (update) => {
                    if (update?.connection === 'close') {
                        reject(update.lastDisconnect?.error
                            || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                    }
                }
                ev.on('messages.media-update', listener)
                ev.on('connection.update', closeListener)
                if (timeoutMs > 0) {
                    timer = setTimeout(() => reject(new boom_1.Boom(
                        `Timed out waiting for media re-upload of ${message.key.id}`,
                        { statusCode: 408 }
                    )), timeoutMs)
                    timer.unref?.()
                }
            })
            // sendNode failure must not leave the waiter (and its
            // listener) hanging until the timeout
            waitForUpdate.catch(() => { })
            try {
                await sendNode(node)
                await waitForUpdate
            } finally {
                if (timer) {
                    clearTimeout(timer)
                }
                ev.off('messages.media-update', listener)
                ev.off('connection.update', closeListener)
            }
            ev.emit('messages.update', [
                { key: message.key, update: { message: message.message } }
            ])
            return message
        },
        sendStatusMentions: async (content, jids = [], statusJidList = null) => {
            assertObjectArg(content, 'content')
            if (!Array.isArray(jids)) {
                throw new boom_1.Boom('sendStatusMentions requires an array of mentioned JIDs', { statusCode: 400 })
            }
            if (statusJidList !== null && statusJidList !== undefined && !Array.isArray(statusJidList)) {
                throw new boom_1.Boom('statusJidList must be an array', { statusCode: 400 })
            }
            // Same rules as sendMessage statusMentions: PN, LID and group targets,
            // capped; a LID user is a user, not a group (15).
            const targets = [...new Set(jids.map(jid => typeof jid === 'string' ? WABinary_1.jidNormalizedUser(jid) : jid))]
            const invalid = targets.filter(target => !WABinary_1.isJidGroup(target) && !WABinary_1.isPnUser(target) && !WABinary_1.isLidUser(target))
            if (invalid.length) {
                throw new boom_1.Boom('Status mentions must be user or group JIDs', { statusCode: 400 })
            }
            if (targets.length > Utils_1.MAX_STATUS_MENTIONS) {
                throw new boom_1.Boom(`A status can mention at most ${Utils_1.MAX_STATUS_MENTIONS} users or groups`, { statusCode: 400 })
            }
            const userJid = WABinary_1.jidNormalizedUser(authState.creds.me.id)
            const mentionedUsers = new Set([userJid])
            for (const id of targets) {
                if (WABinary_1.isJidGroup(id)) {
                    try {
                        const metadata = (cachedGroupMetadata ? await cachedGroupMetadata(id) : undefined) || await groupMetadata(id)
                        const participants = await normalizeGroupParticipants(metadata.participants, metadata.addressingMode)
                        participants.forEach(jid => mentionedUsers.add(WABinary_1.jidNormalizedUser(jid)))
                    } catch (error) {
                        logger.error({ err: error?.message }, 'Error getting metadata for mentioned group')
                    }
                } else {
                    mentionedUsers.add(id)
                }
            }
            const uniqueUsers = statusJidList == null
                ? Array.from(mentionedUsers)
                : Array.from(new Set([userJid, ...statusJidList.map(jid => WABinary_1.jidNormalizedUser(jid))]))
            const getRandomHexColor = () => "#" + Math.floor(Math.random() * 16777215).toString(16).padStart(6, "0")

            const isMedia = content.image || content.video || content.audio
            const isAudio = !!content.audio

            const messageContent = { ...content }

            if (isMedia && !isAudio) {
                if (messageContent.text) {
                    messageContent.caption = messageContent.text

                    delete messageContent.text
                }

                delete messageContent.ptt
                delete messageContent.font
                delete messageContent.backgroundColor
                delete messageContent.textColor
            }

            if (isAudio) {
                delete messageContent.text
                delete messageContent.caption
                delete messageContent.font
                delete messageContent.textColor
            }

            const font = !isMedia ? (content.font || Math.floor(Math.random() * 9)) : undefined
            const textColor = !isMedia ? (content.textColor || getRandomHexColor()) : undefined
            const backgroundColor = (!isMedia || isAudio) ? (content.backgroundColor || getRandomHexColor()) : undefined
            const ptt = isAudio ? (typeof content.ptt === 'boolean' ? content.ptt : true) : undefined

            let msg
            let mediaHandle
            try {
                msg = await Utils_1.generateWAMessage(WABinary_1.STORIES_JID, messageContent, {
                    logger,
                    userJid,
                    getUrlInfo: text => link_preview_1.getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: { timeout: 3000, ...axiosOptions || {}, ...(config.fetchAgent ? { agent: config.fetchAgent } : {}) },
                        logger,
                        uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
                    }),
                    upload: sent_uploads_1.shareUploads(async (encFilePath, opts) => {
                        const up = await waUploadToServer(encFilePath, { ...opts })
                        mediaHandle = up.handle
                        return up
                    }, waUploadToServer),
                    mediaCache: config.mediaCache,
                    options: config.options,
                    font,
                    textColor,
                    backgroundColor,
                    ptt
                })
            } catch (error) {
                logger.error({ err: error?.message }, 'Error generating status message')
                throw error
            }

            await relayMessage(WABinary_1.STORIES_JID, msg.message, {
                messageId: msg.key.id,
                statusJidList: uniqueUsers,
                additionalNodes: [
                    {
                        tag: 'meta',
                        attrs: {},
                        content: [
                            {
                                tag: 'mentioned_users',
                                attrs: {},
                                content: targets.map(jid => ({
                                    tag: 'to',
                                    attrs: { jid: WABinary_1.jidNormalizedUser(jid) }
                                }))
                            }]
                    }]
            })

            await sendStatusMentionNotices(msg.key, targets)

            return msg
        },
        sendMenuButtonCard: async (jid, content, options = {}) => {
            if (!content || typeof content !== 'object' || Array.isArray(content)) {
                throw new boom_1.Boom('sendMenuButtonCard requires an options object', { statusCode: 400 })
            }
            if (typeof content.title !== 'string' || !content.title.trim()) {
                throw new boom_1.Boom('sendMenuButtonCard requires a non-empty title', { statusCode: 400 })
            }
            if (content.image == null || !Array.isArray(content.buttons) || !content.buttons.length) {
                throw new boom_1.Boom('sendMenuButtonCard requires an image and at least one button', { statusCode: 400 })
            }
            const nativeFlow = content.buttons.map((button, index) => {
                if (!button || typeof button.id !== 'string' || !button.id ||
                    typeof button.text !== 'string' || !button.text) {
                    throw new boom_1.Boom(`sendMenuButtonCard button ${index + 1} requires text and id`, { statusCode: 400 })
                }
                return {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                        display_text: button.text,
                        id: button.id
                    })
                }
            })
            const preparedImage = await Utils_1.prepareWAMessageMedia({ image: content.image }, {
                logger,
                userJid: authState.creds.me?.id,
                jid,
                upload: sent_uploads_1.shareUploads((encFilePath, uploadOptions) => waUploadToServer(encFilePath, {
                    ...uploadOptions,
                    newsletter: WABinary_1.isJidNewsletter(jid)
                }), waUploadToServer),
                mediaCache: config.mediaCache,
                options: config.options,
                fetchAgent: config.fetchAgent
            })
            if (!preparedImage.imageMessage) {
                throw new boom_1.Boom('Could not prepare sendMenuButtonCard image', { statusCode: 500 })
            }
            return sock.sendMessage(jid, {
                interactiveMessage: {
                    body: { text: content.text || content.title },
                    header: {
                        title: content.title,
                        subtitle: content.subtitle,
                        hasMediaAttachment: true,
                        imageMessage: preparedImage.imageMessage
                    },
                    ...(content.footer ? { footer: { text: content.footer } } : {}),
                    nativeFlowMessage: {
                        buttons: nativeFlow,
                        messageParamsJson: '{}'
                    }
                }
            }, options)
        },
        sendMarkdownQuote: async (jid, content = {}, options = {}) => {
            const text = typeof content === 'string' ? content : content?.text
            if (typeof text !== 'string' || !text.trim()) {
                throw new boom_1.Boom('sendMarkdownQuote requires non-empty text', { statusCode: 400 })
            }
            const quoted = content && typeof content === 'object' ? content.quoted || options.quoted : options.quoted
            const { quoted: _quoted, ...sendOptions } = options
            return sock.sendMarkdown(jid, text, quoted, sendOptions)
        },
        sendTable: async (jid, headers, rows, quoted = null, options = {}) => {
            if (!Array.isArray(headers) || !headers.length || !Array.isArray(rows) || !rows.length) throw new boom_1.Boom('sendTable requires headers and rows', { statusCode: 400 })
            const title = typeof options.title === 'string' ? options.title.trim() : ""
            const { message, messageId } = message_composer_1.generateTableContent(title, headers, rows, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendList: async (jid, list, quoted = null, options = {}) => {
            if (!Array.isArray(list) || !list.length) throw new boom_1.Boom('sendList requires a non-empty list', { statusCode: 400 })
            const title = typeof options.title === 'string' ? options.title.trim() : ""
            const { message, messageId } = message_composer_1.generateListContent(title, list, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendCode: async (jid, code, quoted, options = {}) => {
            if (typeof code !== 'string' || !code.trim()) throw new boom_1.Boom('sendCode requires code text', { statusCode: 400 })
            const { message, messageId } = message_composer_1.generateCodeBlockContent(code, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendMarkdown: async (jid, text, quoted, options = {}) => {
            if (typeof text !== 'string' || !text.trim()) throw new boom_1.Boom('sendMarkdown requires text', { statusCode: 400 })
            const { message, messageId } = message_composer_1.generateMarkdownContent(text, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendEquation: async (jid, equation, quoted = null, options = {}) => {
            const equationOptions = equation && typeof equation === 'object' && !Array.isArray(equation)
                ? equation
                : {}
            const formulas = []
            if (Array.isArray(equation)) {
                equation.forEach(e => {
                    if (typeof e === 'string') formulas.push(e)
                    else if (e && e.latexExpression) formulas.push(e.latexExpression)
                })
            } else if (typeof equation === 'string') {
                formulas.push(equation)
            } else if (equationOptions) {
                if (equationOptions.formula) {
                    formulas.push(equationOptions.formula)
                } else if (equationOptions.latex) {
                    formulas.push(equationOptions.latex)
                } else if (equationOptions.expressions && Array.isArray(equationOptions.expressions)) {
                    equationOptions.expressions.forEach(e => {
                        if (typeof e === 'string') formulas.push(e)
                        else if (e && e.latexExpression) formulas.push(e.latexExpression)
                    })
                } else if (equationOptions.text) {
                    formulas.push(equationOptions.text)
                }
            }

            if (formulas.length === 0) {
                throw new boom_1.Boom('sendEquation requires an equation', { statusCode: 400 })
            }

            const renderFn = message_composer_1.renderLatexToPng

            const uploadToWA = (async (buffer) => message_composer_1.uploadUnencryptedToWA(buffer, waUploadToServer))

            const safeRender = async (expr) => {
                const res = await renderFn(expr)
                if (Buffer.isBuffer(res)) {
                    return { buffer: res, width: 1200, height: 600 }
                } else if (res && Buffer.isBuffer(res.buffer)) {
                    return res
                } else {
                    throw new Error("renderLatexToPng must return a Buffer or an object containing a buffer")
                }
            }

            const safeUpload = async (buffer, type) => {
                const res = await uploadToWA(buffer, type)
                if (typeof res === 'string') {
                    return { url: res }
                } else {
                    return res
                }
            }

            const composerOptions = {
                text: typeof options.text === 'string' ? options.text : '',
                headerText: typeof options.headerText === 'string' ? options.headerText : equationOptions.headerText,
                footer: typeof options.footer === 'string' ? options.footer : equationOptions.footer,
                expressions: formulas.map(formula => ({ latexExpression: formula }))
            }

            const { message, messageId } = await message_composer_1.generateLatexInlineImageContent(quoted, composerOptions, safeUpload, safeRender)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendHtml: async (jid, html, quoted = null, additionalOptions = {}) => {
            let opts
            if (typeof html === 'string') {
                opts = { ...additionalOptions }
            } else if (html && typeof html === 'object') {
                html = html.html || ''
                opts = { ...additionalOptions }
            } else {
                throw new Error('[sendRichHtml] options or html content must be provided')
            }

            return rich_message_utils_1.sendRichHtml(
                relayMessage,
                jid,
                { ...opts, html },
                quoted,
                additionalOptions
            )
        },
        sendRichMessage: async (jid, submessages, quoted, options = {}) => {
            const { message, messageId } = message_composer_1.generateRichMessageContent(submessages, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendRichAIResponse: async (jid, content, quoted = null, options = {}) => {
            const { message, messageId } = message_composer_1.generateRichAIResponseContent(content, quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendRichMediaMessage: async (jid, content = {}, options = {}) => {
            if (!content || typeof content !== 'object' || Array.isArray(content)) {
                throw new TypeError('sendRichMediaMessage requires a media options object')
            }
            const tabs = Array.isArray(content.tabs) ? content.tabs : []
            const media = Array.isArray(content.media) ? content.media : content.media ? [content.media] : []
            const items = [...tabs, ...media].map((item, index) => {
                if (typeof item === 'string') {
                    return { reelItem: { title: `Item ${index + 1}`, thumbnailUrl: item } }
                }
                if (!item || typeof item !== 'object' || Array.isArray(item)) {
                    throw new TypeError(`sendRichMediaMessage item ${index + 1} must be an object or URL`)
                }
                const reelItem = item.reelItem || item
                const isVideo = reelItem.type === 'video' || reelItem.video === true ||
                    Boolean(reelItem.videoUrl)
                return {
                    reelItem: {
                        ...reelItem,
                        ...(reelItem.title ? { title: String(reelItem.title) } : {}),
                        ...(reelItem.profileIconUrl ? { profileIconUrl: String(reelItem.profileIconUrl) } : {}),
                        ...(reelItem.thumbnailUrl || reelItem.thumbnail || !isVideo && reelItem.url
                            ? { thumbnailUrl: String(reelItem.thumbnailUrl || reelItem.thumbnail || reelItem.url) }
                            : {}),
                        ...(reelItem.videoUrl || isVideo && reelItem.url
                            ? { videoUrl: String(reelItem.videoUrl || reelItem.url) }
                            : {})
                    }
                }
            })
            if (!items.length) {
                throw new TypeError('sendRichMediaMessage requires tabs or media items')
            }
            const { message, messageId } = message_composer_1.generateRichAIResponseContent({
                sections: [
                    ...(Array.isArray(content.sections) ? content.sections : []),
                    { type: 'contentItems', value: { itemsMetadata: items, contentType: 1 } }
                ]
            }, options.quoted, options)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        captureUnifiedResponse: message_composer_1.captureUnifiedResponse,
        getFile: Utils_1.getFile,
        sendFile: async (jid, pathSource, filename = '', caption = '', quoted = null, ptt = false, options = {}) => {
            assertJidArg(jid)
            if (pathSource == null) throw new boom_1.Boom('sendFile requires a file source', { statusCode: 400 })
            assertObjectArg(options, 'options')
            // sendFile is the explicit file API (like { path }): the caller named this source, so local paths are allowed here.
            const fileInfo = await Utils_1.getFile(pathSource, true, { allowLocalFiles: true })
            const { asSticker, asDocument, asImage, mimetype: requestedMimeType, ...sendOptions } = options
            delete sendOptions.asVideo
            delete sendOptions.asLocation
            const mimeType = requestedMimeType || fileInfo.mime
            let messageType

            if ((mimeType === 'image/webp' && !asImage) || (mimeType.startsWith('image/') && asSticker)) {
                messageType = 'sticker'
            } else if (mimeType.startsWith('image/')) {
                messageType = 'image'
            } else if (mimeType.startsWith('video/')) {
                messageType = 'video'
            } else if (mimeType.startsWith('audio/')) {
                messageType = 'audio'
            } else {
                messageType = 'document'
            }

            if (asDocument) messageType = 'document'

            const resolvedFileName = filename || (fileInfo.filename ? path_1.basename(fileInfo.filename) : 'file')
            const message = {
                ...sendOptions,
                caption,
                ...(messageType === 'audio' ? { ptt } : {}),
                [messageType]: { path: fileInfo.filename },
                mimetype: messageType === 'audio' ? (requestedMimeType || 'audio/mpeg; codecs=opus') : mimeType,
                fileName: resolvedFileName
            }
            const sendMessageOptions = { ...sendOptions, messageId: sendOptions.messageId || Utils_1.generateMessageID(authState.creds.me?.id, config.sendAs), ...(quoted ? { quoted } : {}) }

            try {
                try {
                    return await sock.sendMessage(jid, message, sendMessageOptions)
                } catch (error) {
                    // Only retry failures that happen before/at media preparation.
                    const statusCode = error?.output?.statusCode || error?.statusCode
                    const retryable = ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code) ||
                        /upload|no such file|failed to fetch|media.*(prepare|download)/i.test(error?.message || '')
                    if (!retryable || (statusCode && statusCode >= 400 && statusCode < 500)) {
                        throw error
                    }
                    logger.warn({ err: error?.message }, 'Error sending media by file path; retrying with buffer')
                    return await sock.sendMessage(jid, { ...message, [messageType]: fileInfo.data }, sendMessageOptions)
                }
            } finally {
                await fileInfo.deleteFile()
            }
        },
        reply: async (jid, text = '', quoted = null, options = {}) => {
            if (Buffer.isBuffer(text)) {
                return await sock.sendFile(jid, text, options.fileName || 'file', options.caption || '', quoted, false, options)
            }

            return await sock.sendMessage(jid, { ...options, text }, { ...options, ...(quoted ? { quoted } : {}) })
        },
        forward: async (jid, message, forwardingScore = false, options = {}) => {
            assertJidArg(jid)
            assertObjectArg(message, 'message')
            assertObjectArg(options, 'options')
            const { readViewOnce, ...generationOptions } = options
            let sourceMessage = message
            let messageType

            const innerMessage = message?.message?.ephemeralMessage?.message || message?.message
            const viewOnceWrapper = innerMessage?.viewOnceMessage || innerMessage?.viewOnceMessageV2 || innerMessage?.viewOnceMessageV2Extension
            if (readViewOnce && viewOnceWrapper?.message) {
                const viewOnceContent = JSON.parse(JSON.stringify(viewOnceWrapper.message))
                messageType = Object.keys(viewOnceContent)[0]
                if (!messageType) return
                if (viewOnceContent[messageType] && typeof viewOnceContent[messageType] === 'object') {
                    delete viewOnceContent[messageType].viewOnce
                }
                sourceMessage = { ...message, message: WAProto_1.proto.Message.fromObject(viewOnceContent) }
                if (sourceMessage.message[messageType]) {
                    sourceMessage.message[messageType].contextInfo = viewOnceWrapper.contextInfo || sourceMessage.message[messageType].contextInfo || {}
                }
            }

            messageType = Object.keys(sourceMessage.message || {})[0]
            if (!messageType) return

            const forwardedContent = Utils_1.generateForwardMessageContent(sourceMessage, !!forwardingScore)
            const contentType = Object.keys(forwardedContent)[0]
            if (!contentType || !forwardedContent[contentType]) return

            if (!forwardedContent[contentType].contextInfo) forwardedContent[contentType].contextInfo = {}
            if (typeof forwardingScore === 'number' && forwardingScore > 1) {
                forwardedContent[contentType].contextInfo.forwardingScore =
                    (forwardedContent[contentType].contextInfo.forwardingScore || 0) + forwardingScore
                forwardedContent[contentType].contextInfo.isForwarded = true
            }
            forwardedContent[contentType].contextInfo = {
                ...(sourceMessage.message[messageType]?.contextInfo || {}),
                ...forwardedContent[contentType].contextInfo
            }

            const forwardedMessage = Utils_1.generateWAMessageFromContent(jid, forwardedContent, {
                ...generationOptions,
                userJid: sock?.user?.id || authState.creds.me?.id
            })
            await sock.relayMessage(jid, forwardedMessage.message, {
                ...generationOptions,
                messageId: forwardedMessage.key.id
            })
            return forwardedMessage
        },
        fakeReply: async (jid, fakeText = '', text = '',  fakeJid, fakeGroupJid, options = {}) => {
            let quotedMessage = null;
            if (Buffer.isBuffer(fakeText)) {
                const fileInfo = await sock.getFile(fakeText)
                if (fileInfo.mime.startsWith('image/')) {
                    const { buffer: jpegThumbnail } = await Utils_1.extractImageThumb(fileInfo.data, 32)
                    quotedMessage = {
                        imageMessage: {
                            mimetype: fileInfo.mime,
                            jpegThumbnail
                        }
                    }
                }
            }

            return await sock.reply(jid, text, {
                key: {
                    fromMe: WABinary_1.areJidsSameAccount(fakeJid, sock?.user?.id),
                    participant: WABinary_1.isJidGroup(jid) ? fakeJid : null,
                    remoteJid: jid,
                    id: `A68E-${crypto_1.randomBytes(8).toString('hex').toUpperCase()}`
                },
                message: quotedMessage || { conversation: fakeText }
            }, options)
        },
        downloadM: async (message, type, saveToFile) => {
            if (!message || !(message.url || message.directPath)) return Buffer.alloc(0)
            const stream = await Utils_1.downloadContentFromMessage(message, type)
            if (typeof saveToFile === 'string') {
                // F22: stream to a 0600 tmp file in the target directory and rename -- the old code buffered the whole download in
                // memory, then wrote with umask permissions following any planted symlink at the target path.
                const fs = require('fs')
                const path = require('path')
                const existing = await fs.promises.lstat(saveToFile).catch(() => null)
                if (existing?.isSymbolicLink()) {
                    stream.destroy?.()
                    throw new boom_1.Boom(`Refusing to write download through symlink ${saveToFile}`, { statusCode: 400 })
                }
                const tmpPath = path.join(
                    path.dirname(path.resolve(saveToFile)),
                    `.download-${process.pid}-${crypto_1.randomBytes(8).toString('hex')}.tmp`)
                try {
                    const out = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 })
                    await require('stream/promises').pipeline(stream, out)
                    await fs.promises.rename(tmpPath, saveToFile)
                }
                catch (error) {
                    await fs.promises.unlink(tmpPath).catch(() => {})
                    throw error
                }
                return saveToFile
            }
            const buffer = await Utils_1.toBuffer(stream)
            if (!saveToFile) return buffer
            const { filename, deleteFile } = await sock.getFile(buffer, true)
            // Temp files are cleaned up after an hour instead of leaking for
            // the life of the process; pass a path string to keep the file.
            const cleanup = setTimeout(() => { void deleteFile().catch(() => {}) }, 60 * 60 * 1000)
            cleanup.unref?.()
            return filename
        },
        sendUnifiedResponse: async (jid, quoted, captured, options = {}) => {
            const { message, messageId } = message_composer_1.generateUnifiedResponseContent(quoted, captured)
            await relayHelperMessage(jid, message, messageId, options)
            return { message, messageId }
        },
        sendMetaStep,
        sendInstantImage: async (jid, image, options = {}) => sendInstantMedia(jid, image, 'image', options),
        sendInstantVideo: async (jid, video, options = {}) => sendInstantMedia(jid, video, 'video', options),
        sendVpcRequest: async (jid, content, options = {}) => {
            if (typeof jid !== 'string' || !jid.trim()) {
                throw new boom_1.Boom('sendVpcRequest requires a target JID', { statusCode: 400 })
            }
            return sock.sendMessage(jid, { vpcRequest: content }, options)
        },
        sendPaymentDetails: async (jid, content, options = {}) => {
            if (typeof jid !== 'string' || !jid.trim()) {
                throw new boom_1.Boom('sendPaymentDetails requires a target JID', { statusCode: 400 })
            }
            return sock.sendMessage(jid, { paymentDetails: content }, options)
        },
        sendGroupRootKeyRequest: async (jid, content, options = {}) => {
            if (typeof jid !== 'string' || !jid.trim()) {
                throw new boom_1.Boom('sendGroupRootKeyRequest requires a target JID', { statusCode: 400 })
            }
            if (!WABinary_1.isJidGroup(jid)) {
                throw new boom_1.Boom('sendGroupRootKeyRequest requires a group JID', { statusCode: 400 })
            }
            return sock.sendMessage(jid, { groupRootKeyRequest: content }, options)
        },
        sendCarousel: async (jid, cards, options = {}) => {
            if (typeof jid !== 'string' || !jid.trim()) {
                throw new boom_1.Boom('sendCarousel requires a target JID', { statusCode: 400 })
            }
            if (!Array.isArray(cards) || !cards.length || cards.length > 10) {
                throw new boom_1.Boom('sendCarousel requires between 1 and 10 cards', { statusCode: 400 })
            }
            const { text, footer, ...sendOptions } = options
            return sock.sendMessage(jid, { cards, ...(text !== undefined ? { text } : {}), ...(footer !== undefined ? { footer } : {}) }, sendOptions)
        },
        // Shortcut for sendMessage(jid, { interactive: { body, form } }).
        // form: { body?, footer?, button?, steps: [{ type: 'choice'|'text', ... }] }
        sendForm: async (jid, form, options = {}) => {
            if (typeof jid !== 'string' || !jid.trim()) {
                throw new boom_1.Boom('sendForm requires a target JID', { statusCode: 400 })
            }
            if (!form || typeof form !== 'object' || !Array.isArray(form.steps) || !form.steps.length) {
                throw new boom_1.Boom('sendForm requires form.steps (1-3 steps)', { statusCode: 400 })
            }
            const { body, footer, ...rest } = form
            return sock.sendMessage(jid, {
                interactive: {
                    ...(body !== undefined ? { body } : {}),
                    ...(footer !== undefined ? { footer } : {}),
                    form: rest
                }
            }, options)
        },
        scheduleMessage,
        unscheduleMessage,
        sendMessage: async (jid, content, options = {}) => {
            let targetJid = jid
            if (typeof jid === 'object' && jid !== null && 'type' in jid) {
                if (jid.type === 'username') {
                    const resolution = await (sock?.resolveUsername || resolveUsername)(jid.username)
                    if (!resolution || (!resolution.lid && !resolution.pn && !resolution.jid)) {
                        throw new Types_1.UsernameNotFoundError(jid.username)
                    }
                    targetJid = resolution.lid || resolution.pn || resolution.jid
                } else if (jid.type === 'jid') {
                    targetJid = jid.jid
                } else {
                    throw new Types_1.UsernameInvalidError(String(jid), 'Invalid target object type')
                }
            } else if (typeof jid === 'string') {
                const trimmed = jid.trim()
                if (trimmed.startsWith('@') && trimmed.length > 1) {
                    const resolution = await (sock?.resolveUsername || resolveUsername)(trimmed)
                    if (!resolution || (!resolution.lid && !resolution.pn && !resolution.jid)) {
                        throw new Types_1.UsernameNotFoundError(trimmed)
                    }
                    targetJid = resolution.lid || resolution.pn || resolution.jid
                }
            }

            jid = targetJid
            assertJidArg(jid)
            assertObjectArg(content, 'content')
            options = { ...options }
            const userJid = authState.creds.me.id

            // Close Friends publish without an explicit audience: sendMessage('status@broadcast', { text, closeFriends: true }) uses
            // the stored close_friends list (cached status.privacy); relayMessage adds the sender's own JID automatically.
            if (jid === 'status@broadcast' && content.delete?.id &&
                !(Array.isArray(options.statusJidList) && options.statusJidList.length)) {
                const cached = await getStatusAudience(content.delete.id)
                if (!cached?.length) {
                    // revoking for a guessed audience (or only for myself) would report success while the story stays visible to its real
                    // audience
                    throw new boom_1.Boom(
                        'delete status: original audience unknown for this status id -- ' +
                        'pass options.statusJidList with the audience it was sent to',
                        { statusCode: 400 })
                }
                options.statusJidList = cached
            }
            const cfAudience = content.closeFriends ?? content.statusAudience
            if (cfAudience != null && cfAudience !== false) {
                // #3365: custom lists are personal-status only. WhatsApp
                // Web has no list audience for group statuses.
                if (content.groupStatus || options.groupStatus || WABinary_1.isJidGroup(jid)) {
                    throw new boom_1.Boom(
                        'statusAudience/closeFriends lists are only for personal status@broadcast statuses; group statuses do not support custom lists',
                        { statusCode: 400 })
                }
                if (jid !== 'status@broadcast') {
                    throw new boom_1.Boom(
                        'statusAudience/closeFriends can only be sent to status@broadcast',
                        { statusCode: 400 })
                }
                const hasExplicitAudience = Array.isArray(options.statusJidList) && options.statusJidList.length
                const callerNamedList = cfAudience && typeof cfAudience === 'object' &&
                    (cfAudience.listName ?? cfAudience.name) && (cfAudience.listEmoji ?? cfAudience.emoji)
                const stored = (!hasExplicitAudience || !callerNamedList) && typeof getCloseFriends === 'function'
                    ? await getCloseFriends().catch(() => null) : null
                const listId = (cfAudience && typeof cfAudience === 'object' && cfAudience.listId) || 'close_friends'
                const list = (stored?.customLists || []).find(l => l.listId === listId) ||
                    (stored?.customLists || []).find(l => l.isSelected)
                if (!hasExplicitAudience) {
                    // statusJidList still decides who gets the status (#3365); without one, the stored list is the audience.
                    const rawMembers = list?.userJid?.length ? list.userJid : (stored?.userJid || [])
                    const members = [...new Set(rawMembers
                        .map(j => typeof j === 'string' ? WABinary_1.jidNormalizedUser(j) : '')
                        .filter(Boolean))]
                    if (!members.length) {
                        throw new boom_1.Boom(
                            'closeFriends: no stored Close Friends list known yet -- ' +
                            'set it first with setStatusPrivacy({ name, emoji, list }) ' +
                            'or pass statusJidList explicitly',
                            { statusCode: 400 })
                    }
                    options.statusJidList = members
                }
                // Purple ring + list name/emoji viewers see (#3365): fill them from the stored list when the caller only said
                // closeFriends: true / statusAudience: { listId }.
                if (list && (cfAudience === true || typeof cfAudience === 'object')) {
                    const enriched = {
                        ...(cfAudience === true ? {} : cfAudience),
                        listId: list.listId,
                        listName: (cfAudience && cfAudience.listName) ?? (cfAudience && cfAudience.name) ?? list.name,
                        listEmoji: (cfAudience && cfAudience.listEmoji) ?? (cfAudience && cfAudience.emoji) ?? list.emoji
                    }
                    content = { ...content }
                    if ('closeFriends' in content) content.closeFriends = enriched
                    else content.statusAudience = enriched
                }
                // WhatsApp Web customlist marker, carried to relay meta.
                options.customlist = list?.listId || listId
            }
            const additionalAttributes = {}

            if (!options.ephemeralExpiration && WABinary_1.isJidGroup(jid)) {
                try {
                    options.ephemeralExpiration = await getEphemeralGroup(jid)
                } catch (error) {
                    logger.warn({ err: error?.message }, 'could not fetch group ephemeral setting, sending without it')
                }
            }

            if (typeof content === 'object' && content !== null && 'photoPoll' in content) {
                const photoPoll = content.photoPoll || {}
                const values = Array.isArray(photoPoll.values) ? photoPoll.values : photoPoll.options
                if (typeof photoPoll.name !== 'string' || !photoPoll.name.trim() ||
                    !Array.isArray(values) || values.length < 2) {
                    throw new boom_1.Boom('photoPoll needs a name and at least two values', { statusCode: 400 })
                }

                const isQuiz = photoPoll.pollType === 1 || photoPoll.pollType === 'QUIZ'
                if (photoPoll.pollType != null && !isQuiz) {
                    throw new boom_1.Boom(`unsupported photoPoll.pollType: ${photoPoll.pollType}`, { statusCode: 400 })
                }
                const selectableCount = isQuiz ? 1 : (photoPoll.selectableCount ?? 1)
                if (!Number.isInteger(selectableCount) || selectableCount < 1 || selectableCount > values.length) {
                    throw new boom_1.Boom(`photoPoll.selectableCount must be between 1 and ${values.length}`, { statusCode: 400 })
                }

                const normalizedOptions = values.map((option, index) => {
                    const optionName = option?.name ?? option?.optionName
                    if (typeof optionName !== 'string' || !optionName.trim() || option.image == null) {
                        throw new boom_1.Boom(`photoPoll.values[${index}] needs a name and image`, { statusCode: 400 })
                    }
                    return { name: option.name ?? option.optionName, image: option.image }
                })
                if (new Set(normalizedOptions.map(option => option.name)).size !== normalizedOptions.length) {
                    throw new boom_1.Boom('photoPoll option names must be unique', { statusCode: 400 })
                }

                const messageSecret = photoPoll.messageSecret === undefined
                    ? undefined
                    : Buffer.from(photoPoll.messageSecret)
                if (messageSecret && messageSecret.length !== 32) {
                    throw new boom_1.Boom('photoPoll.messageSecret must be exactly 32 bytes', { statusCode: 400 })
                }

                const correctAnswer = photoPoll.correctAnswer?.optionName ?? photoPoll.correctAnswer ?? photoPoll.answer?.optionName ?? photoPoll.answer
                if (isQuiz && (correctAnswer == null || !normalizedOptions.some(option => option.name === String(correctAnswer)))) {
                    throw new boom_1.Boom('quiz correctAnswer must be one of photoPoll option names', { statusCode: 400 })
                }
                return Utils_1.generateWAMessageFromImagePoll(jid, {
                    name: photoPoll.name,
                    selectableCount,
                    options: normalizedOptions,
                    messageSecret,
                    ...(isQuiz ? { pollType: 1, correctAnswer: String(correctAnswer) } : {}),
                    ...(photoPoll.hideParticipantName !== undefined ? { hideParticipantName: photoPoll.hideParticipantName } : {}),
                    ...(photoPoll.allowAdd !== undefined ? { allowAdd: photoPoll.allowAdd } : {}),
                    ...(photoPoll.endTime !== undefined ? { endTime: photoPoll.endTime } : {}),
                    ...(photoPoll.contextInfo !== undefined ? { contextInfo: photoPoll.contextInfo } : {})
                }, (message, relayOptions) => relayMessage(jid, message, {
                    ...relayOptions,
                    participant: options.deviceJid ? { jid: options.deviceJid } : undefined,
                    useCachedGroupMetadata: options.useCachedGroupMetadata,
                    additionalAttributes,
                    statusJidList: options.statusJidList,
                    AI: options.ai
                }), {
                    logger,
                    userJid,
                    messageId: options.messageId,
                    quoted: options.quoted,
                    upload: sent_uploads_1.shareUploads(async (encFilePath, uploadOptions) => waUploadToServer(encFilePath, {
                        ...uploadOptions,
                        newsletter: WABinary_1.isJidNewsletter(jid)
                    }), waUploadToServer),
                    mediaCache: config.mediaCache,
                    options: config.options,
                    additionalNodes: options.additionalNodes,
                    onMessageSent: config.emitOwnEvents
                        ? message => emitOwnMessage(message)
                        : undefined
                })
            }

            else if (typeof content === 'object' && content !== null && 'motionPhoto' in content) {
                return sendMotionPhoto(jid, content.motionPhoto, options)
            }

            else if (typeof content === 'object' &&
                'disappearingMessagesInChat' in content &&
                typeof content['disappearingMessagesInChat'] !== 'undefined' &&
                WABinary_1.isJidGroup(jid)) {

                const { disappearingMessagesInChat } = content

                const value = typeof disappearingMessagesInChat === 'boolean' ?
                    (disappearingMessagesInChat ? Defaults_1.WA_DEFAULT_EPHEMERAL : 0) :
                    disappearingMessagesInChat

                await groupToggleEphemeral(jid, value)
            }

            else if (typeof content === 'object' && 'album' in content && content.album) {
                const albumMsg = await Utils_1.prepareAlbumMessageContent(jid, content.album, {
                    ...options,
                    sock: {
                        relayMessage: (target, message, relayOptions) => relayMessage(target, message, { ...relayOptions, awaitServerAck: true }),
                        waUploadToServer
                    },
                    userJid: userJid
                })

                const sentAlbumKeys = albumMsg.albumMessage ? [albumMsg.albumMessage.key] : []
                try {
                    for (const media of albumMsg) {
                        await Utils_1.delay(options.delay || 500)
                        await (sock?.relayMessage || relayMessage)(jid, media.message, { messageId: media.key.id, participant: options.deviceJid ? { jid: options.deviceJid } : undefined, useCachedGroupMetadata: options.useCachedGroupMetadata, additionalAttributes, statusJidList: options.statusJidList, additionalNodes: options.additionalNodes, AI: options.ai, customlist: options.customlist, awaitServerAck: true })
                        sentAlbumKeys.push(media.key)
                    }
                } catch (error) {
                    await rollbackSentMessages(jid, sentAlbumKeys)
                    throw error
                }

                return albumMsg
            }

            else {
                let mediaHandle

                const isPin = 'pin' in content && !!content.pin
                const isEdit = ('edit' in content && !!content.edit) || ('editCaption' in content && !!content.editCaption)
                const isDelete = 'delete' in content && !!content.delete
                const isKeep = 'keep' in content && !!content.keep && content.keep?.type === 2

                // #3001: `association: { type, parent }` links this message to a previously sent one.
                const association = 'association' in content ? content.association : undefined
                const albumParentKey = 'albumParentKey' in content ? content.albumParentKey : undefined
                if (association && albumParentKey) {
                    throw new boom_1.Boom('Use either association or albumParentKey', { statusCode: 400 })
                }
                if (association !== undefined && (!association || typeof association !== 'object' || Array.isArray(association))) {
                    throw new boom_1.Boom('association must be an object with type and parent', { statusCode: 400 })
                }
                const parent = association?.parent
                const stickerReactionKey = 'stickerReaction' in content ? content.stickerReaction?.key : undefined
                const parentKey = parent ? (typeof parent === 'object' && 'key' in parent ? parent.key : parent) : (albumParentKey ?? stickerReactionKey)
                if ((association || albumParentKey) && (!parentKey || typeof parentKey !== 'object' || !parentKey.id)) {
                    throw new boom_1.Boom('association requires a parent message or key with an id', { statusCode: 400 })
                }
                let associationType
                if (association) {
                    let { type } = association
                    if (typeof type === 'number') {
                        type = Object.keys(messageAssociationTypes).find(name => messageAssociationTypes[name] === type)
                        if (!type) {
                            throw new boom_1.Boom(`Unknown association type ${association.type}`, { statusCode: 400 })
                        }
                    }
                    if (typeof type !== 'string' || !type) {
                        throw new boom_1.Boom('association.type must be an association type name', { statusCode: 400 })
                    }
                    const isImage = 'image' in content
                    const isVideo = 'video' in content
                    const expectedContent =
                        type === 'HD'
                            ? !isImage && !isVideo && 'image or video'
                            : type.endsWith('_VIDEO_DUAL_UPLOAD')
                                ? !isVideo && 'video'
                                : (type === 'MEDIA_POLL' || type.endsWith('_IMAGE_DUAL_UPLOAD')) && !isImage && 'image'
                    if (expectedContent) {
                        throw new boom_1.Boom(`Association type ${type} requires ${expectedContent} content`, { statusCode: 400 })
                    }
                    const name = type === 'HD' ? (isImage ? 'HD_IMAGE_DUAL_UPLOAD' : 'HD_VIDEO_DUAL_UPLOAD') : type
                    if (!Object.prototype.hasOwnProperty.call(messageAssociationTypes, name)) {
                        throw new boom_1.Boom(`Unknown association type ${type}`, { statusCode: 400 })
                    }
                    associationType = messageAssociationTypes[name]
                    if (
                        name.endsWith('_DUAL_UPLOAD') &&
                        (isEdit ||
                            ('viewOnce' in content && content.viewOnce) ||
                            options.broadcast ||
                            WABinary_1.isJidBroadcast(jid) ||
                            ('video' in content && (content.ptv || content.gifPlayback)))
                    ) {
                        throw new boom_1.Boom(`Association type ${type} requires a regular ${isImage ? 'image' : 'video'}`, {
                            statusCode: 400
                        })
                    }
                }

                // Album children have always been sent without waiting for the album's acknowledgement.
                if (
                    !albumParentKey &&
                    associationType !== AssociationType.MEDIA_ALBUM &&
                    parentKey?.id &&
                    parentKey.fromMe !== false
                ) {
                    const pending = pendingMessageAcks.get(messageAckKey(parentKey.remoteJid ?? jid, parentKey.id))
                    if (pending && !pending.mutation) {
                        await waitForAck(pending)
                    }
                }

                const isDeleteMsg = 'delete' in content && !!content.delete
                const isEditMsg = ('edit' in content && !!content.edit) || ('editCaption' in content && !!content.editCaption)
                if (options.groupStatus && !WABinary_1.isJidGroup(jid)) {
                    throw new boom_1.Boom('Group statuses can only be sent to a group', { statusCode: 400 })
                }
                const statusMentions = [...new Set(options.statusMentions ?? [])]
                if (statusMentions.length) {
                    if (!WABinary_1.isJidStatusBroadcast(jid)) {
                        throw new boom_1.Boom('Status mentions can only be sent with a status@broadcast status', { statusCode: 400 })
                    }
                    const invalid = statusMentions.filter(target => !WABinary_1.isJidGroup(target) && !WABinary_1.isPnUser(target) && !WABinary_1.isLidUser(target))
                    if (invalid.length) {
                        throw new boom_1.Boom(`Status mentions must be user or group JIDs: ${invalid.join(', ')}`, { statusCode: 400 })
                    }
                    if (statusMentions.length > Utils_1.MAX_STATUS_MENTIONS) {
                        throw new boom_1.Boom(`A status can mention at most ${Utils_1.MAX_STATUS_MENTIONS} users or groups`, { statusCode: 400 })
                    }
                }
                if (WABinary_1.isJidNewsletter(jid) && 'editCaption' in content && content.editCaption) {
                    throw new boom_1.Boom('editCaption is not for channels; use edit with the media again', { statusCode: 400 })
                }
                const newsletterTarget = WABinary_1.isJidNewsletter(jid)
                    ? isDeleteMsg
                        ? content.delete
                        : isEditMsg
                            ? content.edit
                            : undefined
                    : undefined
                const targetJid = newsletterTarget?.remoteJid
                if (typeof targetJid === 'string' && WABinary_1.jidNormalizedUser(targetJid) !== WABinary_1.jidNormalizedUser(jid)) {
                    throw new boom_1.Boom('Channel mutation key must match the destination channel', { statusCode: 400 })
                }
                const newsletterTargetId = newsletterTarget?.id
                if (newsletterTarget && !newsletterTargetId) {
                    throw new boom_1.Boom('Channel edits and deletes require the original message ID', { statusCode: 400 })
                }
                if (
                    newsletterTargetId &&
                    isDeleteMsg &&
                    !newsletterTarget?.server_id &&
                    !newsletterTarget?.newsletter_server_id &&
                    !newsletterServerIds?.get(newsletterAckKey(jid, newsletterTargetId))
                ) {
                    throw new boom_1.Boom(
                        'Channel deletes require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
                        { statusCode: 400 }
                    )
                }

                // #3141: capture the channel reaction target + server ID before generation can touch the key
                const newsletterReactKey = WABinary_1.isJidNewsletter(jid) && typeof content === 'object' && content !== null && 'react' in content
                    ? content.react?.key
                    : undefined
                if (
                    typeof newsletterReactKey?.remoteJid === 'string' &&
                    WABinary_1.jidNormalizedUser(newsletterReactKey.remoteJid) !== WABinary_1.jidNormalizedUser(jid)
                ) {
                    throw new boom_1.Boom('Channel reaction key must match the destination channel', { statusCode: 400 })
                }
                const newsletterReactionServerId = newsletterReactKey
                    ? newsletterReactKey.server_id ||
                        newsletterReactKey.newsletter_server_id ||
                        (newsletterReactKey.id ? newsletterServerIds?.get(newsletterAckKey(jid, newsletterReactKey.id)) : undefined)
                    : undefined
                const newsletterReactionTargetId = newsletterReactKey?.id ?? undefined
                if (newsletterReactKey && !newsletterReactionServerId) {
                    throw new boom_1.Boom(
                        'Channel reactions require the original server ID (server_id). Wait for the ACK or use the key from messages.update.',
                        { statusCode: 400 }
                    )
                }

                // #3182: { addPollOption: { key, optionName, messageSecret?, pollMessage? } } — encrypted addon
                let pollAddOptionContent
                if (typeof content === 'object' && content !== null && 'addPollOption' in content && content.addPollOption) {
                    const { key, optionName, messageSecret, pollMessage } = content.addPollOption
                    if (!key?.id || !optionName || optionName.length > 255) throw new boom_1.Boom('Poll add-option requires the poll message key and an option name up to 255 characters', { statusCode: 400 })
                    if (messageSecret && messageSecret.length !== 32) throw new boom_1.Boom('addPollOption.messageSecret must be 32 bytes', { statusCode: 400 })
                    // Guard: WhatsApp silently ignores added options unless the poll was created with "allow others to add options"
                    // (allowAddOption).
                    const originalPoll = pollMessage || await config.getMessage(key).catch(() => undefined)
                    if (originalPoll) {
                        const pollContent = Utils_1.normalizeMessageContent(originalPoll.message || originalPoll)
                        const poll = pollContent?.pollCreationMessageV6 ||
                            pollContent?.pollCreationMessageV5 ||
                            pollContent?.pollCreationMessageV4 ||
                            pollContent?.pollCreationMessageV3 ||
                            pollContent?.pollCreationMessageV2 ||
                            pollContent?.pollCreationMessage
                        if (poll && poll.allowAddOption !== true) {
                            throw new boom_1.Boom('Poll does not allow adding options (allowAddOption is not enabled); WhatsApp would silently ignore the new option', { statusCode: 400 })
                        }
                    }
                    let secret = messageSecret
                    if (!secret) {
                        const storedSecret = Utils_1.toMessageSecretBytes((await messageSecretStore.get(key))?.messageSecret)
                        secret = storedSecret?.length === 32 ? storedSecret : undefined
                    }
                    if (!secret && originalPoll) {
                        const fetchedSecret = Utils_1.getMessageSecret(originalPoll.message || originalPoll)
                        secret = fetchedSecret?.length === 32 ? fetchedSecret : undefined
                    }
                    if (!secret) throw new boom_1.Boom('Poll message secret not found; pass addPollOption.messageSecret', { statusCode: 400 })
                    const me = authState.creds.me
                    const addonSender = me?.lid || me?.id
                    if (!addonSender) throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
                    const forms = key.fromMe ? [addonSender] : [key.participant, key.participantAlt, key.remoteJid, key.remoteJidAlt].filter(Boolean)
                    let originalSender = forms.find(form => WABinary_1.isLidUser(form)) ?? forms[0]
                    if (!originalSender || originalSender.endsWith('@g.us')) throw new boom_1.Boom('Poll add-option requires the poll creator in the message key', { statusCode: 400 })
                    if (WABinary_1.isPnUser(originalSender)) {
                        originalSender = (await signalRepository.lidMapping.getLIDForPN(WABinary_1.jidNormalizedUser(originalSender)).catch(() => null)) ?? originalSender
                    }
                    pollAddOptionContent = Utils_1.buildPollAddOptionMessage(key, optionName, secret, originalSender, addonSender)
                }
                let eventEditContent
                if (typeof content === 'object' && content !== null && 'eventEdit' in content && content.eventEdit) {
                    const eventEdit = structuredClone(content.eventEdit)
                    const key = eventEdit.key
                    if (!key?.id || !key.remoteJid) throw new boom_1.Boom('eventEdit requires the key of the event', { statusCode: 400 })
                    if (!(WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid) || WABinary_1.isJidGroup(jid))) {
                        throw new boom_1.Boom('eventEdit is only supported in individual chats and groups', { statusCode: 400 })
                    }
                    const parentChats = [key.remoteJid, key.remoteJidAlt].filter(Boolean).map(x => WABinary_1.jidNormalizedUser(x))
                    if (!parentChats.includes(WABinary_1.jidNormalizedUser(jid))) {
                        throw new boom_1.Boom('eventEdit must be sent to the chat the event is in', { statusCode: 400 })
                    }
                    if (key.fromMe === false) throw new boom_1.Boom('Only the event creator can edit or cancel an event', { statusCode: 400 })
                    const ownKey = { ...key, fromMe: true }
                    const original = eventEdit.eventMessage || await config.getMessage?.(ownKey).catch(() => undefined)
                    const originalContent = original ? Utils_1.normalizeMessageContent(original.message || original) : undefined
                    const originalEvent = originalContent?.eventMessage
                    if (original && !originalEvent) throw new boom_1.Boom('eventEdit target is not an event message', { statusCode: 400 })
                    let secret = eventEdit.messageSecret
                    if (secret && secret.length !== 32) throw new boom_1.Boom('eventEdit.messageSecret must be 32 bytes', { statusCode: 400 })
                    if (!secret) {
                        const lookups = [ownKey]
                        if (!WABinary_1.isJidGroup(ownKey.remoteJid) && ownKey.remoteJidAlt) {
                            lookups.push({ ...ownKey, remoteJid: ownKey.remoteJidAlt, remoteJidAlt: undefined })
                        }
                        for (const lookup of lookups) {
                            secret = Utils_1.toMessageSecretBytes((await messageSecretStore.get(lookup))?.messageSecret)
                            if (secret?.length === 32) break
                            const fetched = lookup === ownKey ? original : await config.getMessage?.(lookup).catch(() => undefined)
                            secret = Utils_1.getMessageSecret(fetched?.message || fetched)
                            if (secret?.length === 32) break
                        }
                    }
                    if (!secret || secret.length !== 32) throw new boom_1.Boom('Message secret not found; pass eventEdit.messageSecret', { statusCode: 400 })
                    const me = authState.creds.me
                    const self = me?.lid || me?.id
                    if (!self) throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
                    const filled = {
                        ...eventEdit,
                        key: ownKey,
                        name: eventEdit.name ?? originalEvent?.name,
                        description: eventEdit.description ?? originalEvent?.description,
                        startDate: eventEdit.startDate ?? (originalEvent?.startTime ? new Date(Number(originalEvent.startTime) * 1000) : undefined),
                        endDate: eventEdit.endDate ?? (originalEvent?.endTime ? new Date(Number(originalEvent.endTime) * 1000) : undefined),
                        location: eventEdit.location ?? originalEvent?.location,
                        joinLink: eventEdit.joinLink ?? originalEvent?.joinLink,
                        extraGuestsAllowed: eventEdit.extraGuestsAllowed ?? originalEvent?.extraGuestsAllowed,
                        isScheduleCall: eventEdit.isScheduleCall ?? originalEvent?.isScheduleCall
                    }
                    const build = (joinLink = filled.joinLink) =>
                        Utils_1.buildEventEditMessage({ ...filled, joinLink }, secret, { originalSender: self, addonSender: self })
                    eventEditContent = build()
                    if (eventEdit.call) {
                        const startTime = Math.floor((filled.startDate instanceof Date ? filled.startDate.getTime() : filled.startDate) / 1000)
                        const token = await createCallLink(eventEdit.call, { startTime })
                        if (!token) throw new boom_1.Boom('WhatsApp returned no call link for the event', { statusCode: 502 })
                        eventEditContent = build((eventEdit.call === 'audio' ? 'https://call.whatsapp.com/voice/' : 'https://call.whatsapp.com/video/') + token)
                    }
                }
                const fullMsg = (pollAddOptionContent || eventEditContent)
                    ? Utils_1.generateWAMessageFromContent(jid, pollAddOptionContent || eventEditContent, {
                        ...options,
                        userJid,
                        messageId: options.messageId || Utils_1.generateMessageID(userJid, config.sendAs),
                    })
                    : await Utils_1.generateWAMessage(jid, content, {
                    ...options,
                    logger,
                    userJid,
                    getUrlInfo: text => link_preview_1.getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: {
                            timeout: 3000,
                            ...axiosOptions || {},
                            ...(config.fetchAgent ? { agent: config.fetchAgent } : {})
                        },
                        logger,
                        uploadImage: generateHighQualityLinkPreview
                            ? waUploadToServer
                            : undefined
                    }),
                    getProfilePicUrl: profilePictureUrl,
                    getCallLink: createCallLink,
                    upload: sent_uploads_1.shareUploads(async (encFilePath, opts) => {
                        const up = await waUploadToServer(encFilePath, { ...opts, newsletter: WABinary_1.isJidNewsletter(jid) })
                        mediaHandle = up.handle
                        return up
                    }, waUploadToServer),
                    mediaCache: config.mediaCache,
                    options: {
                        ...config.options,
                        ...(options.allowLocalFiles !== undefined ? { allowLocalFiles: options.allowLocalFiles } : {})
                    },
                    getMessage: config.getMessage,
                    userLid: authState.creds.me?.lid,
                    messageId: options.messageId || ((content?.groupStatus)
                        ? `3EB0${crypto_1.randomBytes(16).toString('hex').toUpperCase()}`
                        : Utils_1.generateMessageID(userJid, config.sendAs)),
                    })

                if (associationType !== undefined && parentKey) {
                    associateMessage(fullMsg, associationType, parentKey, isEdit && WABinary_1.isJidNewsletter(jid), jid)
                }

                if (newsletterTargetId) {
                    // The channel RPC addresses the original client ID and carries the edited payload directly.
                    await relayMessage(jid, isDeleteMsg ? {} : fullMsg.message.protocolMessage.editedMessage, {
                        messageId: newsletterTargetId,
                        newsletterSubscriberOnly: options.newsletterSubscriberOnly,
                        newsletterMutation: isDeleteMsg ? 'revoke' : 'edit'
                    })
                    emitOwnMessage(fullMsg)
                    return fullMsg
                }

                if (isDelete || isKeep) {
                    // if the chat is a group, and I am not the author, then delete the message as an admin
                    if (WABinary_1.isJidGroup(content.delete?.remoteJid || jid) && !content.delete?.fromMe || WABinary_1.isJidNewsletter(jid)) {
                        additionalAttributes.edit = '8'
                    }

                    else {
                        additionalAttributes.edit = '7'
                    }
                }

                else if (isEdit) {
                    additionalAttributes.edit = WABinary_1.isJidNewsletter(jid) ? '3' : '1'
                }

                else if (isPin) {
                    additionalAttributes.edit = '2'
                }

                // Newsletter sends get media_id from the upload-handle registry in relayMessage (#2992), which drops the handle if the
                // patch hook changed the upload; only set it here for non-newsletter sends.
                if (mediaHandle && !WABinary_1.isJidNewsletter(jid)) {
                    additionalAttributes['media_id'] = mediaHandle
                }

                if ('cachedGroupMetadata' in options) {
                    logger.warn('cachedGroupMetadata in sendMessage are deprecated, now cachedGroupMetadata is part of the socket config.')
                }

                const isNeedBizAttrs = typeof content === 'object' && content && 'secureMetaServiceLabel' in content && !!content.secureMetaServiceLabel

                const additionalNodes = [...(options.additionalNodes || [])]
                if (pollAddOptionContent) {
                    additionalNodes.push({ tag: 'meta', attrs: { message_association_type: 'poll_add_option', polltype: 'add_option' } })
                }
                if (statusMentions.length) {
                    // WASmaxStatusPublishPostBroadcastStatusRPC: <meta><mentioned_users><to jid/>...</mentioned_users></meta>
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {},
                        content: [
                            {
                                tag: 'mentioned_users',
                                attrs: {},
                                content: statusMentions.map(target => ({ tag: 'to', attrs: { jid: target } }))
                            }
                        ]
                    })
                }
                // Native scheduled message (WA Web): seal the content, shape the stanza like the original.
                let sealedContent
                let scheduledSealed
                if (options.scheduleAt && ('poll' in content || 'event' in content || content.viewOnce)) {
                    throw new boom_1.Boom('Scheduled messages support only text, photo or video (no poll, event or view-once)', { statusCode: 400 })
                }
                if (options.scheduleAt) {
                    if (typeof jid !== 'string' || !jid.trim() ||
                        !(WABinary_1.isJidGroup(jid) || WABinary_1.isJidUser(jid) || WABinary_1.isLidUser(jid))) {
                        throw new boom_1.Boom('Native scheduled messages require a direct-chat or group JID', { statusCode: 400 })
                    }
                    const sealed = Utils_1.sealScheduledMessage(fullMsg.message, options.scheduleAt)
                    scheduledSealed = sealed
                    sealedContent = fullMsg.message
                    fullMsg.message = sealed.message
                    fullMsg.scheduledMessageMetadata = {
                        revealKeyId: sealed.revealKeyId,
                        revealKey: sealed.revealKey,
                        scheduledTime: String(sealed.scheduledTime)
                    }
                    additionalNodes.push(sealed.metaNode)
                }
                const groupStatusTargetId = WABinary_1.isJidGroup(jid) && options.groupStatus === undefined
                    ? isDeleteMsg ? content.delete?.id : ('react' in content ? content.react?.key?.id : undefined)
                    : undefined
                const effectiveGroupStatus = options.groupStatus ??
                    (groupStatusTargetId ? !!messageRetryManager?.isGroupStatusMessage(jid, groupStatusTargetId) : undefined)
                await (sock?.relayMessage || relayMessage)(jid, fullMsg.message, { messageId: fullMsg.key.id, participant: options.deviceJid ? { jid: options.deviceJid } : undefined, useCachedGroupMetadata: options.useCachedGroupMetadata, additionalAttributes, statusJidList: options.statusJidList, groupStatus: effectiveGroupStatus, additionalNodes, AI: options.ai, customlist: options.customlist, addBizAttributes: isNeedBizAttrs, newsletterSubscriberOnly: options.newsletterSubscriberOnly, newsletterMessage: fullMsg, newsletterReactionServerId, newsletterReactionTargetId, sealedContent, awaitServerAck: !!options.scheduleAt })
                if (scheduledSealed) {
                    await rememberScheduledMessage(fullMsg.key, scheduledSealed, scheduledSealed.scheduledTime)
                }

                emitOwnMessage(fullMsg)

                if (statusMentions.length) {
                    await sendStatusMentionNotices(fullMsg.key, statusMentions)
                }

                return fullMsg
            }
        },
        // Delete own status story: deleteStatus(id | key | message, statusJidList?)
        deleteStatus: async (keyOrId, statusJidList) => {
            const id = typeof keyOrId === 'string' ? keyOrId : (keyOrId?.key?.id || keyOrId?.id)
            if (!id) throw new boom_1.Boom('deleteStatus needs a status id or message key', { statusCode: 400 })
            let audience = Array.isArray(statusJidList) ? statusJidList : statusJidList?.statusJidList
            if (!Array.isArray(audience) || !audience.length) {
                audience = await getStatusAudience(id)
            }
            if (!Array.isArray(audience) || !audience.length) {
                throw new boom_1.Boom(
                    'deleteStatus: original audience unknown for this status id -- ' +
                    'pass statusJidList with the audience it was sent to',
                    { statusCode: 400 })
            }
            return await sock.sendMessage('status@broadcast',
                { delete: { remoteJid: 'status@broadcast', fromMe: true, id } },
                { statusJidList: audience })
        },
        deleteStory: async (id, statusJidList = []) => sock.deleteStatus(id, statusJidList),
        sendNewsletterStatus: async (jid, options = {}) => {
         const sendStatus = Utils_1.makeNewsletterStatusSender(sock, { logger }, waUploadToServer)
         return sendStatus(jid, options)
        }
    }
    Object.assign(sock, status_actions_1.makeStatusActionMethods({
        socket: sock,
        ev,
        authState,
        lidMapping: signalRepository.lidMapping,
        logger,
        groupMetadata
    }))
    // reveal keys live in this cache: keep it off enumeration/logging (31)
    Object.defineProperty(sock, 'scheduledMessageCache', { value: scheduledMessageCache, enumerable: false, writable: true, configurable: true })
    try { Object.defineProperty(config, 'messageSocket', { value: sock, enumerable: false, writable: true, configurable: true }) } catch (_) { /* frozen/shared config */ }
    return sock
}

module.exports = { makeMessagesSocket, messageAckKey, newsletterAckKey }
