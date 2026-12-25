"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.processGroupHistory = exports.decodeGroupHistory = void 0

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const zlib_1 = require("zlib")
const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")
const generics_1 = require("./generics")
const group_status_1 = require("./group-status")
const messages_1 = require("./messages")
const messages_media_1 = require("./messages-media")
const crypto_2 = require("./crypto")
const proto_wire_1 = require("./proto-wire")
const reporting_utils_1 = require("./reporting-utils")

// Same inflated-size cap as the bundle path below, applied here too: the
// raw-proto fallback must not become a way around it.
const GROUP_HISTORY_DECODE_MAX_BYTES = 64 * 1024 * 1024
const decodeGroupHistory = (buffer, options = {}) => {
    const { inflate = true, withMessageBytes = false } = options
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
        throw new TypeError('decodeGroupHistory: buffer must be Buffer or Uint8Array')
    }

    let data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    if (data.length > GROUP_HISTORY_DECODE_MAX_BYTES) {
        throw new boom_1.Boom('group history exceeds the size limit', { statusCode: 413 })
    }
    if (inflate) {
        try {
            data = (0, zlib_1.inflateSync)(data, { maxOutputLength: GROUP_HISTORY_DECODE_MAX_BYTES })
        }
        catch (err) {
            if (err.code === 'ERR_BUFFER_TOO_LARGE') {
                throw new boom_1.Boom('group history inflates beyond the size limit', { statusCode: 413 })
            }
            // Uncompressed GroupHistory protobuf data is also accepted.
        }
    }
    if (withMessageBytes) {
        const decoded = WAProto_1.proto.GroupHistoryWithMessageBytes.decode(data)
        const expand = list => (list || []).map(entry =>
            entry?.messageBytes ? WAProto_1.proto.WebMessageInfo.decode(entry.messageBytes) : { key: entry?.key })
        return {
            messages: expand(decoded.messages),
            commentMessages: expand(decoded.commentMessages),
            outOfWindowPinnedMessages: expand(decoded.outOfWindowPinnedMessages),
            uncountedAssociatedMessageLists: (decoded.uncountedAssociatedMessageLists || []).map(list => ({
                parentMessage: list.parentMessage,
                messages: expand(list.messages)
            }))
        }
    }
    return WAProto_1.proto.GroupHistory.decode(data)
}
exports.decodeGroupHistory = decodeGroupHistory

const processGroupHistory = groupHistory => {
    const history = groupHistory || {}
    return {
        messages: history.messages || [],
        commentMessages: history.commentMessages || [],
        outOfWindowPinnedMessages: history.outOfWindowPinnedMessages || [],
        uncountedAssociatedMessageLists: history.uncountedAssociatedMessageLists || []
    }
}
exports.processGroupHistory = processGroupHistory

// ---------------------------------------------------------------------------
// Upstream 7.2.0 (#3033) bundle mechanism, appended. Upstream's
// `decodeGroupHistory` is renamed `decodeGroupHistoryBundle` here because the
// fork's `decodeGroupHistory` above (GroupHistory proto) means something else.
// `getEphemeralExpiration` is inlined: upstream's message-secret-store is not
// ported (separate 7.2.0 change, not one of these 8 PRs).
// ---------------------------------------------------------------------------

/** mimetype of the encrypted bundle (WAWebMessageHistoryValidation) */
const GROUP_HISTORY_MIMETYPE = 'application/protobuf'
/** ABProp group_history_message_count_limit */
const GROUP_HISTORY_MESSAGE_COUNT_LIMIT = 100
/** ABProp group_history_messages_time_limit_secs: senders only share the last 30 days */
const GROUP_HISTORY_TIME_LIMIT_SECONDS = 30 * 24 * 60 * 60
/** ABProp group_history_messages_time_limit_receiver_enforcement_secs (45 days); receivers drop `t + 2 * limit < now` */
const GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS = 45 * 24 * 60 * 60
/** ABProp group_history_bundle_time_limit_receiver_enforcement_secs: a bundle is only imported within 14 days */
const GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS = 14 * 24 * 60 * 60
/**
 * Largest encrypted bundle a receiver downloads. WA Web sets no explicit cap; a bundle holds at most
 * 100 messages plus pins and comments, so this leaves ample room while bounding memory.
 */
const GROUP_HISTORY_MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024
/**
 * Most records (messages, lists, list entries, comments, pins, theme) a receiver decodes from one bundle.
 * A sender bundles at most 100 messages and one pin; this leaves room for comments and poll options.
 */
const GROUP_HISTORY_MAX_RECORDS = 5000
/** Largest inflated bundle a receiver decodes, so a small zlib payload cannot expand without bound */
const GROUP_HISTORY_MAX_INFLATED_BYTES = 64 * 1024 * 1024
/** MessageAssociation.AssociationType.POLL_ADD_OPTION, newer than protococktail's enum */
const POLL_ADD_OPTION_ASSOCIATION = 20
/** Message field number of `pollAddOptionMessage` */
const POLL_ADD_OPTION_MESSAGE_FIELD = 121

/** Local copy of upstream message-secret-store's getEphemeralExpiration (that store is not ported). */
const getEphemeralExpiration = (message) => {
    const content = messages_1.normalizeMessageContent(message)
    const type = content ? messages_1.getContentType(content) : undefined
    const inner = type ? content[type] : undefined
    return typeof inner === 'object' ? inner?.contextInfo?.expiration || undefined : undefined
}

