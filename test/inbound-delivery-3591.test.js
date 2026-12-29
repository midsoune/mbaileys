const { test } = require('node:test')
const assert = require('node:assert')
const { registerReceiver, waitForDelivery, notifyDelivered } = require('../lib/Utils/inbound-delivery')
test('replacement waits for pending delivery', async () => {
  const creds = {}; let pending = true; let connected = false
  const r = { hasPending: () => pending, waiters: undefined }
  registerReceiver(creds, r)
  const cancel = waitForDelivery(creds, null, () => { connected = true }, 1000)
  assert.ok(cancel); assert.equal(connected, false)
  pending = false; notifyDelivered(r)
  assert.equal(connected, true)
})
test('no wait when nothing pending; cancel prevents connect', async () => {
  const creds = {}; const r = { hasPending: () => false, waiters: undefined }
  registerReceiver(creds, r)
  assert.equal(waitForDelivery(creds, null, () => assert.fail(), 10), undefined)
  const creds2 = {}; let connected = false
  registerReceiver(creds2, { hasPending: () => true, waiters: undefined })
  const cancel = waitForDelivery(creds2, null, () => { connected = true }, 10)
  cancel(); await new Promise(r2 => setTimeout(r2, 30)); assert.equal(connected, false)
})
test('timeout resumes connect', async () => {
  const creds = {}; let connected = false
  registerReceiver(creds, { hasPending: () => true, waiters: undefined })
  waitForDelivery(creds, null, () => { connected = true }, 10)
  await new Promise(r => setTimeout(r, 40)); assert.equal(connected, true)
})
