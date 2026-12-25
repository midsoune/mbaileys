"use strict"
// Upstream #3310/#3315/#3316/#3317 ports, adapted to the single-socket fork.
// Run: node --test lib/Utils/__tests__/socket-waiters-3310-3315-3316-3317.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('path')

const silent = { level: 'info', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// fake transport: makeSocket must not touch the network
let fakeWs
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
        this.sent = []
        this.sendErr = null
        fakeWs = this
    }
    connect() {}
    async close() { this.isClosed = true }
    send(data, cb) {
        this.sent.push(data)
        cb?.(this.sendErr || undefined)
        return true
    }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}

// finished-handshake noise stub: sendNode rejects before the handshake
// (#3389), and these tests exercise the post-handshake paths
const noisePath = require.resolve('../noise-handler')
require.cache[noisePath] = { id: noisePath, filename: noisePath, loaded: true, exports: {
    makeNoiseHandler: ({ NOISE_HEADER }) => {
        let sentIntro = false
        return {
            isFinished: true,
            encrypt: d => d, decrypt: d => d, authenticate() {}, mixIntoKey: async () => {},
            finishInit: async () => {}, processHandshake: async () => Buffer.alloc(0), destroy() {},
            encodeFrame(data) {
                const intro = sentIntro ? 0 : NOISE_HEADER.length
                const frame = Buffer.alloc(intro + 3 + data.byteLength)
                if (!sentIntro) { frame.set(NOISE_HEADER); sentIntro = true }
                frame.writeUInt8(data.byteLength >> 16, intro)
                frame.writeUInt16BE(65535 & data.byteLength, intro + 1)
                frame.set(data, intro + 3)
                return frame
            },
            decodeFrame: async () => {}
        }
    },
    verifyNoiseCertificateChain() {}
} }
const { makeSocket } = require('../../Socket/socket')
const { decodeBinaryNode } = require('../../WABinary')
const { WebSocketClient } = require('../../Socket/Client/websocket')

const makeSock = () => makeSocket({
    waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
    connectTimeoutMs: 1000,
    keepAliveIntervalMs: 30000,
    defaultQueryTimeoutMs: 60000,
    qrTimeout: 60000,
    logger: silent,
    browser: 'chrome',
    transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
    auth: {
        creds: { me: { id: '212600000000@s.whatsapp.net' }, registered: true },
        keys: { get: async () => ({}), set: async () => {} }
    },
    makeSignalRepository: () => ({
        lidMapping: {
            storeLIDPNMappings: async () => {},
            getLIDForPN: async () => null,
            getPNForLID: async () => null
        }
    })
})

const tick = () => new Promise(resolve => setImmediate(resolve))
// reject if `promise` does not settle quickly: these waiters used to hang for their full timeout (or forever)
const settlesFast = promise => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('waiter hung')), 1000).unref?.())
])

test('#3310 server ping (urn:xmpp:ping, type get) is answered with a result iq', async () => {
    const sock = makeSock()
    const ws = fakeWs
    ws.isOpen = true
    await tick()

    ws.emit('CB:iq,xmlns:urn:xmpp:ping', { tag: 'iq', attrs: { type: 'get', from: 's.whatsapp.net', id: 'ping-1', xmlns: 'urn:xmpp:ping' } })
    await tick()
    assert.equal(ws.sent.length, 1)
    // noise intro header (4 bytes) + 3-byte frame length precede the binary node
    const node = await decodeBinaryNode(ws.sent[0].subarray(7))
    assert.equal(node.tag, 'iq')
    assert.deepEqual(node.attrs, { to: 's.whatsapp.net', type: 'result', id: 'ping-1' })

    // a result stanza is not a ping request: no reply
    ws.emit('CB:iq,xmlns:urn:xmpp:ping', { tag: 'iq', attrs: { type: 'result', from: 's.whatsapp.net', id: 'ping-2', xmlns: 'urn:xmpp:ping' } })
    await tick()
    assert.equal(ws.sent.length, 1)
    sock.end(new Error('done'))
})