const encodePollAddOptionMessage = ({ pollCreationMessageKey, addOption, metadata }) => {
    const parts = []
    if (pollCreationMessageKey) {
        parts.push(proto_wire_1.bytesField(1, WAProto_1.proto.MessageKey.encode(pollCreationMessageKey).finish()))
    }
    if (addOption) {
        const option = []
        if (addOption.optionName !== undefined)
            option.push(proto_wire_1.stringField(1, addOption.optionName))
        if (addOption.optionHash !== undefined)
            option.push(proto_wire_1.stringField(2, addOption.optionHash))
        if (addOption.optionDatetime !== undefined)
            option.push(proto_wire_1.varintField(3, addOption.optionDatetime))
        parts.push(proto_wire_1.bytesField(2, Buffer.concat(option)))
    }
    if (metadata) {
        const meta = []
        if (metadata.pollNameHash)
            meta.push(proto_wire_1.bytesField(1, metadata.pollNameHash))
        if (metadata.lastEditStanzaId !== undefined)
            meta.push(proto_wire_1.stringField(2, metadata.lastEditStanzaId))
        parts.push(proto_wire_1.bytesField(3, Buffer.concat(meta)))
    }
    return Buffer.concat(parts)
}
/**
 * Build the encrypted add-option addon for an existing poll (upstream #3182).
 * Plaintext is a Message carrying pollAddOptionMessage (field 121), encrypted
 * under the poll secret like a poll vote but with the 'Poll Add Option' label.
 */
