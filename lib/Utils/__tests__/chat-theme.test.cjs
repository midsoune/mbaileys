"use strict"
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { proto } = require('../../../WAProto')
const {
    getChatThemeChange,
    setChatTheme,
    setChatBubbles,
    setChatWallpaper,
    isChatThemeEligibleJid
} = require('../chat-theme')
const { generateWAMessageContent } = require('../messages')
const { processMessage } = require('../process-message')

const TYPE = proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const themeMsg = (remoteJid, setting, extra = {}) => ({
    key: { id: 'T1', remoteJid, fromMe: false, ...extra.key },
    messageTimestamp: Math.floor((setting.settingTimestampMs ?? Date.now()) / 1000),
    message: { protocolMessage: { type: TYPE, chatThemeSetting: setting } },
    ...extra.rest
})
const is400 = err => err?.output?.statusCode === 400

test('getChatThemeChange parses a group theme change', () => {
    const now = Date.now()
    const msg = themeMsg('120363@g.us',
        { settingTimestampMs: now, colorSchemeId: 'Emerald@Tonal', stockImage: { stockImageId: 's1', dimLevel: 0.3 } },
        { key: { participant: '212600000000@s.whatsapp.net' } })
    const change = getChatThemeChange(msg, { now })
    assert.equal(change.jid, '120363@g.us')
    assert.equal(change.id, '120363@g.us')
    assert.equal(change.author, '212600000000@s.whatsapp.net')
    assert.equal(change.colorSchemeId, 'Emerald@Tonal')
    assert.equal(change.stockImage.stockImageId, 's1')
    assert.equal(change.clearTheme, false)
    assert.equal(change.settingTimestampMs, now)
    // content-only and clear forms
    assert.equal(getChatThemeChange(msg.message, { now }).colorSchemeId, 'Emerald@Tonal')
    assert.equal(getChatThemeChange(themeMsg('2126@s.whatsapp.net', { settingTimestampMs: now, clearTheme: true }), { now }).clearTheme, true)
    // not a theme message
    assert.equal(getChatThemeChange({ key: { remoteJid: '1@g.us' }, message: { conversation: 'hi' } }), null)
    assert.equal(getChatThemeChange(null), null)
})

test('future >5min, ineligible chats and malformed settings are ignored on receive', () => {
    const now = Date.now()
    const setting = { settingTimestampMs: now + 6 * 60 * 1000, colorSchemeId: 'Emerald@Tonal' }
    assert.equal(getChatThemeChange(themeMsg('1@g.us', setting), { now }), null)
    // exactly at the tolerance still applies
    assert.ok(getChatThemeChange(themeMsg('1@g.us',
        { settingTimestampMs: now + 5 * 60 * 1000, colorSchemeId: 'Emerald@Tonal' }), { now }))
    for (const jid of ['123@newsletter', 'status@broadcast', '123@broadcast']) {
        assert.equal(isChatThemeEligibleJid(jid), false)
        assert.equal(getChatThemeChange(themeMsg(jid, { settingTimestampMs: now, clearTheme: true }), { now }), null)
    }
    assert.equal(getChatThemeChange(themeMsg('1@g.us', { settingTimestampMs: now, colorSchemeId: '  ' }), { now }), null)
    assert.equal(getChatThemeChange(themeMsg('1@g.us',
        { settingTimestampMs: now, stockImage: { stockImageId: 's', dimLevel: 2 } }), { now }), null)
    assert.equal(getChatThemeChange(themeMsg('1@g.us', { settingTimestampMs: now }), { now }), null)
})

test('processMessage emits chat-theme.update once, and not for future stamps', async () => {
    const ev = new EventEmitter()
    const seen = []
    ev.on('chat-theme.update', change => seen.push(change))
    const context = {
        ev,
        creds: { me: { id: '212637350161@s.whatsapp.net' } },
        logger: silent,
        shouldProcessHistoryMsg: false
    }
    const now = Date.now()
    await processMessage(themeMsg('120363@g.us',
        { settingTimestampMs: now, colorSchemeId: 'Emerald@Minimal' },
        { key: { id: 'EV1', participant: '212600000000@s.whatsapp.net' } }), context)
    await processMessage(themeMsg('120363@g.us',
        { settingTimestampMs: now + 10 * 60 * 1000, colorSchemeId: 'Emerald@Tonal' },
        { key: { id: 'EV2', participant: '212600000000@s.whatsapp.net' } }), context)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].colorSchemeId, 'Emerald@Minimal')
    assert.equal(seen[0].author, '212600000000@s.whatsapp.net')
})

