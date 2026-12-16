"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.buildScheduledMessageMetaNode = exports.sentScheduledMessageCacheKey = exports.orphanRevealKeyCacheKey = exports.pendingScheduledMessageCacheKey = exports.decryptConditionalRevealMessage = exports.decodeScheduledMessageRevealKey = exports.parseScheduledMessageMeta = exports.SCHEDULED_MESSAGE_RETENTION_SECONDS = exports.sealScheduledMessage = exports.SCHEDULED_MESSAGE_MAX_SECONDS = exports.SCHEDULED_MESSAGE_MIN_SECONDS = exports.createScheduledMessageEnvelope = exports.normalizeScheduledTime = void 0

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")
const generics_1 = require("./generics")
const WABinary_1 = require("../WABinary/generic-utils")

const isFiniteNumber = value => typeof value === 'number' && Number.isFinite(value)

const normalizeScheduledTime = (scheduledAt, now = Date.now()) => {
    let timestampMs

    if (scheduledAt instanceof Date) {
        timestampMs = scheduledAt.getTime()
    }
    else if (isFiniteNumber(scheduledAt)) {
        timestampMs = Math.abs(scheduledAt) < 1e11 ? scheduledAt * 1000 : scheduledAt
    }
    else if (typeof scheduledAt === 'string' && scheduledAt.trim()) {
        const value = scheduledAt.trim()
        if (/^-?\d+(?:\.\d+)?$/.test(value)) {
            const numeric = Number(value)
            timestampMs = Math.abs(numeric) < 1e11 ? numeric * 1000 : numeric
        }
        else {
            timestampMs = Date.parse(value)
        }
    }
    else {
        throw new TypeError('scheduledAt must be a Date, an ISO-8601 string, or a Unix timestamp in seconds/milliseconds')
    }

    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > 8.64e15) {
        throw new RangeError('scheduledAt is not a valid timestamp')
    }

    const scheduledTime = Math.floor(timestampMs / 1000)
    if (!Number.isSafeInteger(scheduledTime)) {
        throw new RangeError('scheduledAt is outside the supported timestamp range')
    }
    const nowSeconds = Math.floor(now / 1000)
    if (scheduledTime < nowSeconds + 10 * 60) {
        throw new RangeError('scheduledAt must be at least 10 minutes in the future')
    }
    if (scheduledTime > nowSeconds + 14 * 24 * 60 * 60) {
        throw new RangeError('scheduledAt must be no more than 14 days in the future')
    }

    return scheduledTime
}
exports.normalizeScheduledTime = normalizeScheduledTime

const sealMessageAt = (message, scheduledTime) => {
    const revealKey = (0, crypto_1.randomBytes)(32)
    const encIv = (0, crypto_1.randomBytes)(12)
    const revealKeyId = (0, crypto_1.randomUUID)()
    const messageSecret = message.messageContextInfo?.messageSecret?.length
        ? Buffer.from(message.messageContextInfo.messageSecret)
        : (0, crypto_1.randomBytes)(32)
    const innerMessage = WAProto_1.proto.Message.create({
        ...message,
        messageContextInfo: {
            ...(message.messageContextInfo || {}),
            messageSecret
        }
    })
    const plaintext = WAProto_1.proto.Message.encode(innerMessage).finish()
    const cipher = (0, crypto_1.createCipheriv)('aes-256-gcm', revealKey, encIv)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])
    const content = WAProto_1.proto.Message.create({
        conditionalRevealMessage: {
            encPayload: ciphertext,
            encIv,
            conditionalRevealMessageType: WAProto_1.proto.Message.ConditionalRevealMessage.ConditionalRevealMessageType.SCHEDULED_MESSAGE,
            revealKeyId
        },
        messageContextInfo: { messageSecret }
    })

    return {
        content,
        scheduledTime,
        revealKey,
        revealKeyId,
        encIv,
        encPayload: ciphertext,
        messageSecret,
        additionalNode: {
            tag: 'meta',
            attrs: { type: 'scheduled_message', st: String(scheduledTime) },
            content: [{
                tag: 'key',
                attrs: { rkid: revealKeyId },
                content: revealKey
            }]
        }
    }
}

const createScheduledMessageEnvelope = (message, scheduledAt, { now = Date.now() } = {}) => {
    const scheduledTime = normalizeScheduledTime(scheduledAt, now)
    return sealMessageAt(message, scheduledTime)
}
exports.createScheduledMessageEnvelope = createScheduledMessageEnvelope

