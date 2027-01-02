const { test } = require('node:test')
const assert = require('node:assert')
const { processSyncAction } = require('../lib/Utils/chat-utils')

const run = (syncAction) => {
  const out = []
  processSyncAction({ syncAction: { value: syncAction }, index: [syncAction.pinAction ? 'pin_v1' : 'archive', '123@s.whatsapp.net'] },
    { emit: (e, d) => out.push([e, d]) }, undefined, undefined, { info(){}, warn(){}, debug(){}, trace(){} })
  return out.filter(([e]) => e === 'chats.update')
}
test('pin sync unarchives, archive sync unpins (#3397)', () => {
  const pin = run({ pinAction: { pinned: true }, timestamp: 5 })
  assert.strictEqual(pin[0][1][0].archived, false)
  const arc = run({ archiveChatAction: { archived: true } })
  assert.strictEqual(arc[0][1][0].pinned, null)
})