test('sending to newsletter/status/broadcast is a 400 before any upload/relay', async () => {
    let relayed = 0
    let uploaded = 0
    const sock = {
        user: { id: '212637350161@s.whatsapp.net' },
        relayMessage: async () => { relayed++ },
        waUploadToServer: async () => { uploaded++; return { directPath: '/v/x' } }
    }
    for (const jid of ['123@newsletter', 'status@broadcast', '123@broadcast']) {
        await assert.rejects(setChatTheme(sock, jid, { colorSchemeId: 'Emerald@Tonal' }), is400)
        await assert.rejects(setChatBubbles(sock, jid, 'Emerald@Tonal'), is400)
        await assert.rejects(setChatWallpaper(sock, jid, Buffer.from('img')), is400)
        await assert.rejects(
            generateWAMessageContent({ chatTheme: { colorSchemeId: 'Emerald@Tonal' } }, { jid }), is400)
    }
    assert.equal(relayed, 0)
    assert.equal(uploaded, 0)
})

test('chatTheme: false clears via sendMessage content and setChatTheme', async () => {
    const content = await generateWAMessageContent({ chatTheme: false }, { jid: '1@g.us' })
    assert.equal(content.protocolMessage.type, TYPE)
    assert.equal(content.protocolMessage.chatThemeSetting.clearTheme, true)

    const sent = []
    const sock = { user: { id: '212637350161@s.whatsapp.net' }, relayMessage: async (jid, message, opts) => sent.push({ jid, message, opts }) }
    await setChatTheme(sock, '1@g.us', false)
    await setChatBubbles(sock, '1@g.us', 'Emerald@Minimal')
    await setChatWallpaper(sock, '1@g.us', null)
    assert.equal(sent[0].message.protocolMessage.chatThemeSetting.clearTheme, true)
    assert.equal(sent[1].message.protocolMessage.chatThemeSetting.colorSchemeId, 'Emerald@Minimal')
    assert.equal(sent[2].message.protocolMessage.chatThemeSetting.defaultWallpaper.isDoodleEnabled, true)
    assert.equal(sent[0].opts.additionalAttributes.type, 'media')
})

test('strict validation: color, dimLevel/opacity and empty ids are 400s', async () => {
    const bad = [
        { solidColor: 'red' },
        { solidColor: '#12345' },
        { solidColor: 0x100000000 },
        { solidColor: {} },
        { stockImage: { stockImageId: 's', dimLevel: 1.5 } },
        { stockImage: { stockImageId: 's', dimLevel: -0.1 } },
        { animatedWallpaper: { animatedWallpaperId: 'a', opacity: 101 } },
        { stockImage: { stockImageId: '  ' } },
        { animatedWallpaper: { id: '' } },
        { colorSchemeId: '' },
        { chatThemeId: '   ' },
        { dimLevel: 2, colorSchemeId: 'Emerald@Tonal' },
        {}
    ]
    for (const chatTheme of bad) {
        await assert.rejects(generateWAMessageContent({ chatTheme }, { jid: '1@g.us' }), is400, JSON.stringify(chatTheme))
    }
    const sock = { relayMessage: async () => {} }
    await assert.rejects(setChatBubbles(sock, '1@g.us', '  '), is400)
    await assert.rejects(setChatWallpaper(sock, '1@g.us', Buffer.from('x'), { dimLevel: 2 }), is400)

    const ok = await generateWAMessageContent({
        chatTheme: {
            chatThemeId: 'Emerald',
            solidColor: { colorLight: '#e7f6ec', colorDark: 0xff0b141a, isDoodleEnabled: true },
            stockImage: { id: 's1', opacity: 30 }
        }
    }, { jid: '1@g.us' })
    const setting = ok.protocolMessage.chatThemeSetting
    assert.equal(setting.colorSchemeId, 'Emerald@Tonal')
    assert.equal(setting.solidColor.backgroundLightArgb, 0xffe7f6ec)
    assert.equal(setting.solidColor.backgroundDarkArgb, 0xff0b141a)
    assert.equal(setting.stockImage.dimLevel, 0.3)
})

