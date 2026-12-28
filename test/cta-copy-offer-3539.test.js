'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { buildInteractiveContent, patchInteractiveMessageForDevice } = require('../lib/Utils/interactive-messages')

const content = () => buildInteractiveContent({
    body: 'Codes',
    nativeFlow: {
        buttons: [
            { type: 'cta_copy', text: 'Copy A', code: 'A1' },
            { type: 'cta_copy', text: 'Copy B', code: 'B2' },
            { type: 'cta_url', text: 'Open', url: 'https://example.com' }
        ]
    }
})

test('#3539 phone payload: every cta_copy removed, first is offer card, extra code in body', async () => {
    const built = await content()
    const phone = patchInteractiveMessageForDevice(built, '22222@s.whatsapp.net', 'MSG1').interactiveMessage
    assert.deepEqual(JSON.parse(phone.nativeFlowMessage.messageParamsJson), {
        limited_time_offer: { text: 'Copy A', url: '', copy_code: 'A1' }
    })
    assert.deepEqual(phone.nativeFlowMessage.buttons.map(b => b.name), ['cta_url'])
    assert.equal(phone.body.text, 'Codes\n\nCopy B: B2')
})

test('#3539 linked-device payload unchanged: both cta_copy buttons kept', async () => {
    const built = await content()
    const linked = patchInteractiveMessageForDevice(built, '22222:50@s.whatsapp.net', 'MSG1').interactiveMessage
    assert.equal(linked.body.text, 'Codes')
    assert.deepEqual(linked.nativeFlowMessage.buttons.map(b => b.name), ['cta_copy', 'cta_copy', 'cta_url'])
})

test('#3539 unreadable copy_code skips conversion entirely', async () => {
    const built = await content()
    built.interactiveMessage.nativeFlowMessage.buttons[1].buttonParamsJson = 'not-json'
    const phone = patchInteractiveMessageForDevice(built, '22222@s.whatsapp.net', 'MSG1')
    // no offer card: falls back to wrapped document payload with buttons untouched
    const inner = phone.documentWithCaptionMessage?.message?.interactiveMessage
    assert.ok(inner, 'expected wrapped fallback')
    assert.deepEqual(inner.nativeFlowMessage.buttons.map(b => b.name), ['cta_copy', 'cta_copy', 'cta_url'])
    assert.equal(inner.body.text, 'Codes')
})
