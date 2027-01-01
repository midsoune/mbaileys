'use strict'
// Regression: rich table on phone (live-tested 2027-01-01, MOD).
// Shape I rendered but sat behind "can't verify security / Download";
// variant P rendered directly: botForwardedMessage + outer
// messageContextInfo.botMetadata.botResponseId + inner forwarded marks
// (isForwarded/forwardingScore/forwardOrigin=4), NO
// forwardedAiBotMessageInfo/botJid, and NO unifiedResponse -- table
// submessages only. Text/code/markdown keep unifiedResponse.
const { test } = require('node:test')
const assert = require('node:assert')
const { proto } = require('../WAProto')
const composer = require('../lib/Utils/message-composer')
const { prepareRichResponseMessage, prepareRichHtmlMessage } = require('../lib/Utils/rich-message-utils')

const tableSub = [{ messageType: 4, tableMetadata: { title: 'T', rows: [
    { items: ['A', 'B'], isHeading: true }, { items: ['1', '2'] } ] } }]

const richOf = message => message.botForwardedMessage?.message?.richResponseMessage
const unifiedOf = message => {
    const data = richOf(message)?.unifiedResponse?.data
    return data ? JSON.parse(Buffer.from(data).toString('utf8')) : null
}
const assertDeliverable = (message, typename) => {
    assert.equal(message.richResponseMessage, undefined, 'must not be top-level')
    const rich = richOf(message)
    assert.ok(rich, 'richResponseMessage inside botForwardedMessage')
    assert.equal(message.messageContextInfo.deviceListMetadataVersion, 2)
    assert.ok(message.messageContextInfo.botMetadata?.botResponseId, 'shape I botResponseId')
    assert.equal(rich.contextInfo?.isForwarded, true, 'shape I isForwarded')
    assert.equal(rich.contextInfo?.forwardingScore, 1, 'shape I forwardingScore')
    assert.equal(rich.contextInfo?.forwardOrigin, 4, 'shape I forwardOrigin')
    assert.equal(rich.contextInfo?.forwardedAiBotMessageInfo, undefined, 'no Meta AI attribution by default')
    const unified = unifiedOf(message)
    if (typename === null) {
        assert.equal(rich.unifiedResponse, undefined, 'variant P: no unifiedResponse on a table')
        assert.ok(rich.submessages.some(sm => sm.tableMetadata), 'variant P: table submessage present')
    } else {
        assert.ok(unified?.response_id, 'unifiedResponse with response_id')
        assert.equal(unified.sections[0].view_model.primitive.__typename, typename)
    }
    // proto round-trip keeps the wrapper
    const decoded = proto.Message.decode(proto.Message.encode(proto.Message.create(message)).finish())
    assert.ok(decoded.botForwardedMessage?.message?.richResponseMessage, 'wrapper survives proto encode')
    assert.equal(decoded.messageContextInfo.botMetadata.botResponseId,
        message.messageContextInfo.botMetadata.botResponseId)
    const dctx = decoded.botForwardedMessage.message.richResponseMessage.contextInfo
    assert.equal(dctx.isForwarded, true); assert.equal(dctx.forwardingScore, 1)
    assert.equal(Number(dctx.forwardOrigin), 4)
    assert.equal(dctx.forwardedAiBotMessageInfo, undefined)
    if (typename === null) {
        assert.equal(decoded.botForwardedMessage.message.richResponseMessage.unifiedResponse, null,
            'variant P: unifiedResponse absent on the wire')
    }
    return unified
}

test('sendRichMessage table is variant P: wrapped, submessages only, no unified', () => {
    const message = composer.generateRichMessageContent(tableSub).message
    assertDeliverable(message, null)
    const table = richOf(message).submessages[0].tableMetadata
    assert.equal(table.title, 'T')
    assert.deepEqual(table.rows.map(r => [r.items, r.isHeading]),
        [[['A', 'B'], true], [['1', '2'], false]])
    // even a caller-supplied unifiedResponse is dropped for a table
    assertDeliverable(composer.generateRichMessageContent(tableSub, null,
        { unifiedResponse: { data: Buffer.from('{}') } }).message, null)
})

test('table paths are variant P; code/markdown keep unified', () => {
    assertDeliverable(composer.generateTableContent('T', ['A', 'B'], [['1', '2']]).message, null)
    assertDeliverable(composer.generateListContent('T', ['x', 'y']).message, null)
    assertDeliverable(composer.generateRichAIResponseContent(
        { table: { title: 'T', headers: ['A'], rows: [['1']] } }).message, null)
    assertDeliverable(composer.generateCodeBlockContent('const x = 1').message, 'GenAICodeUXPrimitive')
    assertDeliverable(composer.generateMarkdownContent('**hi**').message, 'GenAIMarkdownTextUXPrimitive')
})

test('prepareRichResponseMessage table (sendMessage { table }) is variant P', () => {
    assertDeliverable(
        prepareRichResponseMessage({ table: [['A', 'B'], ['1', '2']], title: 'T' }), null)
    assertDeliverable(
        prepareRichResponseMessage({ richResponse: [{ table: [{ items: ['A'], isHeading: true }] }] }), null)
    // plain-array rows (AIRich addTable) normalize with explicit isHeading
    const prepared = prepareRichResponseMessage({ richResponse: [{ table: [['A'], ['1']] }] })
    assertDeliverable(prepared, null)
    assert.deepEqual(richOf(prepared).submessages[0].tableMetadata.rows.map(r => r.isHeading), [true, false])
    // non-table rich content keeps unified
    assert.ok(unifiedOf(prepareRichResponseMessage({ contentText: 'hi' }))?.response_id)
})

test('rich HTML paths use shape I, botJid only on opt-in', () => {
    for (const html of [prepareRichHtmlMessage({ html: '<b>x</b>' }).message,
        composer.generateRichHtmlContent('<b>x</b>').message]) {
        assert.equal(html.richResponseMessage, undefined)
        assert.ok(richOf(html))
        assert.ok(html.messageContextInfo.botMetadata?.botResponseId)
        assert.equal(richOf(html).contextInfo.isForwarded, true)
        assert.equal(richOf(html).contextInfo.forwardedAiBotMessageInfo, undefined)
    }
})

test('table rows carry explicit isHeading on every row', () => {
    const rows = richOf(composer.generateRichMessageContent(tableSub).message)
        .submessages[0].tableMetadata.rows
    assert.deepEqual(rows.map(r => r.isHeading), [true, false])
    const rows2 = richOf(composer.generateTableContent('T', ['A'], [['1']]).message)
        .submessages[0].tableMetadata.rows
    assert.deepEqual(rows2.map(r => r.isHeading), [true, false])
})

test('allowBotAttribution opt-in still adds forwarded bot marks', () => {
    const message = composer.generateRichMessageContent(tableSub, null, { allowBotAttribution: true }).message
    assert.ok(richOf(message))
    assert.equal(richOf(message).contextInfo.forwardedAiBotMessageInfo.botJid, '867051314767696@bot')
    const prepared = prepareRichResponseMessage({ table: [['A'], ['1']], allowBotAttribution: true })
    assert.ok(richOf(prepared))
    assert.ok(prepared.messageContextInfo.botMetadata.botResponseId)
})

test('AIRich addTable builds variant P without unified', () => {
    const { AIRich } = require('../lib/Builders/AIRich')
    const message = new AIRich({ relayMessage() {} }).addTable([['A', 'B'], ['1', '2']]).build()
    assertDeliverable(message, null)
})