test('sendMessage custom wallpaper reuses the setChatTheme encrypted upload', async () => {
    const uploads = []
    const upload = async (encFilePath, opts) => {
        uploads.push(opts)
        return { directPath: '/v/wallpaper' }
    }
    const content = await generateWAMessageContent(
        { chatTheme: { customImage: Buffer.from('fake-jpeg-bytes'), dimLevel: 0.4 } },
        { jid: '1@g.us', upload, logger: silent })
    const custom = content.protocolMessage.chatThemeSetting.customImage
    assert.equal(uploads.length, 1)
    assert.equal(uploads[0].mediaType, 'chat-wallpaper-image')
    assert.ok(uploads[0].fileEncSha256B64)
    assert.equal(custom.directPath, '/v/wallpaper')
    assert.equal(custom.dimLevel, 0.4)
    assert.ok(custom.mediaKey?.length)
    assert.ok(custom.fileEncSha256?.length)

    // without an upload path it fails loudly instead of sending a broken theme
    await assert.rejects(
        generateWAMessageContent({ chatTheme: { customImage: Buffer.from('x') } }, { jid: '1@g.us' }), is400)
})

test('uploaded wallpaper is reused without re-upload (all three entry points)', async () => {
    const mediaKey = Buffer.alloc(32, 7)
    const uploaded = {
        directPath: '/v/wallpaper-abc',
        mediaKey,
        fileEncSha256: Buffer.alloc(32, 8),
        fileSha256: Buffer.alloc(32, 9),
        dimLevel: 0.25
    }
    let uploads = 0
    const sent = []
    const sock = {
        user: { id: '212637350161@s.whatsapp.net' },
        relayMessage: async (jid, message) => sent.push({ jid, message }),
        waUploadToServer: async () => { uploads++; return { directPath: '/v/new' } }
    }
    await setChatWallpaper(sock, '1@g.us', uploaded)
    await setChatTheme(sock, '2126@s.whatsapp.net', { customImage: uploaded })
    const content = await generateWAMessageContent(
        { chatTheme: { customImage: uploaded, dimLevel: 0.5 } },
        { jid: '1@g.us', upload: sock.waUploadToServer, logger: silent })
    assert.equal(uploads, 0)
    for (const message of [sent[0].message, sent[1].message]) {
        const custom = message.protocolMessage.chatThemeSetting.customImage
        assert.equal(custom.directPath, '/v/wallpaper-abc')
        assert.deepEqual(Buffer.from(custom.mediaKey), mediaKey)
        assert.equal(custom.dimLevel, 0.25)
    }
    const custom = content.protocolMessage.chatThemeSetting.customImage
    assert.equal(custom.directPath, '/v/wallpaper-abc')
    assert.equal(custom.dimLevel, 0.5) // explicit dimLevel overrides the stored one

    // JSON-persisted form: base64 strings
    const persisted = {
        directPath: '/v/wallpaper-abc',
        mediaKey: mediaKey.toString('base64'),
        fileEncSha256: Buffer.alloc(32, 8).toString('base64')
    }
    await setChatWallpaper(sock, '1@g.us', persisted)
    assert.deepEqual(
        Buffer.from(sent[2].message.protocolMessage.chatThemeSetting.customImage.mediaKey), mediaKey)
    assert.equal(uploads, 0)
})

test('reuse rejects a missing/short/garbage mediaKey instead of sending a broken wallpaper', async () => {
    const sock = { relayMessage: async () => { throw new Error('must not relay') } }
    const bad = [
        { directPath: '/v/x' },
        { directPath: '/v/x', mediaKey: Buffer.alloc(16) },
        { directPath: '/v/x', mediaKey: 'not-base64!!' },
        { directPath: '/v/x', mediaKey: Buffer.alloc(32), fileEncSha256: Buffer.alloc(4) },
        { directPath: '  ', mediaKey: Buffer.alloc(32) },
        { directPath: '/v/x', mediaKey: Buffer.alloc(32), dimLevel: 2 }
    ]
    for (const image of bad) {
        await assert.rejects(setChatWallpaper(sock, '1@g.us', image), is400, JSON.stringify(image.directPath))
        await assert.rejects(
            generateWAMessageContent({ chatTheme: { customImage: image } }, { jid: '1@g.us' }), is400)
    }
})

