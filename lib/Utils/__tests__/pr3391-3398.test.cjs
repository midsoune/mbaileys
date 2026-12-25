const { test } = require('node:test')
const assert = require('node:assert')
const { aggregateReceipts, receiptTimestampField } = require('../../Socket/receipt')
const { mergeEditedContent } = require('../message-edit')
const { generateWAMessageContent } = require('../messages')

test('aggregate receipts many members incl played', () => {
  const node = { attrs: { message_id: 'M1' }, content: [
    { tag: 'user', attrs: { jid: '111:2@s.whatsapp.net', t: '100', type: 'inactive' } },
    { tag: 'user', attrs: { jid: '222@lid', t: '101', type: 'read', participant_username: 'bob' } },
    { tag: 'user', attrs: { jid: '333@s.whatsapp.net', t: '102', type: 'played' } },
    { tag: 'user', attrs: { jid: 'bad', t: '103', type: 'read' } }
  ]}
  const { updates, usernames } = aggregateReceipts('999@g.us', node)
  assert.strictEqual(updates.length, 3)
  assert.strictEqual(updates[0].receipt.receiptTimestamp, 100)
  assert.strictEqual(updates[0].receipt.userJid, '111@s.whatsapp.net')
  assert.strictEqual(updates[1].receipt.readTimestamp, 101)
  assert.strictEqual(updates[2].receipt.playedTimestamp, 102)
  assert.deepStrictEqual(usernames, [{ id: '222@lid', username: 'bob' }])
})

test('aggregate outer type form', () => {
  const node = { attrs: { key: 'M2' }, content: [{ tag: 'user', attrs: { jid: '111@s.whatsapp.net', t: '5' } }] }
  const { updates } = aggregateReceipts('1@g.us', node, 'played')
  assert.strictEqual(updates[0].receipt.playedTimestamp, 5)
  assert.strictEqual(receiptTimestampField(5), 'playedTimestamp')
})

test('caption edit keeps original media', () => {
  const orig = { imageMessage: { url: 'u', mediaKey: 'k', caption: 'old' } }
  const merged = mergeEditedContent(orig, { imageMessage: { caption: 'new' } })
  assert.strictEqual(merged.imageMessage.url, 'u')
  assert.strictEqual(merged.imageMessage.caption, 'new')
  assert.strictEqual(mergeEditedContent(orig, { imageMessage: { caption: '' } }), orig)
})

test('editCaption content no media upload fields', async () => {
  const m = await generateWAMessageContent(
    { editCaption: { key: { id: '1', fromMe: true, remoteJid: '2@s.whatsapp.net' }, mediaType: 'document', caption: 'cap' } }, {})
  assert.strictEqual(m.protocolMessage.editedMessage.documentMessage.caption, 'cap')
  assert.ok(!m.protocolMessage.editedMessage.documentMessage.url)
  await assert.rejects(generateWAMessageContent(
    { editCaption: { key: { id: '1', fromMe: false }, mediaType: 'image', caption: 'x' } }, {}))
  await assert.rejects(generateWAMessageContent(
    { editCaption: { key: { id: '1', fromMe: true }, mediaType: 'audio', caption: 'x' } }, {}))
})