const buildPollAddOptionMessage = (key, optionName, messageSecret, originalSender, addonSender) => {
    if (!key?.id) throw new boom_1.Boom('Poll add-option requires the poll message ID', { statusCode: 400 })
    if (!optionName) throw new boom_1.Boom('Poll add-option requires an option name', { statusCode: 400 })
    const plaintext = proto_wire_1.bytesField(
        POLL_ADD_OPTION_MESSAGE_FIELD,
        encodePollAddOptionMessage({ pollCreationMessageKey: key, addOption: { optionName } })
    )
    const encIv = crypto_1.randomBytes(12)
    const creator = WABinary_1.jidNormalizedUser(originalSender)
    const sender = WABinary_1.jidNormalizedUser(addonSender)
    const sign = Buffer.concat([
        Buffer.from(key.id), Buffer.from(creator), Buffer.from(sender),
        Buffer.from('Poll Add Option'), new Uint8Array([1])
    ])
    const key0 = crypto_2.hmacSign(messageSecret, new Uint8Array(32), 'sha256')
    const encryptionKey = crypto_2.hmacSign(sign, key0, 'sha256')
    // Official clients bind AAD only for Poll Vote / Event Response; Poll Add
    // Option is sealed without AAD or the recipient cannot decrypt it.
    const encPayload = crypto_2.aesEncryptGCM(plaintext, encryptionKey, encIv)
    return {
        secretEncryptedMessage: {
            targetMessageKey: key,
            secretEncType: WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.POLL_ADD_OPTION,
            encPayload,
            encIv
        },
        messageContextInfo: {
            messageSecret: crypto_1.randomBytes(32),
            messageAssociation: {
                associationType: POLL_ADD_OPTION_ASSOCIATION,
                parentMessageKey: key
            }
        }
    }
}
const decodePollAddOptionMessage = (bytes) => {
    const result = {}
    for (const { field, value } of proto_wire_1.readFields(bytes)) {
        if (!(value instanceof Uint8Array))
            continue
        if (field === 1) {
            result.pollCreationMessageKey = WAProto_1.proto.MessageKey.decode(value)
        }
        else if (field === 2) {
            result.addOption = {}
            for (const inner of proto_wire_1.readFields(value)) {
                if (inner.field === 1 && inner.value instanceof Uint8Array) {
                    result.addOption.optionName = Buffer.from(inner.value).toString('utf8')
                }
                else if (inner.field === 2 && inner.value instanceof Uint8Array) {
                    result.addOption.optionHash = Buffer.from(inner.value).toString('utf8')
                }
                else if (inner.field === 3 && typeof inner.value === 'number') {
                    result.addOption.optionDatetime = inner.value
                }
            }
        }
        else if (field === 3) {
            result.metadata = {}
            for (const inner of proto_wire_1.readFields(value)) {
                if (inner.field === 1 && inner.value instanceof Uint8Array) {
                    result.metadata.pollNameHash = Buffer.from(inner.value)
                }
                else if (inner.field === 2 && inner.value instanceof Uint8Array) {
                    result.metadata.lastEditStanzaId = Buffer.from(inner.value).toString('utf8')
                }
            }
        }
    }
    return result
}
/** finds Message field 121 in the raw bytes of a WebMessageInfo */
const readPollAddOption = (webMessageInfo) => {
    for (const { field, value } of proto_wire_1.readFields(webMessageInfo)) {
        if (field !== 2 || !(value instanceof Uint8Array))
            continue
        for (const inner of proto_wire_1.readFields(value)) {
            if (inner.field === POLL_ADD_OPTION_MESSAGE_FIELD && inner.value instanceof Uint8Array) {
                return decodePollAddOptionMessage(inner.value)
            }
        }
    }
    return undefined
}
const decodeGroupHistoryMessage = (bytes) => {
    const msg = WAProto_1.proto.WebMessageInfo.decode(bytes)
    const pollAddOption = readPollAddOption(bytes)
    if (pollAddOption) {
        msg.pollAddOption = pollAddOption
    }
    return msg
}
/** a WebMessageInfo; a `pollAddOption` is written into its message as field 121 */
const encodeWebMessageInfo = (msg) => {
    if (!msg.pollAddOption) {
        return WAProto_1.proto.WebMessageInfo.encode(msg).finish()
    }
    const { message, pollAddOption, ...rest } = msg
    const messageBytes = Buffer.concat([
        message ? WAProto_1.proto.Message.encode(message).finish() : Buffer.alloc(0),
        proto_wire_1.bytesField(POLL_ADD_OPTION_MESSAGE_FIELD, encodePollAddOptionMessage(pollAddOption))
    ])
    return Buffer.concat([WAProto_1.proto.WebMessageInfo.encode(rest).finish(), proto_wire_1.bytesField(2, messageBytes)])
}
/** encodes a `GroupHistory` message (before compression) */
const encodeGroupHistory = (history) => {
    const parts = []
    for (const msg of history.messages) {
        parts.push(proto_wire_1.bytesField(1, encodeWebMessageInfo(msg)))
    }
    for (const list of history.uncountedAssociatedMessageLists || []) {
        const inner = list.messages.map(msg => proto_wire_1.bytesField(1, encodeWebMessageInfo(msg)))
        if (list.parentMessage) {
            inner.push(proto_wire_1.bytesField(2, WAProto_1.proto.MessageKey.encode(list.parentMessage).finish()))
        }
        if (typeof list.associationType === 'number') {
            inner.push(proto_wire_1.varintField(3, list.associationType))
        }
        parts.push(proto_wire_1.bytesField(2, Buffer.concat(inner)))
    }
    for (const msg of history.commentMessages || []) {
        parts.push(proto_wire_1.bytesField(3, encodeWebMessageInfo(msg)))
    }
    for (const msg of history.outOfWindowPinnedMessages || []) {
        parts.push(proto_wire_1.bytesField(4, encodeWebMessageInfo(msg)))
    }
    if (history.themeMessage) {
        parts.push(proto_wire_1.bytesField(5, encodeWebMessageInfo(history.themeMessage)))
    }
    return Buffer.concat(parts)
}
/** decodes a `GroupHistory` message (after decompression); unknown fields are skipped */
const decodeGroupHistoryBundle = (bytes) => {
    const history = { messages: [] }
    let records = 0
    const countRecord = () => {
        if (++records > GROUP_HISTORY_MAX_RECORDS) {
            throw new boom_1.Boom('group history bundle has too many records', { statusCode: 413 })
        }
    }
    for (const { field, value } of proto_wire_1.readFields(bytes)) {
        if (!(value instanceof Uint8Array)) {
            continue
        }
        if (field >= 1 && field <= 5) {
            countRecord()
        }
        switch (field) {
            case 1:
                history.messages.push(decodeGroupHistoryMessage(value))
                break
            case 2: {
                const list = { messages: [] }
                for (const inner of proto_wire_1.readFields(value)) {
                    if (inner.field === 1 && inner.value instanceof Uint8Array) {
                        countRecord()
                        list.messages.push(decodeGroupHistoryMessage(inner.value))
                    }
                    else if (inner.field === 2 && inner.value instanceof Uint8Array) {
                        list.parentMessage = WAProto_1.proto.MessageKey.decode(inner.value)
                    }
                    else if (inner.field === 3 && typeof inner.value === 'number') {
                        list.associationType = inner.value
                    }
                }
                ;
                (history.uncountedAssociatedMessageLists ?? (history.uncountedAssociatedMessageLists = [])).push(list)
                break
            }
            case 3:
                ;
                (history.commentMessages ?? (history.commentMessages = [])).push(decodeGroupHistoryMessage(value))
                break
            case 4:
                ;
                (history.outOfWindowPinnedMessages ?? (history.outOfWindowPinnedMessages = [])).push(decodeGroupHistoryMessage(value))
                break
            case 5:
                history.themeMessage = decodeGroupHistoryMessage(value)
                break
        }
    }
    return history
}
/** zlib (RFC 1950), as WA Web's `fflate.zlibSync` (WAWebSerializeGroupHistoryMessages) */
const compressGroupHistory = (bytes) => zlib_1.deflateSync(bytes)
const decompressGroupHistory = (bytes, maxOutputLength = GROUP_HISTORY_MAX_INFLATED_BYTES) => {
    try {
        return zlib_1.inflateSync(bytes, { maxOutputLength })
    }
    catch (err) {
        if (err.code === 'ERR_BUFFER_TOO_LARGE') {
            throw new boom_1.Boom('group history bundle inflates beyond the size limit', { statusCode: 413 })
        }
        throw err
    }
}
/**
 * Whether a disappearing message has expired by `now`. The timer comes from the message info
 * (`ephemeralDuration`, `ephemeralStartTimestamp`) or, for messages generated locally, from the
 * content's `contextInfo.expiration` counted from the message timestamp.
 */
const isExpiredDisappearingMessage = (msg, now) => {
    // an undone keep (UNDO_KEEP_FOR_ALL) expires normally
    if (msg.keepInChat?.keepType === WAProto_1.proto.KeepType.KEEP_FOR_ALL) {
        return false
    }
    const duration = msg.ephemeralDuration || getEphemeralExpiration(msg.message)
    const start = generics_1.toNumber(msg.ephemeralStartTimestamp) || generics_1.toNumber(msg.messageTimestamp)
    return !!duration && !!start && start + duration <= now
}
/**
 * Whether a message type can go into a bundle.
 * Mirrors WAWebGroupHistorySupportedMessageTypesUtil: chat, image, audio, ptt, ptv, video,
 * vcard, location, document, multi_vcard, revoked, sticker, groups_v4_invite, poll creation,
 * poll update, event creation, event response and album.
 */
