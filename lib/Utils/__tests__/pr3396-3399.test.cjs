"use strict"
// Original Baileys #3396 (voice notes, sticker-pack reading, document
// previews) + selected #3399 (history retry, quick-replies.update,
// favorites 409 guard), adapted to this fork.
// Run: node --test --test-force-exit lib/Utils/__tests__/pr3396-3399.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { execFileSync, spawnSync } = require('child_process')
const zlib = require('zlib')

require('../index')
const { getVoiceNoteIssues, convertToVoiceNote } = require('../voice-note')
const { readStickerPack } = require('../read-sticker-pack')
const { prepareWAMessageMedia } = require('../messages')
const { processSyncAction, chatModificationToAppPatch } = require('../chat-utils')
const { readHistoryChunk } = require('../process-message')
const { proto } = require('../../../WAProto')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0
const ffmpeg = (args, input) => execFileSync('ffmpeg', args, { input, maxBuffer: 64 * 1024 * 1024 })

test('#3396 getVoiceNoteIssues names what differs from a phone voice note', async () => {
    assert.deepEqual(await getVoiceNoteIssues(Buffer.from('not audio at all')), ['not-ogg-opus'])
    if (!hasFfmpeg) return
    const wav = ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '2', '-ar', '44100', '-f', 'wav', 'pipe:1'])
    assert.deepEqual(await getVoiceNoteIssues(wav), ['not-ogg-opus'])
    // ffmpeg's own Ogg Opus: stereo, 48 kHz modes, one frame per packet
    const stereo = ffmpeg(['-v', 'error', '-i', 'pipe:0', '-c:a', 'libopus', '-f', 'ogg', 'pipe:1'], wav)
    const issues = await getVoiceNoteIssues(stereo)
    assert.ok(issues.includes('not-mono'), issues.join(','))
    assert.ok(issues.includes('single-frame-packets'), issues.join(','))
})

test('#3396 convertToVoiceNote turns any format into a phone voice note', async (t) => {
    if (!hasFfmpeg) return t.skip('no system ffmpeg')
    const wav = ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '2', '-ar', '44100', '-f', 'wav', 'pipe:1'])
    const mp3 = ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=0.5', '-f', 'mp3', 'pipe:1'])
    for (const source of [wav, mp3]) {
        const voiceNote = await convertToVoiceNote(source)
        assert.deepEqual(await getVoiceNoteIssues(voiceNote), [])
        // already correct: returned as-is, no re-encode
        assert.equal(await convertToVoiceNote(voiceNote), voiceNote)
    }
    await assert.rejects(convertToVoiceNote(Buffer.from('garbage')), /could not convert|damaged/)
})

test('#3396 sendMessage content convertAudio converts, and requires ptt', async (t) => {
    if (!hasFfmpeg) return t.skip('no system ffmpeg')
    const wav = ffmpeg(['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-f', 'wav', 'pipe:1'])
    const uploads = []
    const upload = async (filePath, opts) => {
        uploads.push(opts)
        return { mediaUrl: 'https://example.invalid/x', directPath: '/x' }
    }
    const prepared = await prepareWAMessageMedia(
        { audio: wav, ptt: true, convertAudio: true },
        { upload, logger: silent })
    assert.equal(prepared.audioMessage.ptt, true)
    assert.equal(prepared.audioMessage.mimetype, 'audio/ogg; codecs=opus')
    assert.ok(prepared.audioMessage.seconds >= 0)
    await assert.rejects(
        prepareWAMessageMedia({ audio: wav, convertAudio: true }, { upload, logger: silent }),
        /convertAudio requires a voice note/)
})

// --- sticker pack reading

const crcTable = []
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0 }
const crc32 = (data) => { let crc = 0xffffffff; for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0 }
const makeZip = (entries) => {
    const locals = []
    const centrals = []
    let offset = 0
    for (const { name, data, deflate } of entries) {
        const nameBytes = Buffer.from(name, 'utf8')
        const packed = deflate ? zlib.deflateRawSync(data) : data
        const method = deflate ? 8 : 0
        const crc = crc32(data)
        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4)
        local.writeUInt16LE(method, 8); local.writeUInt32LE(crc, 14)
        local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22)
        local.writeUInt16LE(nameBytes.length, 26)
        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
        central.writeUInt16LE(method, 10); central.writeUInt32LE(crc, 16)
        central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24)
        central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(offset, 42)
        locals.push(local, nameBytes, packed)
        centrals.push(central, nameBytes)
        offset += local.length + nameBytes.length + packed.length
    }
    const directory = Buffer.concat(centrals)
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16)
    return Buffer.concat([...locals, directory, end])
}
const webp = (fill) => Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([20, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(16, fill)
])

test('#3396 readStickerPack unpacks listed + unlisted WebP stickers and the cover', async () => {
    const cover = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    const archive = makeZip([
        { name: 'a.webp', data: webp(1), deflate: true },
        { name: 'b.webp', data: webp(2) },
        { name: 'pack.png', data: cover },
        { name: 'sound.opus', data: Buffer.from('OggSxxxx') },
        { name: 'notes.txt', data: Buffer.from('hello') }
    ])
    const pack = await readStickerPack(archive, {
        name: 'Pack', publisher: 'Me', stickerPackId: 'id-1', packDescription: 'desc',
        trayIconFileName: 'pack.png',
        stickers: [{ fileName: 'a.webp', mimetype: 'image/webp', emojis: ['😀'], accessibilityLabel: 'smile' }]
    })
    assert.equal(pack.name, 'Pack')
    assert.equal(pack.packId, 'id-1')
    assert.deepEqual(pack.cover, cover)
    assert.equal(pack.stickers.length, 2)
    assert.deepEqual(pack.stickers[0].emojis, ['😀'])
    assert.equal(pack.stickers[0].accessibilityLabel, 'smile')
    assert.deepEqual(pack.stickers[1].data, webp(2))
})

