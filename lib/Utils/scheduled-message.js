"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.createScheduledMessageEnvelope = exports.normalizeScheduledTime = void 0

const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")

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

const createScheduledMessageEnvelope = (message, scheduledAt, { now = Date.now() } = {}) => {
    const scheduledTime = normalizeScheduledTime(scheduledAt, now)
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
exports.createScheduledMessageEnvelope = createScheduledMessageEnvelope
