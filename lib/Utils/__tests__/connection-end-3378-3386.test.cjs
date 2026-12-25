"use strict"
// Original #3378 (hand over decrypted messages when the connection ends,
// on top of #3373) + #3386 (emit waiting own messages on end/destroy).
// Run: node --test --test-force-exit lib/Utils/__tests__/connection-end-3378-3386.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('../index')
const { makeEventBuffer } = require('../event-buffer')
const { WebSocketClient } = require('../../Socket/Client/websocket')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { makeMessagesSocket } = require('../../Socket/messages-send')
const makeWASocket = require('../../Socket').default
const { encodeWAMessage } = require('../generics')

const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, level: 'silent', child() { return logger } }
const delay = (ms) => new Promise(r => setTimeout(r, ms))
const CHAT = '120363000000000002@newsletter'

test('#3378 hasFailed still tells after close() whether the peer ended it', async () => {
    const peer = new WebSocketClient('wss://example.invalid', {})
    peer.socket = { readyState: 3, _socket: null } // CLOSED by the server
    await peer.close()
    assert.equal(peer.socket, null)
    assert.equal(peer.hasFailed, true)

    const mine = new WebSocketClient('wss://example.invalid', {})
    const open = { readyState: 1, _socket: { writable: true }, close() { this.readyState = 3 }, once() {}, off() {}, removeListener() {} }
    mine.socket = open
    mine.socketListeners = new Map()
    await mine.close()
    assert.equal(mine.hasFailed, false)
})

test('#3378 held buffer does not send creds.update after the socket ended', () => {
    const ev = makeEventBuffer(logger)
    const creds = []
    const upserts = []
    ev.on('creds.update', (c) => creds.push(c))
    ev.on('messages.upsert', (m) => upserts.push(m))
    const release = ev.hold()
    ev.emit('creds.update', { n: 1 })
    ev.removeAllListeners() // connection ended while work was held
    assert.equal(ev.emit('creds.update', { n: 2 }), false)
    ev.emit('messages.upsert', { messages: [{ key: { id: '1' } }], type: 'notify' })
    release()
    assert.deepEqual(creds, [{ n: 1 }])
    assert.equal(upserts.length, 1)
    assert.equal(ev.listenerCount('messages.upsert'), 0)
})

test('#3378 held buffer removes listeners after 5s when the work hangs', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
        const ev = makeEventBuffer(logger)
        const upserts = []
        ev.on('messages.upsert', (m) => upserts.push(m))
        const release = ev.hold()
        ev.removeAllListeners()
        t.mock.timers.tick(4999)
        ev.emit('messages.upsert', { messages: [{ key: { id: '1' } }], type: 'notify' })
        assert.equal(upserts.length, 1)
        t.mock.timers.tick(1)
        ev.emit('messages.upsert', { messages: [{ key: { id: '2' } }], type: 'notify' })
        release() // late release is a no-op, not a second removal
        assert.equal(upserts.length, 1)
        assert.equal(ev.listenerCount('messages.upsert'), 0)
    } finally {
        t.mock.timers.reset()
    }
})

const makeAuth = () => ({
    creds: { me: { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid' }, registered: true },
    keys: { async get() { return {} }, async set() {}, async transaction(work) { await work() } }
})

// The fork connects at construction; swap the real (unreachable) socket
// for a fake one so no network close interferes with the test.
const fakeSocket = (sock, open = true) => {
    const real = sock.ws.socket
    real?.removeAllListeners()
    real?.on('error', () => {})
    real?.terminate?.()
    sock.ws.socketListeners.clear()
    sock.ws.socket = open
        ? { readyState: 1, _socket: { writable: true }, close() { this.readyState = 3 }, once() {}, off() {}, removeListener() {}, terminate() {} }
        : null
    sock.ws.hadFailed = false
}

const textMessage = (id) => ({
    tag: 'message',
    attrs: { id, from: '9990002@lid', type: 'text', t: '1700000000' },
    content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.from(id) }]
})