/**
 * Whether the message is view-once media, inside any wrapper (ephemeral,
 * spoiler, group mention, deviceSent, ...), not just the few wrappers
 * normalizeMessageContent was checked against before (#3309).
 * Quoted content in contextInfo does not make this message view-once.
 */
const isViewOnceContent = (message, depth = 0) => {
    if (!message || typeof message !== 'object' || depth > 10)
        return false
    if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension)
        return true
    if (message.imageMessage?.viewOnce || message.videoMessage?.viewOnce || message.audioMessage?.viewOnce)
        return true
    for (const [key, value] of Object.entries(message)) {
        if (key === 'contextInfo' || key === 'messageContextInfo')
            continue
        if (value && typeof value === 'object' && value.message && isViewOnceContent(value.message, depth + 1))
            return true
    }
    return false
}
const isGroupHistoryShareableMessage = (msg) => {
    if (msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.REVOKE) {
        return true
    }
    // group statuses expire after 24 hours and are not chat history; normalizing would expose their content
    if (msg.statusKind || group_status_1.isGroupStatusMessage(msg)) {
        return false
    }
    // view-once media was addressed to the original members only
    if (isViewOnceContent(msg.message)) {
        return false
    }
    const content = messages_1.normalizeMessageContent(msg.message)
    if (!content) {
        return false
    }
    return !!(content.conversation ||
        content.extendedTextMessage ||
        content.imageMessage ||
        content.audioMessage ||
        content.ptvMessage ||
        content.videoMessage ||
        content.contactMessage ||
        content.contactsArrayMessage ||
        content.locationMessage ||
        content.documentMessage ||
        content.stickerMessage ||
        content.groupInviteMessage ||
        content.pollCreationMessage ||
        content.pollCreationMessageV2 ||
        content.pollCreationMessageV3 ||
        content.pollCreationMessageV5 ||
        content.pollCreationMessageV6 ||
        content.pollUpdateMessage ||
        content.eventMessage ||
        content.encEventResponseMessage ||
        content.albumMessage)
}
/**
 * Picks the messages WA Web would put in a bundle (WAWebRetrieveMessagesForBundle):
 * same group, a shareable type, not older than the time window, not failed, not an
 * expired disappearing message. Returns them newest first, at most `limit` (capped at 100).
 */
const selectGroupHistoryMessages = (groupJid, messages, { now = Math.floor(Date.now() / 1000), limit = GROUP_HISTORY_MESSAGE_COUNT_LIMIT, timeLimitSeconds = GROUP_HISTORY_TIME_LIMIT_SECONDS } = {}) => {
    const group = WABinary_1.jidNormalizedUser(groupJid)
    const oldest = now - timeLimitSeconds
    const seen = new Set()
    return messages
        .filter(msg => {
        const id = msg.key?.id
        if (!id || !msg.key.remoteJid || WABinary_1.jidNormalizedUser(msg.key.remoteJid) !== group) {
            return false
        }
        const t = generics_1.toNumber(msg.messageTimestamp)
        if (!t || t < oldest || t > now) {
            return false
        }
        // WA Web also skips own messages still waiting for the server ack. Baileys returns sent
        // messages as PENDING and many stores never update them, so only failures are skipped.
        if (msg.status === WAProto_1.proto.WebMessageInfo.Status.ERROR) {
            return false
        }
        if (isExpiredDisappearingMessage(msg, now)) {
            return false
        }
        if (!isGroupHistoryShareableMessage(msg)) {
            return false
        }
        const dedupeKey = `${id}:${msg.key.participant || ''}:${msg.key.fromMe ? 1 : 0}`
        if (seen.has(dedupeKey)) {
            return false
        }
        seen.add(dedupeKey)
        return true
    })
        .sort((a, b) => generics_1.toNumber(b.messageTimestamp) - generics_1.toNumber(a.messageTimestamp))
        .slice(0, Math.max(0, Math.min(limit, GROUP_HISTORY_MESSAGE_COUNT_LIMIT)))
}
/** ABProp pinned_messages_m2_pin_max: how many current pins WA Web looks at */
const GROUP_HISTORY_PIN_LIMIT = 1
/**
 * Picks the pinned messages WA Web adds as `outOfWindowPinnedMessages`
 * (WAWebRetrieveOutOfWindowPinsForBundle): of the most recent `limit` pins, those not
 * already in the bundle, older than the time window, of a shareable type and not media
 * (image, video, audio, voice note, video note, document, sticker).
 * `pinned` are the messages currently pinned in the group, most recently pinned first.
 */