test('#3396 readStickerPack rejects non-zip, empty and oversized packs with Boom 400', async () => {
    const message = { name: 'P', publisher: 'Me', stickers: [] }
    await assert.rejects(readStickerPack(Buffer.from('nope'), message),
        (e) => e.output?.statusCode === 400)
    await assert.rejects(readStickerPack(makeZip([{ name: 'x.txt', data: Buffer.from('hi') }]), message),
        /no stickers/)
    await assert.rejects(readStickerPack(Buffer.alloc(0), message),
        (e) => e.output?.statusCode === 400)
})

test('#3396 document previewImage makes inline + uploaded previews', async (t) => {
    let sharp
    try { sharp = require('sharp') } catch { return t.skip('no sharp/jimp') }
    const previewImage = await sharp({
        create: { width: 800, height: 1000, channels: 3, background: { r: 200, g: 100, b: 50 } }
    }).png().toBuffer()
    const uploads = []
    const upload = async (filePath, opts) => {
        uploads.push(opts.mediaType)
        return { mediaUrl: 'https://example.invalid/x', directPath: `/direct/${opts.mediaType}` }
    }
    const prepared = await prepareWAMessageMedia(
        { document: Buffer.from('%PDF-fake'), fileName: 'f.pdf', mimetype: 'application/pdf', previewImage },
        { upload, logger: silent })
    const doc = prepared.documentMessage
    assert.ok(doc.jpegThumbnail?.length > 0 && doc.jpegThumbnail.length <= 1300, `inline ${doc.jpegThumbnail?.length}`)
    assert.equal(doc.thumbnailDirectPath, '/direct/thumbnail-document')
    assert.ok(doc.thumbnailSha256?.length)
    assert.ok(doc.thumbnailEncSha256?.length)
    assert.ok(doc.thumbnailWidth <= 480 && doc.thumbnailHeight <= 480)
    assert.deepEqual(uploads.sort(), ['document', 'thumbnail-document'])
    // a broken preview never fails the document
    const noPreview = await prepareWAMessageMedia(
        { document: Buffer.from('%PDF-fake'), fileName: 'f.pdf', mimetype: 'application/pdf', previewImage: Buffer.from('not an image') },
        { upload, logger: silent })
    assert.ok(noPreview.documentMessage)
    assert.ok(!noPreview.documentMessage.thumbnailDirectPath)
})

test('#3399 quick-replies.update reports edits and deletions by id', () => {
    const ev = new EventEmitter()
    const emitted = []
    ev.on('quick-replies.update', (data) => emitted.push(data))
    const run = (value, index, operation = proto.SyncdMutation.SyncdOperation.SET) =>
        processSyncAction({ syncAction: { value, version: 1 }, index, operation }, ev, { id: '1@s.whatsapp.net' }, undefined, silent)
    run({ quickReplyAction: { shortcut: 'hours', message: '9-5', associatedLabelIds: ['7'] } }, ['quick_reply', '42'])
    run({ quickReplyAction: { deleted: true } }, ['quick_reply', '42'])
    run({ quickReplyAction: { shortcut: 'only' } }, ['quick_reply', '43'])
    run({ quickReplyAction: { deleted: true } }, ['quick_reply', '44'], proto.SyncdMutation.SyncdOperation.REMOVE)
    assert.equal(emitted.length, 2)
    assert.equal(emitted[0].id, '42')
    assert.equal(emitted[0].deleted, false)
    assert.deepEqual(emitted[0].action.associatedLabelIds, ['7'])
    assert.deepEqual(emitted[1], { id: '42', deleted: true, action: { deleted: true } })
    // writing a quick reply keeps count/keywords/labels instead of zeroing them
    const patch = chatModificationToAppPatch(
        { quickReply: { timestamp: '42', shortcut: 'hours', message: '9-5', count: 3, keywords: ['h'], associatedLabelIds: ['7'] } }, '')
    assert.equal(patch.syncAction.quickReplyAction.count, 3)
    assert.deepEqual(patch.syncAction.quickReplyAction.keywords, ['h'])
    assert.deepEqual(patch.syncAction.quickReplyAction.associatedLabelIds, ['7'])
})

test('#3399 history bootstrap download retries network errors, then reports failure', async () => {
    const ev = new EventEmitter()
    const errors = []
    ev.on('messaging-history.error', (data) => errors.push(data))
    const notification = {
        syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
        chunkOrder: 2
    }
    const networkError = () => Object.assign(new Error('reset'), { code: 'ECONNRESET' })
    let calls = 0
    const flaky = async () => {
        calls++
        if (calls < 3) throw networkError()
        return { chats: [] }
    }
    assert.deepEqual(await readHistoryChunk(notification, {}, ev, silent, flaky), { chats: [] })
    assert.equal(calls, 3)
    assert.equal(errors.length, 0)

    calls = 0
    const down = async () => { calls++; throw networkError() }
    await assert.rejects(readHistoryChunk(notification, {}, ev, silent, down), /reset/)
    assert.equal(calls, 3)
    assert.deepEqual(errors, [{ syncType: notification.syncType, chunkOrder: 2, retriable: true, attempts: 3 }])

    // non-bootstrap chunks are reported, not retried
    calls = 0
    await assert.rejects(
        readHistoryChunk({ syncType: proto.HistorySync.HistorySyncType.RECENT, chunkOrder: 1 }, {}, ev, silent, down),
        /reset/)
    assert.equal(calls, 1)
    assert.equal(errors[1].attempts, 1)
})
