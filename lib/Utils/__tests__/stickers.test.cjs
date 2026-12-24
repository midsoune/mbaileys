"use strict"
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseFavoriteStickers, parseRemovedRecentStickers, normalizeStickerList } = require('../stickers')
const { processHistoryMessage } = require('../history')
const { proto } = require('../../../WAProto')

const mutations = [
    { index: ['favoriteSticker', 'hashA='], operation: 'SET', action: { timestamp: 100, stickerAction: { url: 'https://x/a', directPath: '/a', mimetype: 'image/webp', width: 512, height: 512, fileLength: 1234, isFavorite: true } } },
    { index: ['favoriteSticker', 'hashB='], operation: 'SET', action: { timestamp: 200, stickerAction: { url: 'https://x/b', isFavorite: false } } },
    { index: ['favoriteSticker', 'hashC='], operation: 'SET', action: { timestamp: 300, stickerAction: { url: 'https://x/c', isFavorite: true, isLottie: true } } },
    { index: ['removeRecentSticker', 'hashR='], operation: 'SET', action: { removeRecentStickerAction: { lastStickerSentTs: 50 } } },
    { index: ['pin', 'x@s.whatsapp.net'], operation: 'SET', action: { pinAction: { pinned: true } } }
]

test('parseFavoriteStickers keeps isFavorite=true only, newest first', () => {
    const stickers = parseFavoriteStickers(mutations)
    assert.deepEqual(stickers.map(s => s.fileHash), ['hashC=', 'hashA='])
    assert.equal(stickers[0].isLottie, true)
    assert.equal(stickers[1].fileLength, 1234)
    assert.equal(stickers[1].isFavorite, true)
})

test('parseRemovedRecentStickers lists removed hashes', () => {
    assert.deepEqual(parseRemovedRecentStickers(mutations), ['hashR='])
})

test('history sync carries recent + favorite stickers normalized', () => {
    const fileSha256 = Buffer.alloc(32, 7)
    const result = processHistoryMessage({
        syncType: proto.HistorySync.HistorySyncType.NON_BLOCKING_DATA,
        conversations: [],
        recentStickers: [{ fileSha256, directPath: '/r', mimetype: 'image/webp', fileLength: 99, weight: 3, lastStickerSentTs: 1700000000 }],
        favoriteStickers: [{ fileSha256: Buffer.alloc(32, 9), directPath: '/f' }]
    })
    assert.equal(result.recentStickers.length, 1)
    assert.equal(result.recentStickers[0].fileHash, fileSha256.toString('base64'))
    assert.equal(result.recentStickers[0].weight, 3)
    assert.equal(result.recentStickers[0].lastStickerSentTs, 1700000000)
    assert.equal(result.favoriteStickers.length, 1)
    assert.equal(result.favoriteStickers[0].isFavorite, true)
})

test('normalizeStickerList dedupes by fileHash', () => {
    const list = normalizeStickerList([{ directPath: '/a' }, { directPath: '/a' }])
    assert.equal(list.length, 1)
})

const { buildStickerReuploadRequest, parseStickerReuploadResults, isStickerUrlExpired, mergeReuploadedStickers } = require('../stickers')

test('buildStickerReuploadRequest matches WA Web UPLOAD_STICKER shape', () => {
    const hashA = Buffer.alloc(32, 1).toString('base64')
    const hashB = Buffer.alloc(32, 2).toString('base64')
    const request = buildStickerReuploadRequest([{ fileHash: hashA }, hashB, { fileHash: hashA }])
    assert.equal(request.peerDataOperationRequestType, 0)
    assert.deepEqual(request.requestStickerReupload, [{ fileSha256: hashA }, { fileSha256: hashB }])
    // single sticker / hash, and fileSha256 Buffer form
    assert.deepEqual(buildStickerReuploadRequest(hashA).requestStickerReupload, [{ fileSha256: hashA }])
    assert.deepEqual(
        buildStickerReuploadRequest({ fileSha256: Buffer.alloc(32, 1) }).requestStickerReupload,
        [{ fileSha256: hashA }])
    assert.throws(() => buildStickerReuploadRequest([]), /at least one/)
    assert.throws(() => buildStickerReuploadRequest('not-a-hash'), /base64 SHA-256/)
})

test('parseStickerReuploadResults normalizes fresh stickerMessage entries', () => {
    const fileSha256 = Buffer.alloc(32, 3)
    const stickers = parseStickerReuploadResults([
        { mediaUploadResult: 1, stickerMessage: { fileSha256, url: 'https://x/new', directPath: '/new', mimetype: 'image/webp', mediaKey: Buffer.alloc(32, 4) } },
        { stickerMessage: { fileSha256: Buffer.alloc(32, 9) } },
        { placeholderMessageResendResponse: {} },
        {}
    ])
    assert.equal(stickers.length, 1)
    assert.equal(stickers[0].fileHash, fileSha256.toString('base64'))
    assert.equal(stickers[0].url, 'https://x/new')
    assert.equal(stickers[0].directPath, '/new')
})

test('isStickerUrlExpired reads oe= hex expiry, missing media counts expired', () => {
    const now = 1700000000
    assert.equal(isStickerUrlExpired({ url: `https://x/a?oe=${(now - 10).toString(16)}` }, now), true)
    assert.equal(isStickerUrlExpired({ url: `https://x/a?oe=${(now + 10000).toString(16)}` }, now), false)
    assert.equal(isStickerUrlExpired({ url: 'https://x/a' }, now), false)
    assert.equal(isStickerUrlExpired({ fileHash: 'h' }, now), true)
})

test('mergeReuploadedStickers swaps media fields, keeps favorite identity', () => {
    const merged = mergeReuploadedStickers(
        [{ fileHash: 'a', url: 'old', isFavorite: true, timestamp: 5 }, { fileHash: 'b', url: 'keep' }],
        [{ fileHash: 'a', url: 'new', directPath: '/new' }])
    assert.equal(merged[0].url, 'new')
    assert.equal(merged[0].isFavorite, true)
    assert.equal(merged[0].timestamp, 5)
    assert.equal(merged[1].url, 'keep')
})