const selectOutOfWindowPinnedMessages = (groupJid, pinned, inWindow, { now = Math.floor(Date.now() / 1000), timeLimitSeconds = GROUP_HISTORY_TIME_LIMIT_SECONDS, limit = GROUP_HISTORY_PIN_LIMIT } = {}) => {
    const group = WABinary_1.jidNormalizedUser(groupJid)
    const identity = (key) => `${key.id}:${key.fromMe ? 'me' : WABinary_1.jidNormalizedUser(key.participant || '')}`
    const inWindowKeys = new Set(inWindow.map(msg => identity(msg.key)))
    const oldest = now - timeLimitSeconds
    return pinned.slice(0, limit).filter(msg => {
        if (!msg.key?.id || inWindowKeys.has(identity(msg.key)) || !msg.key.remoteJid)
            return false
        if (WABinary_1.jidNormalizedUser(msg.key.remoteJid) !== group)
            return false
        const t = generics_1.toNumber(msg.messageTimestamp)
        if (!t || t >= oldest)
            return false
        if (isExpiredDisappearingMessage(msg, now))
            return false
        const content = messages_1.normalizeMessageContent(msg.message)
        const isMedia = !!(content?.imageMessage ||
            content?.videoMessage ||
            content?.audioMessage ||
            content?.ptvMessage ||
            content?.documentMessage ||
            content?.stickerMessage)
        return !isMedia && isGroupHistoryShareableMessage(msg)
    })
}
/**
 * Groups poll add-option messages into `uncountedAssociatedMessageLists`, one list per poll,
 * with association type POLL_ADD_OPTION. Only options of polls in `shared` are kept.
 * Each message needs `pollAddOption` and `messageContextInfo.messageAssociation.parentMessageKey`.
 */
const buildPollAddOptionLists = (shared, pollAddOptions, now = Math.floor(Date.now() / 1000)) => {
    const sharedById = new Map()
    for (const { key, message, participant } of shared) {
        const content = messages_1.normalizeMessageContent(message)
        const isPoll = !!(content?.pollCreationMessage ||
            content?.pollCreationMessageV2 ||
            content?.pollCreationMessageV3 ||
            content?.pollCreationMessageV5 ||
            content?.pollCreationMessageV6)
        if (!key.id || !isPoll)
            continue
        // the key as toGroupHistoryWebMessageInfo writes it, so a list points at the poll the bundle carries
        const author = key.fromMe ? undefined : key.participant || participant || undefined
        const wireKey = {
            remoteJid: key.remoteJid,
            fromMe: !!key.fromMe,
            id: key.id,
            ...(author ? { participant: author } : {})
        }
        const sameId = sharedById.get(key.id)
        if (sameId)
            sameId.push(wireKey)
        else
            sharedById.set(key.id, [wireKey])
    }
    /** the shared poll a child points at: same group, same ID and, when the ID is ambiguous, same author */
    const findParent = (child, parent) => {
        const candidates = (sharedById.get(parent.id) || []).filter(key => !!key.remoteJid && !!child.key.remoteJid && WABinary_1.areJidsSameUser(key.remoteJid, child.key.remoteJid))
        const sameAuthor = (key) => key.fromMe || parent.fromMe
            ? !!key.fromMe === !!parent.fromMe
            : !!parent.participant && WABinary_1.areJidsSameUser(key.participant || undefined, parent.participant)
        // a parent that names its author must match it; an ID-only parent may use the only candidate
        if (parent.fromMe || parent.participant)
            return candidates.find(sameAuthor)
        return candidates.length === 1 ? candidates[0] : undefined
    }
    const lists = new Map()
    for (const msg of pollAddOptions) {
        const parent = msg.message?.messageContextInfo?.messageAssociation?.parentMessageKey
        if (!msg.pollAddOption || !parent?.id || isExpiredDisappearingMessage(msg, now)) {
            continue
        }
        const poll = findParent(msg, parent)
        if (!poll) {
            continue
        }
        const listKey = `${poll.id}:${poll.fromMe ? 'me' : poll.participant || ''}`
        let list = lists.get(listKey)
        if (!list) {
            list = {
                messages: [],
                parentMessage: poll,
                associationType: POLL_ADD_OPTION_ASSOCIATION
            }
            lists.set(listKey, list)
        }
        list.messages.push({ ...toGroupHistoryWebMessageInfo(msg), pollAddOption: msg.pollAddOption })
    }
    return [...lists.values()]
}
/**
 * Converts a stored message into the `WebMessageInfo` WA Web puts in a bundle.
 * Only the fields WAWebMessagePluginGenerateWebMessageInfo writes are kept, so
 * receipts and other local state are not shared.
 */
