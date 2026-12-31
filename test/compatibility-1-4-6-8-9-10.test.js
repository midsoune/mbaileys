'use strict'
// Compatibility fixes 1,4,6 and unification 8,9,10 with the original.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
require('../lib') // production entry first: circular requires settle like real use
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this } }
const tick = async () => { await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)) }

test('1: missing server tc-token lifetime stays unknown, deletion waits 26 weeks', () => {
    const { parseTcTokenLifetime, canDeleteTcToken } = require('../lib/Utils/tc-token-utils')
    assert.equal(parseTcTokenLifetime(null, null), undefined)
    assert.equal(parseTcTokenLifetime('604800', null), undefined)
    assert.equal(parseTcTokenLifetime('x', '26'), undefined)
    assert.deepEqual(parseTcTokenLifetime('604800', '26'), { duration: 604800, buckets: 26 })
    const now = Math.floor(Date.now() / 1000)
    const weeksAgo = (w) => (Math.floor(now / 604800) - w) * 604800
    // what fetchProps now stores when the server sent nothing:
    assert.equal(canDeleteTcToken(weeksAgo(25), parseTcTokenLifetime(null, null), now), false)
    assert.equal(canDeleteTcToken(weeksAgo(5), parseTcTokenLifetime(undefined, undefined), now), false)
})

test('4: outbound retry cache read failure is per-id, siblings continue', () => {
    const recv = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-recv.js'), 'utf8')
    const accept = recv.slice(recv.indexOf('const acceptRetryIds'), recv.indexOf('const isAllowedGroupHistoryRetry'))
    assert.match(accept, /try \{\s*allowed = await willSendMessageAgain/)
    assert.match(accept, /failed to read the resend count, not resending this one/)
    assert.match(accept, /continue/)
})

test('6: async error handler rejection is logged with creds.update context, not unhandled', async () => {
    const { makeEventBuffer } = require('../lib/Utils/event-buffer')
    const errors = []
    const ev = makeEventBuffer({ ...logger, error: (obj, msg) => errors.push({ obj, msg }) })
    let context
    ev.on('error', async (err, ctx) => { context = ctx; throw new Error('handler gone') })
    ev.on('creds.update', async () => { throw new Error('save failed') })
    ev.emit('creds.update', {})
    await tick(); await tick()
    assert.equal(context.event, 'creds.update')
    assert.equal(errors.length, 1)
    assert.equal(errors[0].msg, 'an error listener failed')
    assert.equal(errors[0].obj.event, 'creds.update')
    assert.equal(errors[0].obj.originalError.message, 'save failed')
})

test('6: sync error handler throw is logged too, once error listener removed after use', async () => {
    const { makeEventBuffer } = require('../lib/Utils/event-buffer')
    const errors = []
    const ev = makeEventBuffer({ ...logger, error: (obj, msg) => errors.push(msg) })
    let calls = 0
    ev.once('error', () => { calls++; throw new Error('sync gone') })
    ev.on('messages.upsert', async () => { throw new Error('db gone') })
    ev.emit('messages.upsert', { messages: [], type: 'notify' })
    await tick(); await tick()
    ev.emit('messages.upsert', { messages: [], type: 'notify' })
    await tick(); await tick()
    assert.equal(calls, 1)
    assert.deepEqual(errors, ['an error listener failed', 'an async listener failed'])
})

test('8: key.device alias, WADeviceId, channels/bots undefined, sent consistent', () => {
    const { WADeviceId, markFromThis } = require('../lib/Utils/process-message')
    assert.deepEqual({ ...WADeviceId }, { PRIMARY: 0, COEXISTENCE: 99 })
    const me = { id: '15551234567:34@s.whatsapp.net' }
    const phone = markFromThis({ key: { remoteJid: '15551234567@s.whatsapp.net', fromMe: true, id: 'a' } }, me)
    assert.equal(phone.key.device, 0)
    assert.equal(phone.key.deviceId, 0)
    assert.equal(phone.key.fromThis, false)
    const channel = markFromThis({ key: { remoteJid: '120363000000000000@newsletter', fromMe: false, id: 'b', deviceId: 0 } }, me)
    assert.equal(channel.key.device, undefined)
    assert.equal(channel.key.deviceId, undefined)
    const bot = markFromThis({ key: { remoteJid: '12345@bot', fromMe: false, id: 'c' } }, me)
    assert.equal(bot.key.device, undefined)

    const { decodeMessageNode } = require('../lib/Utils/decode-wa-message')
    const stanza = (from, participant) => ({ tag: 'message', attrs: { id: 'X1', from, participant, t: '1', type: 'text' }, content: [] })
    assert.equal(decodeMessageNode(stanza('15550001111@s.whatsapp.net'), me.id).fullMessage.key.device, 0)
    assert.equal(decodeMessageNode(stanza('15550001111:7@s.whatsapp.net'), me.id).fullMessage.key.device, 7)
    assert.equal(decodeMessageNode(stanza('120363000000000000@newsletter'), me.id).fullMessage.key.device, undefined)
    assert.equal(decodeMessageNode(stanza('12345@bot'), me.id).fullMessage.key.device, undefined)

    const { generateWAMessageFromContent } = require('../lib/Utils/messages')
    const sent = generateWAMessageFromContent('15550001111@s.whatsapp.net', { conversation: 'hi' }, { userJid: me.id })
    assert.equal(sent.key.device, 34)
    assert.equal(sent.key.deviceId, 34)
    assert.equal(sent.key.fromThis, true)
    const sentChannel = generateWAMessageFromContent('120363000000000000@newsletter', { conversation: 'hi' }, { userJid: me.id })
    assert.equal(sentChannel.key.device, undefined)
    assert.equal(sentChannel.key.deviceId, undefined)
    assert.equal(sentChannel.key.fromThis, true)
    // own-event stamping keeps the sent channel message consistent
    markFromThis(sentChannel, me)
    assert.equal(sentChannel.key.fromThis, true)
    assert.equal(sentChannel.key.device, undefined)
})

const packFixtures = async () => {
    const sharp = require('sharp')
    const webp = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).webp().toBuffer()
    const webp2 = await sharp({ create: { width: 512, height: 512, channels: 4, background: { r: 0, g: 255, b: 0, alpha: 1 } } }).webp().toBuffer()
    const cover = await sharp({ create: { width: 252, height: 252, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } } }).png().toBuffer()
    const opus = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(200, 1)])
    const upload = async () => ({ directPath: '/v/test', mediaUrl: 'https://example.invalid/x' })
    return { webp, webp2, cover, opus, upload }
}

