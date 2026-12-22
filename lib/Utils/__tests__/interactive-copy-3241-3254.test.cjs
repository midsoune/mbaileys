'use strict'
const assert = require('node:assert/strict')
const {
    buildInteractiveContent,
    patchInteractiveMessageForDevice,
    getBizNodeForMessage,
    buildButtonsMessage,
    isNoHybridInteractivePatch
} = require('../interactive-messages')
const { generateWAMessageContent } = require('../messages')
const { getBizBinaryNode } = require('../../WABinary/generic-utils')

const primary = '212637350161@s.whatsapp.net'
const linked = '212637350161:4@s.whatsapp.net'
const prepareMedia = async () => ({ imageMessage: { mimetype: 'image/jpeg' } })
const copyOptions = (extra = {}) => ({
    header: { title: 'نسخ الكود' },
    body: 'TEST cta_copy',
    nativeFlow: {
        buttons: [{ type: 'cta_copy', text: 'نسخ الكود', code: 'ABC-123' }],
        ...extra
    }
})

;(async () => {
    // auto: '{}' params are empty, primary gets offer, linked keeps cta_copy
    const auto = await buildInteractiveContent(copyOptions(), prepareMedia)
    assert.equal(auto.interactiveMessage.nativeFlowMessage.messageParamsJson, '{}')
    const forPrimary = patchInteractiveMessageForDevice(auto, primary)
    assert.deepEqual(forPrimary.interactiveMessage.nativeFlowMessage.buttons, [])
    assert.deepEqual(
        JSON.parse(forPrimary.interactiveMessage.nativeFlowMessage.messageParamsJson),
        { limited_time_offer: { text: 'نسخ الكود', url: '', copy_code: 'ABC-123' } }
    )
    assert.equal(forPrimary.interactiveMessage.header.title, undefined)
    assert.equal(patchInteractiveMessageForDevice(auto, linked), auto)

    // own phone inside DSM gets offer, own linked device keeps cta_copy
    const dsm = { deviceSentMessage: { destinationJid: primary, message: auto }, messageContextInfo: {} }
    assert.match(
        patchInteractiveMessageForDevice(dsm, primary).deviceSentMessage.message
            .interactiveMessage.nativeFlowMessage.messageParamsJson,
        /limited_time_offer/
    )
    assert.equal(patchInteractiveMessageForDevice(dsm, linked), dsm)

    // header media / custom params: primary wraps, linked stays unwrapped
    const withMedia = await buildInteractiveContent({
        ...copyOptions(),
        header: { title: 'T', image: Buffer.from('x') }
    }, prepareMedia)
    assert.ok(patchInteractiveMessageForDevice(withMedia, primary).documentWithCaptionMessage)
    assert.equal(patchInteractiveMessageForDevice(withMedia, linked), withMedia)
    const customParams = await buildInteractiveContent(
        copyOptions({ messageParamsJson: '{"bottom_sheet":{"list_title":"x"}}' }),
        prepareMedia
    )
    assert.ok(patchInteractiveMessageForDevice(customParams, primary).documentWithCaptionMessage)
    assert.equal(patchInteractiveMessageForDevice(customParams, linked), customParams)

    // auto cta_copy with no caption/body gets an invisible zero-width body,
    // otherwise WhatsApp renders it as unsupported; existing body is kept
    const noBody = await buildInteractiveContent({
        nativeFlow: { buttons: [{ type: 'cta_copy', text: 'نسخ الكود', code: 'HIDDEN-1' }] }
    }, prepareMedia)
    assert.equal(noBody.interactiveMessage.body.text, '\u200B')
    assert.equal(patchInteractiveMessageForDevice(noBody, primary).interactiveMessage.body.text, '\u200B')
    assert.match(
        patchInteractiveMessageForDevice(noBody, primary).interactiveMessage.nativeFlowMessage.messageParamsJson,
        /limited_time_offer/
    )
    assert.equal(patchInteractiveMessageForDevice(noBody, linked).interactiveMessage.body.text, '\u200B')
    const emptyBody = await buildInteractiveContent({ ...copyOptions(), body: '' }, prepareMedia)
    assert.equal(emptyBody.interactiveMessage.body.text, '\u200B')
    assert.equal(auto.interactiveMessage.body.text, 'TEST cta_copy')
    const shorthandNoBody = await generateWAMessageContent({
        nativeFlow: { buttons: [{ copy: 'HIDDEN-2', text: 'Copy' }] }
    }, {})
    assert.equal(shorthandNoBody.interactiveMessage.body.text, '\u200B')

    // explicit formats are uniform and marked no-hybrid
    const offer = await buildInteractiveContent(copyOptions({ copyButtonFormat: 'offer' }), prepareMedia)
    assert.match(offer.interactiveMessage.nativeFlowMessage.messageParamsJson, /limited_time_offer/)
    assert.equal(patchInteractiveMessageForDevice(offer, linked), offer)
    const interactive = await buildInteractiveContent(copyOptions({ copyButtonFormat: 'interactive' }), prepareMedia)
    assert.equal(patchInteractiveMessageForDevice(interactive, primary), interactive)
    const wrapped = await buildInteractiveContent(copyOptions({ copyButtonFormat: 'wrapped' }), prepareMedia)
    assert.ok(wrapped.documentWithCaptionMessage)
    await assert.rejects(
        buildInteractiveContent(copyOptions({ copyButtonFormat: 'buttons' }), prepareMedia),
        /unsupported copyButtonFormat/
    )

    // first-class limitedTimeOffer merges params; linked converts to cta_copy
    const lto = await buildInteractiveContent({
        body: 'Offer',
        nativeFlow: {
            buttons: [{ type: 'cta_url', text: 'Open', url: 'https://example.com' }],
            messageParamsJson: '{"keep":1}',
            limitedTimeOffer: { text: 'Code', copyCode: 'XYZ', expirationTime: new Date(123000) }
        }
    }, prepareMedia)
    assert.deepEqual(JSON.parse(lto.interactiveMessage.nativeFlowMessage.messageParamsJson), {
        keep: 1,
        limited_time_offer: { text: 'Code', url: '', copy_code: 'XYZ', expiration_time: 123000 }
    })
    const ltoLinked = patchInteractiveMessageForDevice(lto, linked)
    assert.deepEqual(JSON.parse(ltoLinked.interactiveMessage.nativeFlowMessage.messageParamsJson), { keep: 1 })
    assert.equal(ltoLinked.interactiveMessage.nativeFlowMessage.buttons.at(-1).name, 'cta_copy')
    assert.match(ltoLinked.interactiveMessage.nativeFlowMessage.buttons.at(-1).buttonParamsJson, /XYZ/)
    assert.equal(patchInteractiveMessageForDevice(lto, primary), lto)

    // shorthand/nativeFlow path + explicit format marker survives proto clone by id
    const shorthand = await generateWAMessageContent({
        text: 'TEST',
        nativeFlow: {
            buttons: [{ copy: 'CODE-1', text: 'Copy' }],
            copyButtonFormat: 'interactive'
        }
    }, { messageId: 'COPY-FORMAT-1' })
    assert.equal(shorthand.interactiveMessage.nativeFlowMessage.buttons[0].name, 'cta_copy')
    assert.equal(isNoHybridInteractivePatch(shorthand, 'COPY-FORMAT-1'), true)
    assert.equal(patchInteractiveMessageForDevice(shorthand, primary, 'COPY-FORMAT-1'), shorthand)

    // list biz node: product_list v2, no hosted attrs, both helpers
    for (const node of [getBizNodeForMessage({ listMessage: {} }), getBizBinaryNode({ listMessage: {} })]) {
        assert.deepEqual(node, {
            tag: 'biz',
            attrs: {},
            content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }]
        })
    }

    // fork buttonsMessage/replyButtons preserved
    const reply = await buildButtonsMessage({ body: 'Pick', buttons: [{ id: 'a', text: 'A' }] }, prepareMedia)
    assert.equal(reply.buttons[0].buttonId, 'a')
    assert.deepEqual(getBizNodeForMessage({ buttonsMessage: reply }).content[0].content[0].attrs, {
        v: '9',
        name: 'mixed'
    })

    console.log('interactive-copy-3241-3254 ok')
})().catch(err => {
    console.error(err)
    process.exit(1)
})
