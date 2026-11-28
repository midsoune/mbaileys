"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.getMediaChannelAnnotations = void 0

const WAProto_1 = require("../../WAProto")

const getMediaChannelAnnotations = ({ newsletterJid, serverMessageId, newsletterName, polygonVertices, accessibilityText } = {}) => {
    if (typeof newsletterJid !== 'string' || !newsletterJid.endsWith('@newsletter')) {
        throw new TypeError('newsletterJid must be a newsletter JID')
    }
    if (!/^\d+$/.test(String(serverMessageId ?? ''))) {
        throw new TypeError('serverMessageId must be a non-negative integer')
    }
    if (!Number.isSafeInteger(Number(serverMessageId))) {
        throw new TypeError('serverMessageId is outside the supported range')
    }
    if (typeof newsletterName !== 'string' || !newsletterName.trim()) {
        throw new TypeError('newsletterName is required')
    }
    if (!Array.isArray(polygonVertices) || polygonVertices.length < 3 ||
        polygonVertices.some(point => !Number.isFinite(point?.x) || !Number.isFinite(point?.y))) {
        throw new TypeError('polygonVertices must contain at least three finite { x, y } points')
    }

    return [{
        polygonVertices: polygonVertices.map(({ x, y }) => ({ x, y })),
        newsletter: {
            newsletterJid,
            serverMessageId: Number(serverMessageId),
            newsletterName: newsletterName.trim(),
            contentType: WAProto_1.proto.ContextInfo.ForwardedNewsletterMessageInfo.ContentType.UPDATE,
            ...(accessibilityText ? { accessibilityText: String(accessibilityText) } : {})
        }
    }]
}
exports.getMediaChannelAnnotations = getMediaChannelAnnotations
