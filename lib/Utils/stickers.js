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

// UPLOAD_STICKER peer-data operation (WA Web capture 2026-12-24): when a
// favorite/recent sticker media URL has expired, WA Web asks the phone to
// re-upload it: peerDataOperationRequestType UPLOAD_STICKER (0) with one
// requestStickerReupload entry per sticker, fileSha256 as the base64
// fileHash string. The phone answers with a
// PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE whose
// peerDataOperationResult entries carry a fresh stickerMessage
// (new url/directPath/mediaKey) plus mediaUploadResult.
const stickerFileHash = (sticker) => {
    if (!sticker) return undefined
    if (typeof sticker === 'string') return sticker
    return sticker.fileHash || b64(sticker.fileSha256)
}

const buildStickerReuploadRequest = (stickers) => {
    const list = Array.isArray(stickers) ? stickers : [stickers]
    const hashes = [...new Set(list.map(stickerFileHash).filter(Boolean))]
    if (!hashes.length) {
        const error = new Error('requestStickerReupload requires at least one sticker or fileHash')
        error.statusCode = 400
        throw error
    }
    for (const hash of hashes) {
        if (Buffer.from(hash, 'base64').length !== 32) {
            const error = new Error(`requestStickerReupload: fileHash is not a base64 SHA-256: ${hash}`)
            error.statusCode = 400
            throw error
        }
    }
    return {
        peerDataOperationRequestType: 0, // UPLOAD_STICKER
        requestStickerReupload: hashes.map(fileSha256 => ({ fileSha256 }))
    }
}

// peerDataOperationResult entries -> normalized stickers with fresh media
// (live 2026-12-24: phone may answer a hash-only stickerMessage with no
// url/directPath when it cannot re-upload; that counts as missing)
const parseStickerReuploadResults = (results) => dedupe((results || [])
    .filter(result => result?.stickerMessage?.url || result?.stickerMessage?.directPath)
    .map(result => normalizeSticker(result.stickerMessage, {
        fileHash: b64(result.stickerMessage.fileSha256)
    })))

// WhatsApp media URLs carry their expiry as oe=<hex epoch seconds>;
// a sticker without url/directPath cannot be downloaded at all.
const isStickerUrlExpired = (sticker, nowSeconds = Math.floor(Date.now() / 1000)) => {
    if (!sticker?.url && !sticker?.directPath) return true
    const match = /[?&]oe=([0-9a-fA-F]+)/.exec(sticker.url || sticker.directPath || '')
    if (!match) return false
    return parseInt(match[1], 16) <= nowSeconds
}

// fresh url/directPath/mediaKey from the reupload, identity fields kept
const mergeReuploadedStickers = (stickers, reuploaded) => {
    const fresh = new Map((reuploaded || []).map(s => [s.fileHash, s]))
    return (stickers || []).map(sticker => {
        const update = fresh.get(sticker.fileHash)
        return update ? { ...sticker, ...update, isFavorite: sticker.isFavorite, timestamp: sticker.timestamp } : sticker
    })
}

exports.normalizeSticker = normalizeSticker
exports.normalizeStickerList = normalizeStickerList
exports.parseFavoriteStickers = parseFavoriteStickers
exports.parseRemovedRecentStickers = parseRemovedRecentStickers
exports.stickerFileHash = stickerFileHash
exports.buildStickerReuploadRequest = buildStickerReuploadRequest
exports.parseStickerReuploadResults = parseStickerReuploadResults
exports.isStickerUrlExpired = isStickerUrlExpired
exports.mergeReuploadedStickers = mergeReuploadedStickers
