"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
// inline: requiring generics here creates a cycle (generics -> ... -> history -> stickers)
const toNumber = (t) => {
    if (typeof t === 'object' && t) {
        if ('toNumber' in t) return t.toNumber()
        if (typeof t.low === 'number') return (t.high || 0) * 4294967296 + (t.low >>> 0)
        return 0
    }
    return t || 0
}

const b64 = (value) => {
    if (!value) return undefined
    if (typeof value === 'string') return value
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return buf.length ? buf.toString('base64') : undefined
}
const buf = (value) => {
    if (!value) return undefined
    const out = Buffer.isBuffer(value) ? value : Buffer.from(value)
    return out.length ? out : undefined
}
const num = (value) => {
    const n = Number(toNumber(value))
    return Number.isFinite(n) && n > 0 ? n : undefined
}

// One shape for both sources: HistorySync StickerMetadata (recent/favorite
// at pairing) and app-state StickerAction (favoriteSticker mutations in
// regular_low). fileHash is the base64 SHA-256 WhatsApp keys stickers by.
const normalizeSticker = (sticker, extra = {}) => {
    if (!sticker) return null
    const out = {
        fileHash: extra.fileHash || b64(sticker.fileSha256),
        url: sticker.url || undefined,
        directPath: sticker.directPath || undefined,
        mimetype: sticker.mimetype || 'image/webp',
        width: sticker.width || undefined,
        height: sticker.height || undefined,
        fileLength: num(sticker.fileLength),
        mediaKey: buf(sticker.mediaKey),
        fileEncSha256: buf(sticker.fileEncSha256),
        isFavorite: extra.isFavorite ?? sticker.isFavorite,
        isLottie: !!sticker.isLottie,
        isAvatarSticker: !!sticker.isAvatarSticker,
        imageHash: sticker.imageHash || undefined,
        weight: sticker.weight || undefined,
        lastStickerSentTs: num(sticker.lastStickerSentTs),
        timestamp: extra.timestamp,
        audio: sticker.audio || undefined
    }
    for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key]
    return out
}

const dedupe = (stickers) => {
    const byHash = new Map()
    for (const sticker of stickers || []) {
        if (!sticker) continue
        const key = sticker.fileHash || sticker.directPath || sticker.url
        if (!key) continue
        byHash.delete(key)
        byHash.set(key, sticker)
    }
    return [...byHash.values()]
}

// regular_low mutations: index ['favoriteSticker', fileHash], value
// stickerAction. Unfavorite is a SET with isFavorite=false, never REMOVE.
const parseFavoriteStickers = (mutations) => {
    const stickers = []
    for (const mutation of mutations || []) {
        if (mutation.index?.[0] !== 'favoriteSticker') continue
        const action = mutation.action?.stickerAction
        if (!action || action.isFavorite === false || mutation.operation === 'REMOVE') continue
        stickers.push(normalizeSticker(action, {
            fileHash: mutation.index[1],
            isFavorite: true,
            timestamp: num(mutation.action?.timestamp)
        }))
    }
    return dedupe(stickers).sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
}

// regular_low mutations: index ['removeRecentSticker', fileHash]. Recent
// stickers themselves only arrive in history sync; this is the removal list.
const parseRemovedRecentStickers = (mutations) => {
    const removed = []
    for (const mutation of mutations || []) {
        if (mutation.index?.[0] !== 'removeRecentSticker') continue
        if (mutation.index[1]) removed.push(mutation.index[1])
    }
    return [...new Set(removed)]
}

const normalizeStickerList = (stickers, extra = {}) =>
    dedupe((stickers || []).map(s => normalizeSticker(s, extra)))

exports.normalizeSticker = normalizeSticker
exports.normalizeStickerList = normalizeStickerList
exports.parseFavoriteStickers = parseFavoriteStickers
exports.parseRemovedRecentStickers = parseRemovedRecentStickers