/** The server refused a message 60 s ahead (ack error 400) and took one 61 s ahead (measured 2026-12-03). */
const SCHEDULED_MESSAGE_MIN_SECONDS = 61
/** AB prop `scheduled_messages_window_duration_max_seconds` of the WhatsApp apps: 14 days. */
const SCHEDULED_MESSAGE_MAX_SECONDS = 14 * 86400
exports.SCHEDULED_MESSAGE_MIN_SECONDS = SCHEDULED_MESSAGE_MIN_SECONDS
exports.SCHEDULED_MESSAGE_MAX_SECONDS = SCHEDULED_MESSAGE_MAX_SECONDS

/** Only text, photo and video show at their time; a voice note or a document is delivered and never shows. */
const isSchedulable = (message) => (0, generics_1.hasConversation)(message) ||
    !!message.extendedTextMessage ||
    (!!message.imageMessage && !message.imageMessage.viewOnce) ||
    (!!message.videoMessage && !message.videoMessage.viewOnce && !message.videoMessage.gifPlayback)

/**
 * Seals `message` to be shown at `sendAt` — WhatsApp's own scheduled message, as WhatsApp Web sends it
 * (walink_lib 7.2.13 port; the fork's `createScheduledMessageEnvelope` is the same seal with a 10-minute minimum).
 * Returns the `conditionalRevealMessage` to relay and the `<meta>` node carrying its key, which goes only to the server.
 */
const sealScheduledMessage = (message, sendAt, now = Date.now()) => {
    if (!isSchedulable(message)) {
        throw new boom_1.Boom('Only a text, photo or video can be scheduled', { statusCode: 400 })
    }
    // Date, ISO string, or Unix timestamp in seconds/milliseconds (same rule as normalizeScheduledTime)
    const sendDate = sendAt instanceof Date ? sendAt :
        typeof sendAt === 'number' && Number.isFinite(sendAt) ? new Date(Math.abs(sendAt) < 1e11 ? sendAt * 1000 : sendAt) :
        new Date(sendAt)
    // rounded up: rounding down could put the time under the server's minimum
    const st = Math.ceil(sendDate.getTime() / 1000)
    const ahead = st - now / 1000
    // negated so that an invalid Date (NaN) is refused too
    if (!(ahead >= SCHEDULED_MESSAGE_MIN_SECONDS && ahead <= SCHEDULED_MESSAGE_MAX_SECONDS)) {
        throw new boom_1.Boom(`A scheduled message must be between ${SCHEDULED_MESSAGE_MIN_SECONDS} seconds and 14 days ahead`, {
            statusCode: 400,
            data: { sendAt }
        })
    }
    const sealed = sealMessageAt(message, st)
    return {
        message: sealed.content,
        metaNode: sealed.additionalNode,
        // fork extras, so callers can record what was scheduled without digging the meta node out
        scheduledTime: sealed.scheduledTime,
        revealKey: sealed.revealKey,
        revealKeyId: sealed.revealKeyId,
        encIv: sealed.encIv,
        encPayload: sealed.encPayload,
        messageSecret: sealed.messageSecret
    }
}
exports.sealScheduledMessage = sealScheduledMessage

/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_BYTES */
const REVEAL_KEY_BYTES = 32
/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_IV_BYTES */
const REVEAL_IV_BYTES = 12
/** WAWebScheduledMsgConstants.SCHEDULED_MSG_REVEAL_KEY_RETENTION_DAYS, in seconds (#3163) */
const SCHEDULED_MESSAGE_RETENTION_SECONDS = 30 * 24 * 60 * 60
exports.SCHEDULED_MESSAGE_RETENTION_SECONDS = SCHEDULED_MESSAGE_RETENTION_SECONDS

/**
 * Reads `<meta type="scheduled_message" st><key rkid>32 bytes</key></meta>` from a message stanza.
 * Follows the deliver parser in WASmaxMessageDeliverRegularRPC: the key must be exactly 32 raw bytes.
 * The revealKey is only sent for messages you scheduled from your phone.
 */
