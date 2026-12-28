'use strict'
// Offline message-builder fixtures (F18).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const m = require('../lib')

test('generateMessageID shapes per sendAs', () => {
    const jid = '212600000000@s.whatsapp.net'
    assert.ok(m.generateMessageID(jid).endsWith('ME2')) // baileys default
    assert.equal(m.generateMessageID(jid, 'android').length, 32)
    assert.equal(m.generateMessageID(jid, 'iphone').length, 20)
    assert.equal(m.generateMessageID(jid, 'web').length, 22)
})

test('list and buttons builders', async () => {
    const list = m.buildListMessage({
        title: 't', body: 'b', buttonText: 'open',
        sections: [{ title: 's', rows: [{ id: '1', title: 'One' }] }]
    })
    assert.equal(list.sections[0].rows[0].rowId, '1')
    const buttons = await m.buildButtonsMessage(
        { body: 'hi', buttons: [{ id: 'a', text: 'A' }] }, async () => ({}))
    assert.equal(buttons.buttons[0].buttonId, 'a')
    assert.equal(buttons.buttons[0].buttonText.displayText, 'A')
})

test('interactive response and audio-sticker extraction', () => {
    const res = m.getInteractiveResponse({
        message: { buttonsResponseMessage: { selectedButtonId: 'a', selectedDisplayText: 'A' } }
    })
    assert.equal(res.type, 'buttons')
    assert.equal(res.id, 'a')
    const asm = m.extractAudioStickerMessage({
        stickerMessage: { url: 'x', audioMessage: { url: 'y' } }
    })
    assert.equal(asm.audioMessage.url, 'y')
    assert.equal(m.extractAudioStickerMessage({ conversation: 'hi' }), undefined)
})
