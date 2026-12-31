const test = require('node:test')
const assert = require('node:assert')
const { proto } = require('../WAProto')
test('GHSA-fx4p-8mp6-vxg4: malformed base64 bytes never expand', () => {
  for (const s of ['aGVsbG8=', 'aGVsbG8', 'AAAA', 'AAA=', 'AA==']) {
    const m = proto.Message.fromObject({ imageMessage: { jpegThumbnail: s } })
    assert.strictEqual(m.imageMessage.jpegThumbnail.length, Buffer.from(s, 'base64').length)
  }
  assert.throws(() => proto.Message.fromObject({ imageMessage: { jpegThumbnail: '!!!' } }), /invalid encoding/)
})