const parseScheduledMessageMeta = (stanza) => {
    for (const meta of WABinary_1.getBinaryNodeChildren(stanza, 'meta')) {
        if (meta.attrs.type !== 'scheduled_message') continue
        const keyNode = WABinary_1.getBinaryNodeChild(meta, 'key')
        const revealKeyId = keyNode?.attrs.rkid
        if (!revealKeyId) return undefined
        const st = Number(meta.attrs.st)
        const content = keyNode.content
        const revealKey =
            content instanceof Uint8Array && content.length === REVEAL_KEY_BYTES ? new Uint8Array(content) : undefined
        return {
            scheduledTimestamp: Number.isSafeInteger(st) && st > 0 ? st : 0,
            revealKeyId,
            ...(revealKey ? { revealKey } : {})
        }
    }
    return undefined
}
exports.parseScheduledMessageMeta = parseScheduledMessageMeta

/** Decodes the `rk` of a reveal notification, which is URL-safe base64 (WAWebScheduledMsgRevealNotificationHandler) */
const decodeScheduledMessageRevealKey = (rk) => {
    if (typeof rk !== 'string' || !rk) return undefined
    const key = Buffer.from(rk.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    return key.length === REVEAL_KEY_BYTES ? new Uint8Array(key) : undefined
}
exports.decodeScheduledMessageRevealKey = decodeScheduledMessageRevealKey

/**
 * Decrypts a scheduled message (`conditionalRevealMessage`) with its 32-byte reveal key.
 * AES-256-GCM, 12-byte IV, no additional data (WAWebScheduledMsgCrypto). The decrypted
 * message is unwrapped from `associatedChildMessage` keeping its `messageContextInfo`
 * (WAWebScheduledMsgDecryptInnerProto), and gets the outer message's `messageSecret`
 * when it has none (WAWebConditionalRevealPreProcessor), so reactions, poll votes and
 * edits on it can be decrypted.
 */
const decryptConditionalRevealMessage = (message, revealKey, outerMessageSecret) => {
    const { encIv, encPayload } = message
    if (!encIv || !encPayload) throw new Error('conditional reveal message is missing encIv or encPayload')
    if (revealKey.length !== REVEAL_KEY_BYTES) throw new Error(`invalid reveal key length ${revealKey.length}`)
    if (encIv.length !== REVEAL_IV_BYTES) throw new Error(`invalid conditional reveal IV length ${encIv.length}`)
    const plaintext = require('./crypto').aesDecryptGCM(encPayload, revealKey, encIv, new Uint8Array(0))
    let inner = WAProto_1.proto.Message.decode(plaintext)
    const child = inner.associatedChildMessage?.message
    if (child) {
        inner = { ...child, messageContextInfo: inner.messageContextInfo }
    }
    if (outerMessageSecret?.length && !inner.messageContextInfo?.messageSecret?.length) {
        inner = { ...inner, messageContextInfo: { ...inner.messageContextInfo, messageSecret: outerMessageSecret } }
    }
    return inner
}
exports.decryptConditionalRevealMessage = decryptConditionalRevealMessage

/** cache keys in `scheduledMessageCache` (#3163/#3165) */
const pendingScheduledMessageCacheKey = (revealKeyId) => `pending:${revealKeyId}`
exports.pendingScheduledMessageCacheKey = pendingScheduledMessageCacheKey
const orphanRevealKeyCacheKey = (revealKeyId) => `orphan:${revealKeyId}`
exports.orphanRevealKeyCacheKey = orphanRevealKeyCacheKey
/** maps the ID of a scheduled message you sent to its reveal key ID, so it can be unscheduled */
const sentScheduledMessageCacheKey = (messageId) => `sent:${messageId}`
exports.sentScheduledMessageCacheKey = sentScheduledMessageCacheKey

/**
 * `<meta type="scheduled_message">`: with `schedule`, `st` + the key (scheduling,
 * WASmaxOutMessagePublishMetaScheduledMessageMixin); without, only the key ID
 * (unscheduling, WASmaxOutMessagePublishMetaUnscheduleMessageMixin).
 */
const buildScheduledMessageMetaNode = (revealKeyId, schedule) => ({
    tag: 'meta',
    attrs: schedule
        ? { type: 'scheduled_message', st: String(schedule.scheduledTimestamp) }
        : { type: 'scheduled_message' },
    content: [{ tag: 'key', attrs: { rkid: revealKeyId }, ...(schedule ? { content: schedule.revealKey } : {}) }]
})
exports.buildScheduledMessageMetaNode = buildScheduledMessageMetaNode