const toGroupHistoryWebMessageInfo = (msg) => {
    const participant = msg.key.fromMe ? undefined : msg.key.participant || msg.participant || undefined
    const info = {
        // official bundles keep the author in the top-level participant only;
        // the inner key is just remoteJid/fromMe/id
        key: {
            remoteJid: msg.key.remoteJid,
            fromMe: !!msg.key.fromMe,
            id: msg.key.id
        },
        message: msg.message,
        messageTimestamp: msg.messageTimestamp,
        ...(participant ? { participant } : {})
    }
    const optional = [
        'ephemeralStartTimestamp',
        'ephemeralDuration',
        'revokeMessageTimestamp',
        'reactions',
        'pollUpdates',
        'pinInChat',
        'eventResponses',
        'keepInChat',
        'messageSecret',
        'commentMetadata'
    ]
    for (const field of optional) {
        const value = msg[field]
        if (value !== undefined && value !== null && !(Array.isArray(value) && !value.length)) {
            ;
            info[field] = value
        }
    }
    if (msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.REVOKE) {
        info.messageStubType = msg.messageStubType
    }
    return info
}
/** WAWebMessageHistoryValidation.validateMessageHistoryBundle; throws a 400 Boom when invalid */
const validateMessageHistoryBundle = (bundle) => {
    const fail = (reason) => {
        throw new boom_1.Boom(`invalid message history bundle: ${reason}`, { statusCode: 400 })
    }
    if (bundle.mimetype !== GROUP_HISTORY_MIMETYPE)
        fail('mimetype')
    if (bundle.fileSha256?.length !== 32)
        fail('fileSha256')
    if (bundle.mediaKey?.length !== 32)
        fail('mediaKey')
    if (bundle.fileEncSha256?.length !== 32)
        fail('fileEncSha256')
    validateMessageHistoryMetadata(bundle.messageHistoryMetadata)
}
/** WAWebMessageHistoryValidation (shared by bundles and notices) */
const validateMessageHistoryMetadata = (metadata) => {
    if (!metadata) {
        throw new boom_1.Boom('invalid message history: missing metadata', { statusCode: 400 })
    }
    if (!metadata.historyReceivers?.length) {
        throw new boom_1.Boom('invalid message history: no historyReceivers', { statusCode: 400 })
    }
    if (metadata.oldestMessageTimestampInWindow === null || metadata.oldestMessageTimestampInWindow === undefined) {
        throw new boom_1.Boom('invalid message history: missing oldest message timestamp', { statusCode: 400 })
    }
    if (!(generics_1.toNumber(metadata.messageCount) > 0)) {
        throw new boom_1.Boom('invalid message history: messageCount must be positive', { statusCode: 400 })
    }
}
/** whether one of my ids is in the bundle's historyReceivers */
const isGroupHistoryReceiver = (metadata, meIds) => !!metadata?.historyReceivers?.some(jid => meIds.some(me => !!me && WABinary_1.areJidsSameAccount(jid, me)))
/** downloads, decrypts, inflates and decodes a bundle */
const downloadGroupHistoryBundle = async (bundle, opts = {}) => {
    validateMessageHistoryBundle(bundle)
    const stream = await messages_media_1.downloadContentFromMessage(bundle, 'group-history', opts)
    const chunks = []
    let size = 0
    for await (const chunk of stream) {
        size += chunk.length
        if (size > GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
            stream.destroy()
            throw new boom_1.Boom('group history bundle exceeds the download size limit', { statusCode: 413 })
        }
        chunks.push(chunk)
    }
    const compressed = Buffer.concat(chunks)
    const digest = crypto_1.createHash('sha256').update(compressed).digest()
    if (!digest.equals(Buffer.from(bundle.fileSha256))) {
        throw new boom_1.Boom('group history bundle fileSha256 mismatch', { statusCode: 400 })
    }
    // Official bundles are zlib-compressed; accept raw protos too: try inflate, fall back to the raw bytes.
    // A bundle that inflates past the cap is rejected, never retried as raw.
    let inflated
    try { inflated = decompressGroupHistory(compressed) }
    catch (err) {
        if (err?.output?.statusCode === 413 || err?.code === 'ERR_BUFFER_TOO_LARGE') {
            throw err
        }
        inflated = compressed
    }
    return decodeGroupHistoryBundle(inflated)
}
/**
 * Turns a decoded bundle into messages of the group, the way WAWebGroupHistoryBundleProcessor does:
 * - the remote jid is always the bundle's group;
 * - a message the bundle sender sent (`fromMe` in the bundle) gets `participant` = bundle sender;
 * - other messages keep their participant and are `fromMe` when the participant is me;
 * - expired disappearing messages and messages older than twice the receiver window are dropped;
 * - each message gets `groupHistoryIndividualMessageInfo.bundleMessageKey` = the bundle's key.
 *
 * Messages, out-of-window pins, comments and the theme message are all returned.
 */
