"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const CAPTIONED_MEDIA = ['imageMessage', 'videoMessage', 'documentMessage']
/**
 * Merge an incoming edit into stored content (#3398): a caption-only media
 * edit keeps the original media (url/mediaKey/...) and only changes caption,
 * instead of replacing the media with the caption-only stub.
 */
const mergeEditedContent = (original, edited) => {
    if (!original || !edited || typeof original !== 'object' || typeof edited !== 'object') return edited
    for (const media of CAPTIONED_MEDIA) {
        if (original[media] && edited[media]) {
            const caption = edited[media].caption
            if (!caption) return original
            return { ...original, [media]: { ...original[media], caption, ...(edited[media].contextInfo ? { contextInfo: edited[media].contextInfo } : {}) } }
        }
    }
    return edited
}
exports.mergeEditedContent = mergeEditedContent
exports.CAPTIONED_MEDIA = CAPTIONED_MEDIA