test('9+10: original { data } shape, any audio wraps, no audio plain', async () => {
    const { generateWAMessageContent } = require('../lib/Utils/messages')
    const { webp, webp2, cover, opus, upload } = await packFixtures()
    const base = { name: 'Pack', publisher: 'Me', cover }
    const plain = await generateWAMessageContent(
        { stickerPack: { ...base, stickers: [{ data: webp, emojis: ['😺'] }] } }, { upload, logger })
    assert.ok(plain.stickerPackMessage)
    assert.equal(plain.audioStickerPackMessage, undefined)

    const wrapped = await generateWAMessageContent(
        { stickerPack: { ...base, stickers: [{ data: webp, audio: opus, emojis: ['😺'] }, { data: webp2 }] } }, { upload, logger })
    assert.equal(wrapped.stickerPackMessage, undefined)
    assert.ok(wrapped.audioStickerPackMessage.message.stickerPackMessage)
    assert.ok(wrapped.audioStickerPackMessage.message.stickerPackMessage.stickers[0].audio)

    const wrappedKey = await generateWAMessageContent(
        { audioStickerPack: { ...base, stickers: [{ data: webp, audio: opus }] } }, { upload, logger })
    assert.ok(wrappedKey.audioStickerPackMessage.message.stickerPackMessage)
})

test('9+10: fork { sticker } shape still works, audioStickerPack without audio throws', async () => {
    const { generateWAMessageContent } = require('../lib/Utils/messages')
    const { webp, cover, opus, upload } = await packFixtures()
    const base = { name: 'Pack', publisher: 'Me', cover }
    const forkShape = await generateWAMessageContent(
        { stickerPack: { ...base, stickers: [{ sticker: webp, audio: opus }] } }, { upload, logger })
    assert.ok(forkShape.audioStickerPackMessage.message.stickerPackMessage)
    await assert.rejects(
        generateWAMessageContent({ audioStickerPack: { ...base, stickers: [{ data: webp }] } }, { upload, logger }),
        /audioStickerPack needs at least one sticker with audio/)
})
