'use strict'
// Remotely-triggerable bounds: ReDoS, receipt/scheduled/call/group-history/media floods.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const { downloadContentFromMessage } = require('../lib/Utils/messages-media')

const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8')

test('message URL scan is length-bounded (65k no-space token)', () => {
    const chats = src('lib/Socket/chats.js')
    assert.match(chats, /token\.slice\(0, 2048\)/)
    const regex = /(https?:\/\/[^\s]+|www\.[^\s]+|[a-zA-Z0-9-]+\.[a-zA-Z]{2,}[^\s]*)/i
    const text = 'a'.repeat(65000)
    const start = Date.now()
    assert.strictEqual(regex.test(text.slice(0, 2048)), false)
    assert.ok(Date.now() - start < 1000, 'bounded scan must not block')
    assert.strictEqual(regex.test('example.com/x'), true)
})

test('receipt ids, scheduled cache, call chain and group-history imports are capped', () => {
    const recv = src('lib/Socket/messages-recv.js')
    assert.match(recv, /\]\.slice\(0, 10000\)/)
    assert.match(recv, /scheduled\.encPayload\.length > 64 \* 1024 \* 1024/)
    assert.match(recv, /setBoundedCache\(scheduledMessageCache/)
    assert.match(recv, /callChainPending >= 5000/)
    assert.match(recv, /groupHistoryImportWaiters/)
    assert.match(recv, /setBoundedCache\(msgRetryCache/)
    assert.match(recv, /setBoundedCache\(callOfferCache/)
})

test('media download rejects declared fileLength over limit before fetching', async () => {
    await assert.rejects(
        downloadContentFromMessage(
            { directPath: '/v/test', mediaKey: Buffer.alloc(32), fileLength: 600 * 1024 * 1024 },
            'document'
        ),
        (err) => err.output?.statusCode === 413
    )
})

test('media downloads are concurrency-capped and proxy DNS warning exists', () => {
    const media = src('lib/Utils/messages-media.js')
    assert.match(media, /MAX_CONCURRENT_DOWNLOADS = 8/)
    assert.match(media, /warnedProxyDnsPinning/)
})

test('scheduled retention is rest of today + 13 days, not 30', () => {
    const { scheduledMessageRetentionSeconds, SCHEDULED_MESSAGE_RETENTION_SECONDS } = require('../lib/Utils/scheduled-message')
    assert.strictEqual(SCHEDULED_MESSAGE_RETENTION_SECONDS, 14 * 86400)
    const now = new Date(2026, 11, 29, 11, 36, 0).getTime()
    const ttl = scheduledMessageRetentionSeconds(now)
    const expiry = new Date(now + ttl * 1000)
    assert.strictEqual(expiry.getHours(), 0)
    assert.strictEqual(expiry.getDate(), 12)
    assert.ok(ttl > 13 * 86400 && ttl <= 14 * 86400)
})