test('#3378 a socket that never connected decrypts and emits handed messages; after end it does not', async () => {
    const sock = makeWASocket({
        ...DEFAULT_CONNECTION_CONFIG, logger, auth: makeAuth(), defaultQueryTimeoutMs: 50
    })
    fakeSocket(sock, false)
    let decrypted = 0
    sock.signalRepository.decryptMessage = async () => {
        decrypted++
        return encodeWAMessage({ conversation: 'hi' })
    }
    const seen = []
    sock.ev.on('messages.upsert', ({ messages }) => seen.push(...messages.map(m => m.key.id)))
    await delay(20)
    sock.ws.emit('CB:message', textMessage('HANDED-OVER'))
    await delay(400)
    sock.ev.flush()
    assert.deepEqual(seen, ['HANDED-OVER'])
    assert.equal(decrypted, 1)

    await sock.end(undefined)
    sock.ws.emit('CB:message', textMessage('AFTER-END'))
    await delay(100)
    assert.equal(decrypted, 1)
})

test('#3378 a message queued before the end stays undecrypted for redelivery', async () => {
    const sock = makeWASocket({
        ...DEFAULT_CONNECTION_CONFIG, logger, auth: makeAuth(), defaultQueryTimeoutMs: 50
    })
    fakeSocket(sock)
    let decrypted = 0
    sock.signalRepository.decryptMessage = async () => {
        decrypted++
        return encodeWAMessage({ conversation: 'hi' })
    }
    await delay(20)
    let finish
    const finished = new Promise(r => { finish = r })
    void sock.processingMutex.mutex(() => finished)
    sock.ws.emit('CB:message', textMessage('QUEUED'))
    await delay(50)
    await sock.end(undefined)
    finish()
    await delay(100)
    assert.equal(decrypted, 0)
})

const setupOwn = async (emitOwnEvents = true) => {
    const sock = makeMessagesSocket({
        ...DEFAULT_CONNECTION_CONFIG, logger, auth: makeAuth(), emitOwnEvents
    })
    fakeSocket(sock)
    sock.relayMessage = async () => {}
    const seen = []
    sock.ev.on('messages.upsert', ({ messages, type }) =>
        seen.push(...messages.map(m => `${type} ${m.key.id}`)))
    sock.ev.on('connection.update', ({ connection }) => {
        if (connection === 'close') seen.push('close')
    })
    await delay(20)
    let finish
    const finished = new Promise(r => { finish = r })
    return {
        sock,
        seen,
        finish,
        keepBusy: () => void sock.processingMutex.mutex(() => finished)
    }
}

test('#3386 waiting own messages come before the close on end()', async () => {
    const { sock, seen, keepBusy, finish } = await setupOwn()
    keepBusy()
    await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
    await sock.sendMessage(CHAT, { text: 'two' }, { messageId: 'TWO' })
    await delay(30)
    assert.deepEqual(seen, [])
    await sock.end(undefined)
    finish()
    await delay(100)
    assert.deepEqual(seen, ['append ONE', 'append TWO', 'close'])
})

test('#3386 waiting own messages come before the close on destroy()', async () => {
    const { sock, seen, keepBusy, finish } = await setupOwn()
    keepBusy()
    await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
    await sock.destroy()
    finish()
    await delay(100)
    assert.deepEqual(seen, ['append ONE', 'close'])
})

test('#3386 waiting own messages are not lost when the connection drops by itself', async () => {
    const { sock, seen, keepBusy, finish } = await setupOwn()
    keepBusy()
    await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
    sock.ws.emit('close')
    finish()
    await delay(150)
    assert.deepEqual(seen, ['close', 'append ONE'])
})

test('#3386 own message comes once when processing frees before the end', async () => {
    const { sock, seen, keepBusy, finish } = await setupOwn()
    keepBusy()
    await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
    finish()
    await delay(100)
    sock.ev.flush()
    await sock.end(undefined)
    await delay(100)
    assert.deepEqual(seen, ['append ONE', 'close'])
})

test('#3386 emitOwnEvents: false stays off on end', async () => {
    const { sock, seen, keepBusy, finish } = await setupOwn(false)
    keepBusy()
    await sock.sendMessage(CHAT, { text: 'one' }, { messageId: 'ONE' })
    await sock.end(undefined)
    finish()
    await delay(50)
    assert.deepEqual(seen, ['close'])
})
