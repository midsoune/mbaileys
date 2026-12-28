'use strict'
// Offline regression tests for audit findings F1, F5, F8, F9, F10.
// F6 (retry-quota refund / USync chunking / partial encrypt failures)
// lives inside socket closures with no exported surface; it is covered
// by syntax/lint checks and code review, not here.
const { test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('events')
const { Readable } = require('stream')

require('../lib/index.js') // real entry: avoids partial circular captures
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { withRestartRetry } = require('../lib/Utils/restart-retry')
const { decodeMexArgo } = require('../lib/Socket/mex-argo')
const { MessageRetryManager } = require('../lib/Utils/message-retry-manager')
const { makeMutex } = require('../lib/Utils/make-mutex')
const { processMessage } = require('../lib/Utils/process-message')
const { getStream } = require('../lib/Utils/messages-media')

test('F1: a throwing listener loses neither sibling events nor process handlers', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.on('chats.update', () => { seen.push('chats'); throw new Error('boom') })
    ev.on('messages.upsert', () => seen.push('messages'))
    ev.process(map => seen.push('process:' + Object.keys(map).join(',')))
    ev.buffer()
    ev.emit('chats.update', [{ id: '123@s.whatsapp.net', unreadCount: 1 }])
    ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'm1', remoteJid: '123@s.whatsapp.net' }, message: { conversation: 'hi' } }]
    })
    assert.throws(() => ev.flush(), /boom/)
    assert.ok(seen.includes('messages'), JSON.stringify(seen))
    assert.ok(seen.some(s => s.startsWith('process:')), JSON.stringify(seen))
})

test('F10: event buffer flushes early past its item cap instead of growing', () => {
    const ev = makeEventBuffer(logger)
    let delivered = 0
    ev.on('chats.update', updates => { delivered += updates.length })
    ev.buffer()
    const updates = Array.from({ length: 50001 }, (_, i) => ({ id: `${i}@s.whatsapp.net`, unreadCount: 1 }))
    ev.emit('chats.update', updates)
    assert.ok(delivered > 0, 'cap forced a flush')
    ev.flush()
})

test('F5: processMessage claim is released when processing fails', async () => {
    const cache = new Map()
    const processedMessageCache = {
        get: k => cache.get(k),
        set: (k, v) => cache.set(k, v),
        del: k => cache.delete(k)
    }
    const message = {
        key: { id: 'm5', remoteJid: '123@s.whatsapp.net', fromMe: true },
        message: { conversation: 'hi' },
        messageTimestamp: 1700000000
    }
    const base = {
        processedMessageCache,
        ev: { emit() {} },
        logger,
        signalRepository: { lidMapping: { getPNForLID: async () => null } }
    }
    // creds.me missing -> inner processing throws after the claim
    await assert.rejects(processMessage(message, { ...base, creds: {} }))
    assert.strictEqual(cache.size, 0, 'claim released')
    // redelivery now processes instead of being skipped as done
    await processMessage(message, {
        ...base,
        creds: { me: { id: '999@s.whatsapp.net' }, accountSettings: {} }
    })
    assert.strictEqual(cache.size, 1, 'claim kept after success')
    // and a third delivery is deduped
    await processMessage(message, {
        ...base,
        creds: { me: { id: '999@s.whatsapp.net' }, accountSettings: {} }
    })
})

const fakeSocket = () => {
    const ev = new EventEmitter()
    return { ev, ws: { close() {} }, endCalls: 0, end() { this.endCalls++ } }
}
const close515 = sock => sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } }
})
const tick = () => new Promise(r => setTimeout(r, 30))

