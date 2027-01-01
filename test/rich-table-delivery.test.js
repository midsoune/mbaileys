'use strict'
// Regression: rich table unsupported on phone (live-tested 2027-01-01, MOD).
// Only shape I rendered: botForwardedMessage + outer
// messageContextInfo.botMetadata.botResponseId + inner forwarded marks
// (isForwarded/forwardingScore/forwardOrigin=4) with NO
// forwardedAiBotMessageInfo/botJid. J/K/L (wrapper+unified, no marks)
// showed "unsupported"; H (botMetadata, no marks) too.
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
    assert.ok(unified?.response_id, 'unifiedResponse with response_id')
    assert.equal(unified.sections[0].view_model.primitive.__typename, typename)
    // proto round-trip keeps the wrapper
    const decoded = proto.Message.decode(proto.Message.encode(proto.Message.create(message)).finish())
    assert.ok(decoded.botForwardedMessage?.message?.richResponseMessage, 'wrapper survives proto encode')
    assert.equal(decoded.messageContextInfo.botMetadata.botResponseId,
        message.messageContextInfo.botMetadata.botResponseId)
    const dctx = decoded.botForwardedMessage.message.richResponseMessage.contextInfo
    assert.equal(dctx.isForwarded, true); assert.equal(dctx.forwardingScore, 1)
    assert.equal(Number(dctx.forwardOrigin), 4)
    assert.equal(dctx.forwardedAiBotMessageInfo, undefined)
    return unified
}

test('sendRichMessage table defaults to wrapped + unified table section', () => {
    const unified = assertDeliverable(
        composer.generateRichMessageContent(tableSub).message, 'GenATableUXPrimitive')
    const primitive = unified.sections[0].view_model.primitive
    assert.equal(primitive.title, 'T')
    assert.deepEqual(primitive.rows[0], {
        is_header: true, cells: ['A', 'B'],
        markdown_cells: [{ text: 'A' }, { text: 'B' }]
    })
    assert.equal(primitive.rows[1].is_header, false)
})

test('sendTable/sendList/sendCode/sendMarkdown/sendRichAIResponse are wrapped + unified', () => {
    assertDeliverable(composer.generateTableContent('T', ['A', 'B'], [['1', '2']]).message, 'GenATableUXPrimitive')
    assertDeliverable(composer.generateListContent('T', ['x', 'y']).message, 'GenATableUXPrimitive')
    assertDeliverable(composer.generateCodeBlockContent('const x = 1').message, 'GenAICodeUXPrimitive')
    assertDeliverable(composer.generateMarkdownContent('**hi**').message, 'GenAIMarkdownTextUXPrimitive')
    assertDeliverable(composer.generateRichAIResponseContent(
        { table: { title: 'T', headers: ['A'], rows: [['1']] } }).message, 'GenATableUXPrimitive')
})

test('prepareRichResponseMessage table (sendMessage { table }) is wrapped + unified', () => {
    assertDeliverable(
        prepareRichResponseMessage({ table: [['A', 'B'], ['1', '2']], title: 'T' }),
        'GenATableUXPrimitive')
    assertDeliverable(
        prepareRichResponseMessage({ richResponse: [{ table: [{ items: ['A'], isHeading: true }] }] }),
        'GenATableUXPrimitive')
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