test('wallpaper field: Buffer/{url}/uploaded/typed forms, customImage alias kept', async () => {
    const uploads = []
    const upload = async (encFilePath, opts) => { uploads.push(opts); return { directPath: '/v/wp' } }
    const opts = { jid: '1@g.us', upload, logger: silent }
    // Buffer and { url } like Baileys image media
    for (const wallpaper of [Buffer.from('jpeg'), { url: __filename }, { type: 'custom', image: Buffer.from('jpeg') }]) {
        const c = await generateWAMessageContent({ chatTheme: { wallpaper, dimLevel: 0.2 } }, opts)
        assert.equal(c.protocolMessage.chatThemeSetting.customImage.directPath, '/v/wp')
        assert.equal(c.protocolMessage.chatThemeSetting.customImage.dimLevel, 0.2)
    }
    assert.equal(uploads.length, 3)
    // uploaded object reused, no upload
    const uploaded = { directPath: '/v/old', mediaKey: Buffer.alloc(32, 3), dimLevel: 0.1 }
    const c2 = await generateWAMessageContent({ chatTheme: { wallpaper: uploaded } }, opts)
    assert.equal(c2.protocolMessage.chatThemeSetting.customImage.directPath, '/v/old')
    assert.equal(uploads.length, 3)
    // typed forms
    const solid = await generateWAMessageContent({ chatTheme: { wallpaper: { type: 'solid', colorLight: '#e7f6ec', colorDark: '#0b141a' } } }, opts)
    assert.equal(solid.protocolMessage.chatThemeSetting.solidColor.backgroundLightArgb, 0xffe7f6ec)
    const stock = await generateWAMessageContent({ chatTheme: { wallpaper: { type: 'stock', id: 's9', dimLevel: 0.3 } } }, opts)
    assert.equal(stock.protocolMessage.chatThemeSetting.stockImage.stockImageId, 's9')
    const anim = await generateWAMessageContent({ chatTheme: { wallpaper: { type: 'animated', id: 'a9' } } }, opts)
    assert.equal(anim.protocolMessage.chatThemeSetting.animatedWallpaper.animatedWallpaperId, 'a9')
    const def = await generateWAMessageContent({ chatTheme: { wallpaper: { type: 'default', isDoodleEnabled: false } } }, opts)
    assert.equal(def.protocolMessage.chatThemeSetting.defaultWallpaper.isDoodleEnabled, false)
    // both fields / bad type are 400
    await assert.rejects(generateWAMessageContent(
        { chatTheme: { wallpaper: Buffer.from('x'), customImage: Buffer.from('y') } }, opts), is400)
    await assert.rejects(generateWAMessageContent(
        { chatTheme: { wallpaper: { type: 'nope' } } }, opts), is400)
    // setChatWallpaper / uploadChatWallpaper wrappers
    const sent = []
    const sock = {
        user: { id: '212637350161@s.whatsapp.net' },
        relayMessage: async (jid, message) => sent.push(message),
        waUploadToServer: upload
    }
    const { uploadChatWallpaper } = require('../chat-theme')
    const up = await uploadChatWallpaper(sock, { wallpaper: Buffer.from('jpeg') })
    assert.equal(up.directPath, '/v/wp')
    await setChatWallpaper(sock, '1@g.us', { wallpaper: uploaded })
    await setChatWallpaper(sock, '1@g.us', { type: 'solid', color: '#112233' })
    assert.equal(sent[0].protocolMessage.chatThemeSetting.customImage.directPath, '/v/old')
    assert.equal(sent[1].protocolMessage.chatThemeSetting.solidColor.backgroundLightArgb, 0xff112233)
    // receiving exposes wallpaper alias
    const now = Date.now()
    const change = getChatThemeChange(themeMsg('1@g.us',
        { settingTimestampMs: now, customImage: { directPath: '/v/x', dimLevel: 0.2 } }), { now })
    assert.equal(change.wallpaper.directPath, '/v/x')
})