const processGroupHistoryBundle = (bundleMessage, history, { meId, meLid, now = Math.floor(Date.now() / 1000) }) => {
    const groupJid = bundleMessage.key.remoteJid
    if (!groupJid || !WABinary_1.isJidGroup(groupJid)) {
        throw new boom_1.Boom('group history bundle is not from a group', { statusCode: 400 })
    }
    const bundleSender = bundleMessage.key.participant || bundleMessage.participant
    if (!bundleSender) {
        throw new boom_1.Boom('group history bundle has no sender', { statusCode: 400 })
    }
    const bundleKey = {
        remoteJid: groupJid,
        fromMe: !!bundleMessage.key.fromMe,
        id: bundleMessage.key.id,
        participant: bundleSender
    }
    const isMe = (jid) => WABinary_1.areJidsSameAccount(jid, meId) || (!!meLid && WABinary_1.areJidsSameAccount(jid, meLid))
    const seen = new Set()
    const result = []
    const all = [
        ...history.messages.map(m => ({ m, skipAgeCheck: false })),
        ...(history.outOfWindowPinnedMessages || []).map(m => ({ m, skipAgeCheck: true })),
        // WA Web does not read these two yet; they are imported like the other messages
        ...(history.commentMessages || []).map(m => ({ m, skipAgeCheck: false })),
        ...(history.themeMessage ? [{ m: history.themeMessage, skipAgeCheck: true }] : []),
        // WAWebGroupHistoryBundleProcessor reads only the poll add-option lists of uncountedAssociatedMessageLists
        ...(history.uncountedAssociatedMessageLists || [])
            .filter(list => Number(list.associationType) === POLL_ADD_OPTION_ASSOCIATION)
            .flatMap(list => list.messages
            .filter(m => !!m.pollAddOption)
            .map(m => ({ m, skipAgeCheck: false, listParent: list.parentMessage })))
    ]
    const translateKey = (key, participant) => {
        if (!key.id)
            return undefined
        if (key.fromMe)
            return { remoteJid: groupJid, fromMe: false, id: key.id, participant: bundleSender }
        if (!participant)
            return undefined
        return { remoteJid: groupJid, fromMe: isMe(participant), id: key.id, participant }
    }
    /** an embedded key from the bundle sender's view, rewritten for me; kept as is when it names no author */
    const translateEmbeddedKey = (key) => translateKey(key, key.participant || undefined) || key
    /** keys of the messages imported so far, by ID; comments are read after the messages and pins */
    const importedById = new Map()
    for (const { m, skipAgeCheck, listParent } of all) {
        const id = m.key?.id
        if (!id) {
            continue
        }
        let fromMe
        let participant
        if (m.key?.fromMe) {
            fromMe = false
            participant = bundleSender
        }
        else {
            participant = m.key?.participant || m.participant || undefined
            if (!participant) {
                continue
            }
            fromMe = isMe(participant)
        }
        const t = generics_1.toNumber(m.messageTimestamp)
        if (isExpiredDisappearingMessage(m, now)) {
            continue
        }
        // a record without a timestamp cannot be placed in the window; only pins and the theme are exempt
        if (!skipAgeCheck && (!(t > 0) || t + 2 * GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS < now)) {
            continue
        }
        const dedupeKey = `${id}:${participant}`
        if (seen.has(dedupeKey)) {
            continue
        }
        seen.add(dedupeKey)
        const msg = m
        // WAWebGroupHistoryBundleProcessor rewrites an association's parent key the same way, with the child's author
        const association = msg.message?.messageContextInfo?.messageAssociation
        const parentKey = association?.parentMessageKey
            ? translateKey(association.parentMessageKey, m.key?.fromMe ? bundleSender : participant)
            : undefined
        if (association && parentKey) {
            association.parentMessageKey = parentKey
        }
        // WA Web does not read these keys from a bundle yet; rewritten so they point at the imported parents
        const author = m.key?.fromMe ? bundleSender : participant
        const pollAddOption = m.pollAddOption
        const rawPollKey = pollAddOption?.pollCreationMessageKey
        // an ID-only poll key refers to the poll the list hangs off, which names the real author
        const pollKey = rawPollKey
            ? rawPollKey.participant || rawPollKey.fromMe
                ? translateKey(rawPollKey, rawPollKey.participant || undefined)
                : listParent && listParent.id === rawPollKey.id
                    ? translateKey(listParent, listParent.participant || author)
                    : translateKey(rawPollKey, author)
            : undefined
        if (pollAddOption && pollKey) {
            pollAddOption.pollCreationMessageKey = pollKey
        }
        const rawCommentParent = msg.commentMetadata?.commentParentKey
        const commentParentKey = rawCommentParent
            ? rawCommentParent.participant || rawCommentParent.fromMe
                ? translateKey(rawCommentParent, rawCommentParent.participant || undefined)
                : // an ID-only parent is the bundled message with that ID, when exactly one has it
                    (rawCommentParent.id && importedById.get(rawCommentParent.id)?.length === 1
                        ? importedById.get(rawCommentParent.id)[0]
                        : undefined) || translateKey(rawCommentParent, author)
            : undefined
        if (msg.commentMetadata && commentParentKey) {
            msg.commentMetadata.commentParentKey = commentParentKey
        }
        // keys of votes, reactions, event responses and pins are relative to the bundle sender, as the message key is
        for (const update of msg.pollUpdates || []) {
            if (update.pollUpdateMessageKey) {
                update.pollUpdateMessageKey = translateEmbeddedKey(update.pollUpdateMessageKey)
            }
        }
        for (const reaction of msg.reactions || []) {
            if (reaction.key) {
                reaction.key = translateEmbeddedKey(reaction.key)
            }
        }
        for (const response of msg.eventResponses || []) {
            if (response.eventResponseMessageKey) {
                response.eventResponseMessageKey = translateEmbeddedKey(response.eventResponseMessageKey)
            }
        }
        if (msg.pinInChat?.key) {
            msg.pinInChat.key = translateEmbeddedKey(msg.pinInChat.key)
        }
        // targets inside the content are also relative to the bundle sender; imported messages skip the receive path
        const content = messages_1.normalizeMessageContent(msg.message)
        if (content?.pollUpdateMessage?.pollCreationMessageKey) {
            content.pollUpdateMessage.pollCreationMessageKey = translateEmbeddedKey(content.pollUpdateMessage.pollCreationMessageKey)
        }
        if (content?.encEventResponseMessage?.eventCreationMessageKey) {
            content.encEventResponseMessage.eventCreationMessageKey = translateEmbeddedKey(content.encEventResponseMessage.eventCreationMessageKey)
        }
        msg.key = { remoteJid: groupJid, fromMe, id, participant }
        const sameId = importedById.get(id)
        if (sameId)
            sameId.push(msg.key)
        else
            importedById.set(id, [msg.key])
        msg.participant = participant
        msg.status = fromMe ? WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK : WAProto_1.proto.WebMessageInfo.Status.READ
        msg.groupHistoryIndividualMessageInfo = {
            bundleMessageKey: bundleKey,
            editedAfterReceivedAsHistory: false
        }
        result.push(msg)
    }
    // newest first, as messaging-history.set delivers messages; pins, comments and lists are interleaved by time
    return result.sort((a, b) => generics_1.toNumber(b.messageTimestamp) - generics_1.toNumber(a.messageTimestamp))
}
/** version of the reporting tokens Baileys generates (ABProp rt_sender_reporting_token_version) */
const GROUP_HISTORY_REPORTING_TOKEN_VERSION = 2
/** each bundled WebMessageInfo as raw bytes, in the order WA Web reads them (messages, lists, comments, pins) */
const listBundledMessageBytes = (encodedHistory) => {
    const result = []
    const comments = []
    const pins = []
    const lists = []
    for (const { field, value } of proto_wire_1.readFields(encodedHistory)) {
        if (!(value instanceof Uint8Array))
            continue
        if (field === 1)
            result.push(value)
        else if (field === 2) {
            for (const inner of proto_wire_1.readFields(value)) {
                if (inner.field === 1 && inner.value instanceof Uint8Array)
                    lists.push(inner.value)
            }
        }
        else if (field === 3)
            comments.push(value)
        else if (field === 4)
            pins.push(value)
    }
    return [...result, ...lists, ...comments, ...pins]
}
/**
 * Reporting tokens for the messages of a bundle, as WAWebGroupHistoryReportingTokenGenerator builds them:
 * for each bundled message, HMAC-SHA256 (16 bytes) over its reporting content with a key derived from
 * the bundle's messageSecret, the bundled message id, my LID user jid and the group jid.
 * `encodedHistory` is the uncompressed `GroupHistory` exactly as it goes into the bundle.
 */