test('#3315 end() settles waitForMessage and waitForSocketOpen instead of hanging', async () => {
    const sock = makeSock()
    const ws = fakeWs
    await tick()

    const waitMsg = sock.waitForMessage('never-answered', 60000)
    const waitOpen = sock.waitForSocketOpen() // no timeout of its own
    const endErr = new Error('local end')
    sock.end(endErr)

    await assert.rejects(settlesFast(waitMsg), err => err === endErr)
    await assert.rejects(settlesFast(waitOpen), err => err === endErr)
    assert.equal(ws.listenerCount('TAG:never-answered'), 0)

    // waits started after end() reject at once, they can never be answered
    await assert.rejects(settlesFast(sock.waitForMessage('late', 60000)), /Connection Closed/)
    await assert.rejects(settlesFast(sock.waitForSocketOpen()), /Connection Closed/)
})

test('#3315 query() rejects on send failure and frees its waiter', async () => {
    const sock = makeSock()
    const ws = fakeWs
    ws.isOpen = true
    await tick()

    ws.sendErr = new Error('send boom')
    await assert.rejects(
        settlesFast(sock.query({ tag: 'iq', attrs: { id: 'q1', to: 's.whatsapp.net', type: 'get' } }, 60000)),
        /send boom/
    )
    assert.equal(ws.listenerCount('TAG:q1'), 0)

    // the same id is usable again right away
    ws.sendErr = null
    const wait = sock.query({ tag: 'iq', attrs: { id: 'q1', to: 's.whatsapp.net', type: 'get' } }, 60000)
    await tick()
    ws.emit('TAG:q1', { tag: 'iq', attrs: { id: 'q1', type: 'result' } })
    assert.equal((await settlesFast(wait)).attrs.type, 'result')
    sock.end(new Error('done'))
})

test('#3317 a throwing buffered-events flush does not block connection.update close', async () => {
    const sock = makeSock()
    await tick() // initial buffer started
    const updates = []
    sock.ev.on('connection.update', update => updates.push(update))
    const realFlush = sock.ev.flush
    sock.ev.flush = () => { throw new Error('listener boom') }

    sock.end(new Error('bye'))
    realFlush() // clear the buffer auto-flush timer the stub bypassed
    await tick(); await tick() // close waits for held events (#3414)
    assert.equal(updates.length, 1)
    assert.equal(updates[0].connection, 'close')
    assert.equal(sock.getStatus(), 'close')
})

test('#3316 send() without a socket calls back with an error and returns false', async () => {
    const client = new WebSocketClient('wss://example.invalid', {})
    const err = await new Promise(resolve => {
        assert.equal(client.send(Buffer.from('x'), resolve), false)
    })
    assert.match(err.message, /not open/)
})

test('#3316 close() terminates a socket that never answers the close frame', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
        const client = new WebSocketClient('wss://example.invalid', {})
        const socket = new EventEmitter()
        socket.readyState = 1 // OPEN
        let terminated = false
        socket.close = () => {} // dead peer: no close frame ever comes back
        socket.terminate = () => {
            terminated = true
            socket.readyState = 3 // CLOSED
            socket.emit('close')
        }
        client.socket = socket

        const closing = client.close()
        t.mock.timers.tick(2000)
        await closing
        assert.equal(terminated, true)
        assert.equal(client.socket, null)
    } finally {
        t.mock.timers.reset()
    }
})

test('#3316 close() resolves on the close frame without terminating', async () => {
    const client = new WebSocketClient('wss://example.invalid', {})
    const socket = new EventEmitter()
    socket.readyState = 1
    socket.close = () => {
        socket.readyState = 3
        socket.emit('close')
    }
    socket.terminate = () => { throw new Error('must not terminate') }
    client.socket = socket

    await client.close()
    assert.equal(client.socket, null)
})
