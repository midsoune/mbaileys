const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { generateWAMessageContent } = require('../lib/Utils/messages')
const MAX = 256 * 1024

test('ws dependency requires >=8.23.4', () => {
  const pkg = require('../package.json')
  assert.strictEqual(pkg.dependencies.ws, '^8.23.4')
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package-lock.json'), 'utf8'))
  assert.ok(lock.packages['node_modules/ws'].version >= '8.23.4')
})

test('GHSA: oversized base64 thumbnail is truncated before decode', async () => {
  const huge = Buffer.alloc(MAX * 4, 7).toString('base64')
  const m = await generateWAMessageContent(
    { groupInvite: { jid: '120363000000000000@g.us', inviteCode: 'x', inviteExpiration: 0, text: 'hi', subject: 'g', jpegThumbnail: huge } },
    {}
  )
  assert.strictEqual(m.groupInviteMessage.jpegThumbnail.length, MAX)
  const small = Buffer.from('hello')
  const m2 = await generateWAMessageContent(
    { groupInvite: { jid: '120363000000000000@g.us', inviteCode: 'x', inviteExpiration: 0, text: 'hi', subject: 'g', jpegThumbnail: small.toString('base64') } },
    {}
  )
  assert.deepStrictEqual(Buffer.from(m2.groupInviteMessage.jpegThumbnail), small)
})

test('passkeyRequired handling present like original 7.4.0', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-recv.js'), 'utf8')
  assert.match(src, /passkey_prologue_request/)
  assert.match(src, /passkeyRequired: true/)
  assert.match(src, /MAX_PASSKEY_REQUEST_OPTIONS_BYTES = 4096/)
  assert.match(src, /passkeyRequiredNotified/)
})