const generateGroupHistoryReportingTokens = (encodedHistory, bundleMessageSecret, senderJid, groupJid) => {
    const tokens = []
    for (const infoBytes of listBundledMessageBytes(encodedHistory)) {
        let stanzaId
        let messageBytes
        for (const { field, value } of proto_wire_1.readFields(infoBytes)) {
            if (field === 1 && value instanceof Uint8Array) {
                stanzaId = WAProto_1.proto.MessageKey.decode(value).id || undefined
            }
            else if (field === 2 && value instanceof Uint8Array) {
                messageBytes = value
            }
        }
        if (!stanzaId) {
            continue
        }
        const content = messageBytes ? reporting_utils_1.getReportingTokenContent(messageBytes) : null
        if (!content) {
            // WAWebGroupHistoryReportingTokenGenerator keeps the id without a token below version 3
            tokens.push({ stanzaId })
            continue
        }
        const key = reporting_utils_1.getReportingTokenKey(bundleMessageSecret, stanzaId, senderJid, groupJid)
        tokens.push({
            stanzaId,
            reportingToken: crypto_1.createHmac('sha256', key).update(content).digest().subarray(0, 16),
            version: GROUP_HISTORY_REPORTING_TOKEN_VERSION
        })
    }
    return tokens
}
/** the `<reporting>` node of a bundle (WAWebGroupHistoryReportingTokenUtils.buildGroupHistoryReportingMessageStanza) */
const buildGroupHistoryReportingNode = (tokens) => {
    if (!tokens.length) {
        return undefined
    }
    return {
        tag: 'reporting',
        attrs: {},
        content: tokens.map(({ stanzaId, reportingToken, version }) => ({
            tag: 'message',
            attrs: { id: stanzaId },
            ...(reportingToken && version
                ? { content: [{ tag: 'reporting_token', attrs: { v: String(version) }, content: reportingToken }] }
                : {})
        }))
    }
}

exports.GROUP_HISTORY_MIMETYPE = GROUP_HISTORY_MIMETYPE
exports.GROUP_HISTORY_MESSAGE_COUNT_LIMIT = GROUP_HISTORY_MESSAGE_COUNT_LIMIT
exports.GROUP_HISTORY_TIME_LIMIT_SECONDS = GROUP_HISTORY_TIME_LIMIT_SECONDS
exports.GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS = GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS
exports.GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS = GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS
exports.GROUP_HISTORY_MAX_DOWNLOAD_BYTES = GROUP_HISTORY_MAX_DOWNLOAD_BYTES
exports.GROUP_HISTORY_MAX_RECORDS = GROUP_HISTORY_MAX_RECORDS
exports.GROUP_HISTORY_MAX_INFLATED_BYTES = GROUP_HISTORY_MAX_INFLATED_BYTES
exports.GROUP_HISTORY_PIN_LIMIT = GROUP_HISTORY_PIN_LIMIT
exports.encodePollAddOptionMessage = encodePollAddOptionMessage
exports.buildPollAddOptionMessage = buildPollAddOptionMessage
exports.decodePollAddOptionMessage = decodePollAddOptionMessage
exports.encodeGroupHistory = encodeGroupHistory
exports.decodeGroupHistoryBundle = decodeGroupHistoryBundle
exports.compressGroupHistory = compressGroupHistory
exports.decompressGroupHistory = decompressGroupHistory
exports.isExpiredDisappearingMessage = isExpiredDisappearingMessage
exports.isGroupHistoryShareableMessage = isGroupHistoryShareableMessage
exports.selectGroupHistoryMessages = selectGroupHistoryMessages
exports.selectOutOfWindowPinnedMessages = selectOutOfWindowPinnedMessages
exports.buildPollAddOptionLists = buildPollAddOptionLists
exports.toGroupHistoryWebMessageInfo = toGroupHistoryWebMessageInfo
exports.validateMessageHistoryBundle = validateMessageHistoryBundle
exports.validateMessageHistoryMetadata = validateMessageHistoryMetadata
exports.isGroupHistoryReceiver = isGroupHistoryReceiver
exports.downloadGroupHistoryBundle = downloadGroupHistoryBundle
exports.processGroupHistoryBundle = processGroupHistoryBundle
exports.generateGroupHistoryReportingTokens = generateGroupHistoryReportingTokens
exports.buildGroupHistoryReportingNode = buildGroupHistoryReportingNode
