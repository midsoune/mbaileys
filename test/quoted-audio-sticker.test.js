'use strict'
// Quoted audio sticker: WhatsApp strips the sound from the quote, so m.quoted
// must be completed from the original message fetched by stanzaId.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { extractAudioStickerMessage } = require('../lib/Utils/messages')

const sticker = { url: 'https://mmg.whatsapp.net/sticker', mimetype: 'image/webp', mediaKey: Buffer.alloc(32) }
const audio = { url: 'https://mmg.whatsapp.net/audio', mimetype: 'audio/ogg; codecs=opus', seconds: 5, mediaKey: Buffer.alloc(32) }
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')

test('extract: wrapper with sibling audioMessage is not dropped by normalize', () => {
    const out = extractAudioStickerMessage({ audioStickerMessage: { message: { stickerMessage: sticker }, audioMessage: audio } })
    assert.equal(out.stickerMessage, sticker)
    assert.equal(out.audioMessage, audio)
})

test('extract: wrapper, direct and embedded shapes all return sticker+audio', () => {
    assert.equal(extractAudioStickerMessage({ audioStickerMessage: { message: { stickerMessage: { ...sticker, audioMessage: audio } } } }).audioMessage, audio)
    assert.equal(extractAudioStickerMessage({ audioStickerMessage: { stickerMessage: sticker, audioMessage: audio } }).audioMessage, audio)
    assert.equal(extractAudioStickerMessage({ stickerMessage: { ...sticker, audioMessage: audio } }).audioMessage, audio)
    // stripped quote: sticker only, audio undefined (caller must fetch the original)
    const stripped = extractAudioStickerMessage({ audioStickerMessage: { message: { stickerMessage: sticker } } })
    assert.equal(stripped.stickerMessage, sticker)
    assert.equal(stripped.audioMessage, undefined)
    assert.equal(extractAudioStickerMessage({ stickerMessage: sticker }), undefined)
})

test('chats: incomplete quoted audio sticker fetches original, m.quoted completed', () => {
    const source = read('lib/Socket/chats.js')
    // fetch also when the quote is a wrapper whose audio was stripped, not only plain sticker
    assert.match(source, /\(quotedIsSticker \|\| quotedAsm\)/)
    assert.match(source, /!\(quotedAsm\?\.stickerMessage && quotedAsm\?\.audioMessage\)/)
    // getMessage key carries fromMe (strict stores reject a mismatch), DM retry flipped
    assert.match(source, /fromMe,\n/)
    assert.match(source, /getOriginal\(!quotedFromMe\)/)
    // quoted copy merged with fetched original; both flat and wrapper shapes exposed
    assert.match(source, /quotedAudioStickerMessage\?\.audioMessage \|\| quotedAsm\?\.audioMessage/)
    assert.match(source, /message: \{ stickerMessage: \{ \.\.\.audioSticker\.stickerMessage, audioMessage: audioSticker\.audioMessage \} \}/)
    assert.match(source, /audioStickerMessage: \{ message: completeAudioSticker\.message \}/)
})
