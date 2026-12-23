'use strict'
// Upstream #3307/#3325/#3327/#3314/#3313 ports (trimmed). Run: node --test lib/Utils/__tests__/media-cache-invite-3307-3327.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

const { proto } = require('../../../WAProto')
const { prepareWAMessageMedia, generateWAMessageContent } = require('../messages')

const tmpFile = (name, content) => {
    const file = path.join(os.tmpdir(), `mbaileys-3303b-${process.pid}-${name}`)
    fs.writeFileSync(file, content)
    return file
}

const harness = () => {
    const store = new Map()
    let uploads = 0
    const options = {
        upload: async () => {
            uploads++
            return { mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/x' }
        },
        mediaCache: {
            get: key => store.get(key),
            set: (key, value) => void store.set(key, value),
            del: key => void store.delete(key),
            flushAll: () => store.clear()
        }
    }
    return { store, options, uploads: () => uploads }
}

const roundtrip = msg => proto.Message.decode(proto.Message.encode(msg).finish())

test('cached document does not leak caption/contextInfo, entry itself is stripped', async () => {
    const { store, options, uploads } = harness()
    const document = { url: tmpFile('doc.pdf', '%PDF-1.4') }
    const first = await prepareWAMessageMedia(
        { document, mimetype: 'application/pdf', fileName: 'a.pdf', caption: 'for Alice', contextInfo: { mentionedJid: ['15550000002@s.whatsapp.net'], isForwarded: true } },
        options
    )
    assert.equal(first.documentMessage.caption, 'for Alice')
    const [entry] = [...store.values()]
    assert.ok(!proto.Message.decode(entry).documentMessage.caption, 'strip-on-write')

    const second = await prepareWAMessageMedia({ document, mimetype: 'application/pdf' }, options)
    assert.equal(uploads(), 1)
    assert.equal(second.documentMessage.directPath, '/x')
    assert.ok(!second.documentMessage.caption)
    assert.deepEqual(second.documentMessage.contextInfo?.mentionedJid ?? [], [])
    assert.equal(second.documentMessage.fileName, 'a.pdf', 'cached fileName kept, not default file')
})

test('view-once sends no thumbnail and uses a separate cache key', async () => {
    const { options, uploads } = harness()
    const image = { url: tmpFile('img.jpg', 'not a real image') }
    const plain = await prepareWAMessageMedia({ image, jpegThumbnail: 'AAAA', caption: 'hi' }, options)
    assert.ok(plain.imageMessage.jpegThumbnail?.length)
    const viewOnce = await prepareWAMessageMedia(
        { image, jpegThumbnail: 'AAAA', thumbnailDirectPath: '/t', viewOnce: true, width: 1, height: 1 },
        options
    )
    assert.equal(uploads(), 2, 'view-once not served the plain entry')
    assert.ok(!viewOnce.imageMessage.jpegThumbnail?.length)
    assert.ok(!viewOnce.imageMessage.thumbnailDirectPath)
    assert.ok(!viewOnce.imageMessage.caption)
    assert.equal(viewOnce.imageMessage.viewOnce, true)
})

test('cached audio does not become a voice note or keep the background color', async () => {
    const { options, uploads } = harness()
    const audio = { url: tmpFile('aud.ogg', 'not real audio') }
    const base = { audio, mimetype: 'audio/ogg; codecs=opus', seconds: 1, waveform: new Uint8Array(64) }
    const first = await prepareWAMessageMedia({ ...base, ptt: true, backgroundArgb: 0xff112233 }, options)
    assert.equal(first.audioMessage.ptt, true)
    const second = await prepareWAMessageMedia(base, options)
    assert.equal(uploads(), 1)
    assert.ok(!second.audioMessage.ptt)
    assert.ok(!second.audioMessage.backgroundArgb)
})

test('gifAttribution defaults to NONE for GIFs only, caller value kept', async () => {
    const { options } = harness()
    const video = { url: tmpFile('vid.mp4', 'not a real video') }
    const gif = await prepareWAMessageMedia({ video, gifPlayback: true, jpegThumbnail: 'AAAA', seconds: 1, width: 1, height: 1 }, options)
    assert.equal(gif.videoMessage.gifAttribution, proto.Message.VideoMessage.Attribution.NONE)
    const attributed = await prepareWAMessageMedia(
        { video: Buffer.from('x'), gifPlayback: true, gifAttribution: proto.Message.VideoMessage.Attribution.KLIPY, accessibilityLabel: 'a cat', jpegThumbnail: 'AAAA' },
        options
    )
    assert.equal(roundtrip(attributed).videoMessage.gifAttribution, proto.Message.VideoMessage.Attribution.KLIPY)
    assert.equal(roundtrip(attributed).videoMessage.accessibilityLabel, 'a cat')
    const plain = await prepareWAMessageMedia({ video: Buffer.from('x'), jpegThumbnail: 'AAAA' }, options)
    assert.ok(plain.videoMessage.gifAttribution == null)
})

test('legacy ptv-shaped cache entry is returned in the requested shape', async () => {
    const { store, options, uploads } = harness()
    const video = { url: tmpFile('ptv.mp4', 'not a real video') }
    const base = { video, jpegThumbnail: 'AAAA', seconds: 1, width: 1, height: 1 }
    await prepareWAMessageMedia({ ...base, caption: 'note' }, options)
    for (const [key, value] of store) {
        const obj = proto.Message.decode(value)
        obj.ptvMessage = obj.videoMessage
        delete obj.videoMessage
        store.set(key, Buffer.from(proto.Message.encode(obj).finish()))
    }
    const second = await prepareWAMessageMedia(base, options)
    assert.equal(uploads(), 1)
    assert.equal(second.videoMessage.directPath, '/x')
    assert.ok(!second.ptvMessage)
    assert.ok(!second.videoMessage.caption)
})

test('stickerSentTs is stamped per send and emojis do not leak from cache', async () => {
    const { store, options, uploads } = harness()
    const webp = Buffer.from('RIFF\x1a\0\0\0WEBPVP8L\x0d\0\0\0\x2f\0\0\0\x10\x07\x10\x11\x11\x88\x88\xfe\x07\0', 'latin1')
    const sticker = { url: tmpFile('sticker.webp', webp) }
    const before = Date.now()
    const first = await prepareWAMessageMedia({ sticker, emojis: 'x' }, options)
    assert.ok(Number(first.stickerMessage.stickerSentTs) >= before)
    for (const [key, value] of store) {
        const obj = proto.Message.decode(value)
        assert.ok(!obj.stickerMessage.stickerSentTs, 'strip-on-write')
        obj.stickerMessage.stickerSentTs = 1
        store.set(key, Buffer.from(proto.Message.encode(obj).finish()))
    }
    const second = await prepareWAMessageMedia({ sticker }, options)
    assert.equal(uploads(), 1)
    assert.ok(Number(second.stickerMessage.stickerSentTs) > 1)
    assert.ok(!second.stickerMessage.emojis)
})

test('cache entry with missing or future mediaKeyTimestamp is re-uploaded', async () => {
    const { store, options, uploads } = harness()
    const image = { url: tmpFile('ts.jpg', 'not a real image') }
    const base = { image, jpegThumbnail: 'AAAA' }
    await prepareWAMessageMedia(base, options)
    const mutate = fn => {
        for (const [key, value] of store) {
            const obj = proto.Message.decode(value)
            fn(obj.imageMessage)
            store.set(key, Buffer.from(proto.Message.encode(obj).finish()))
        }
    }
    mutate(m => { m.mediaKeyTimestamp = Math.floor(Date.now() / 1000) + 3600 })
    await prepareWAMessageMedia(base, options)
    assert.equal(uploads(), 2, 'future timestamp')
    mutate(m => { delete m.mediaKeyTimestamp })
    await prepareWAMessageMedia(base, options)
    assert.equal(uploads(), 3, 'missing timestamp')
})

test('group invite without a picture still sends; caller thumbnail/groupType win', async () => {
    const invite = { jid: '120363000000000000@g.us', code: 'INVITE123', expiration: 1700000000, name: 'Weekend Hike', caption: 'Join' }
    let warned = 0
    const noPic = await generateWAMessageContent(
        { groupInvite: invite },
        { getProfilePicUrl: async () => { throw new Error('item-not-found') }, logger: { warn: () => warned++ } }
    )
    assert.equal(noPic.groupInviteMessage.groupJid, invite.jid)
    assert.equal(noPic.groupInviteMessage.inviteCode, 'INVITE123')
    assert.ok(!noPic.groupInviteMessage.jpegThumbnail)
    assert.equal(warned, 1)

    let fetched = 0
    const thumb = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
    const withThumb = await generateWAMessageContent(
        { groupInvite: { ...invite, jpegThumbnail: thumb.toString('base64'), groupType: proto.Message.GroupInviteMessage.GroupType.PARENT } },
        { getProfilePicUrl: async () => { fetched++; return undefined } }
    )
    assert.equal(fetched, 0)
    assert.deepEqual(Buffer.from(withThumb.groupInviteMessage.jpegThumbnail), thumb)
    assert.equal(withThumb.groupInviteMessage.groupType, proto.Message.GroupInviteMessage.GroupType.PARENT)

    const admin = await generateWAMessageContent(
        { adminInvite: { jid: '120363000000000001@newsletter', name: 'News', caption: 'Join', expiration: 1700000000 } },
        { getProfilePicUrl: async () => { throw new Error('item-not-found') }, logger: { warn: () => {} } }
    )
    assert.equal(admin.newsletterAdminInviteMessage.newsletterJid, '120363000000000001@newsletter')
    assert.ok(!admin.newsletterAdminInviteMessage.jpegThumbnail)
})

test('#3313 missing parts are wired in messages-send', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../Socket/messages-send.js'), 'utf8')
    for (const name of ['POLL_ADD_OPTION', 'POLL_EDIT', 'MESSAGE_UNSCHEDULE', 'AI_METADATA_OPERATION', 'GROUP_ROOT_KEY_REQUEST', 'MEMBERSHIP_FORM_KEY_FINGERPRINT_VERIFICATION', 'GROUP_ROOT_KEY_SHARE']) {
        assert.ok(src.includes(name), name)
    }
    assert.ok(src.includes("{ polltype: 'edit'"))
    assert.ok(src.includes("{ context_source: 'event_invitation'"))
    assert.match(src, /SecretEncType\.POLL_EDIT\) \{\s+return 'poll'/)
})