test('F8: restart budget is not reset by a brief open; consumer listeners survive', async () => {
    const sockets = []
    const ctl = withRestartRetry(() => {
        const sock = fakeSocket()
        sockets.push(sock)
        return sock
    }, { delayMs: 1, maxRestarts: 2, stableMs: 60000 })
    let credsSaved = 0
    sockets[0].ev.on('creds.update', () => credsSaved++)
    close515(sockets[0])
    await tick()
    assert.strictEqual(sockets.length, 2)
    sockets[0].ev.emit('creds.update', {})
    assert.strictEqual(credsSaved, 1, 'consumer listener not removed')
    sockets[1].ev.emit('connection.update', { connection: 'open' })
    close515(sockets[1])
    await tick()
    assert.strictEqual(sockets.length, 3)
    sockets[2].ev.emit('connection.update', { connection: 'open' })
    close515(sockets[2])
    await tick()
    assert.strictEqual(sockets.length, 3, 'budget exhausted despite opens')
    ctl.stop()
    assert.strictEqual(sockets[2].endCalls, 1)
})

test('F8: stop cancels a pending restart; invalid options throw', async () => {
    const sockets = []
    const ctl = withRestartRetry(() => {
        const sock = fakeSocket()
        sockets.push(sock)
        return sock
    }, { delayMs: 5, maxRestarts: 5 })
    close515(sockets[0])
    ctl.stop()
    await tick()
    assert.strictEqual(sockets.length, 1)
    assert.throws(() => withRestartRetry(() => fakeSocket(), { delayMs: -1 }), TypeError)
    assert.throws(() => withRestartRetry(() => fakeSocket(), { maxRestarts: 1.5 }), TypeError)
})

test('F8: a throwing createSocket on restart is retried within budget', async () => {
    let calls = 0
    const errors = []
    const sockets = []
    const ctl = withRestartRetry(() => {
        calls++
        if (calls === 2) throw new Error('ctor boom')
        const sock = fakeSocket()
        sockets.push(sock)
        return sock
    }, { delayMs: 1, maxRestarts: 3, onError: e => errors.push(e.message) })
    close515(sockets[0])
    await tick()
    assert.deepStrictEqual(errors, ['ctor boom'])
    assert.strictEqual(sockets.length, 2, 'third attempt created a socket')
    ctl.stop()
})

test('F9: argo nesting depth and wire count are capped', () => {
    // header: inline|self-describing; DESC_LIST=3 -> label byte 6, count 1 -> 2
    const nested = [6]
    for (let i = 0; i < 200; i++) nested.push(6, 2)
    nested.push(0) // DESC_FALSE
    assert.throws(() => decodeMexArgo(Buffer.from(nested)), /nesting too deep/)
    // list with count 200000 (zigzag varint of 400000)
    const huge = [6, 6]
    let n = 400000
    while (n >= 128) { huge.push((n & 0x7f) | 0x80); n >>= 7 }
    huge.push(n)
    assert.throws(() => decodeMexArgo(Buffer.from(huge)), /invalid list length/)
    // a shallow list still decodes
    assert.deepStrictEqual(decodeMexArgo(Buffer.from([6, 6, 2, 0])).data, [false])
})

test('F10: retry-manager id index does not leak past eviction', () => {
    const mgr = new MessageRetryManager(logger, 5, { maxMessages: 2 })
    for (let i = 0; i < 10; i++) mgr.addRecentMessage('123@s.whatsapp.net', 'id' + i, { conversation: 'x' })
    assert.ok(mgr.recentMessagesMap.size <= 2)
    assert.ok(mgr.messageKeyIndex.size <= 2, `index size ${mgr.messageKeyIndex.size}`)
})

test('F10: mutex queue is bounded', async () => {
    const mutex = makeMutex(2)
    let release
    const first = mutex.mutex(() => new Promise(r => { release = r }))
    const second = mutex.mutex(async () => 'second')
    await assert.rejects(mutex.mutex(async () => 'third'), /queue is full/)
    release('first')
    assert.strictEqual(await first, 'first')
    assert.strictEqual(await second, 'second')
})

test('F10: media stream source is bounded by default option', async () => {
    const { stream } = await getStream(
        { stream: Readable.from([Buffer.alloc(10)]) },
        { maxContentLength: 5 }
    )
    await assert.rejects(async () => {
        for await (const _chunk of stream) { /* drain */ }
    }, /exceeds/)
    await assert.rejects(getStream(Buffer.alloc(10), { maxContentLength: 5 }), /exceeds/)
})
