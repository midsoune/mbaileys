"use strict"
// Upstream #3310/#3315/#3316/#3317 ports, adapted to the single-socket fork,
// plus H3 (websocket close-code mapping) and H4 (end/connect/logout)
// regressions. Fake transport/noise, no network or session.
// Run: node --test --test-force-exit lib/Utils/__tests__/socket-waiters-3310-3315-3316-3317.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('path')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const { proto } = require('../../../WAProto')

// Fake noise that completes the handshake, as in pr3397-socket: since
// #3389 sendNode rightly rejects before the handshake finishes, so a
// socket that is meant to send (ping reply #3310, query #3315) must
// handshake first. encodeFrame keeps the 7-byte intro/length prefix the
// ping test strips. Assertions below are unchanged by this harness fix.
const noisePath = path.join(__dirname, '../noise-handler.js')
require.cache[noisePath] = {
    id: noisePath, filename: noisePath, loaded: true,
    exports: {
        verifyNoiseCertificateChain: () => {},
        makeNoiseHandler: () => {
            let greeted = false
            let finished = false
            return {
                get isFinished() { return finished },
                encodeFrame: (data) => Buffer.concat([Buffer.alloc(7), Buffer.from(data)]),
                encrypt: (data) => data,
                processHandshake: () => new Uint8Array(),
                finishInit: async () => { finished = true },
                destroy: () => {},
                decodeFrame: async (data, onFrame) => {
                    if (!greeted) {
                        greeted = true
                        return onFrame(proto.HandshakeMessage.encode({ serverHello: {} }).finish())
                    }
                    return onFrame(data)
                }
            }
        }
    }
}

// fake transport: makeSocket must not touch the network
let fakeWs
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
        this.hasFailed = false
        this.sent = []
        this.sendErr = null
        this.closeCalls = 0
        fakeWs = this
    }
    connect() {}
    async close() { this.closeCalls++; this.isClosed = true; this.isOpen = false }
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

const { makeSocket } = require('../../Socket/socket')
const { decodeBinaryNode } = require('../../WABinary')
const { WebSocketClient } = require('../../Socket/Client/websocket')
const { initAuthCreds } = require('../auth-utils')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { DisconnectReason } = require('../../Types')

// handshake=false leaves the transport unopened (waitForSocketOpen and
// buffered-flush tests need a connection that never came up)
const makeSock = async (handshake = true) => {
    const creds = initAuthCreds()
    creds.me = { id: '212600000000@s.whatsapp.net', name: 'Test User' }
    creds.registered = true
    const sock = makeSocket({
        ...DEFAULT_CONNECTION_CONFIG,
        connectTimeoutMs: 1000,
        keepAliveIntervalMs: 30000,
        defaultQueryTimeoutMs: 60000,
        qrTimeout: 60000,
        logger: silent,
        browser: 'chrome',
        transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
        auth: {
            creds,
            keys: { get: async () => ({}), set: async () => {} }
        },
        makeSignalRepository: () => ({
            lidMapping: {
                storeLIDPNMappings: async () => {},
                getLIDForPN: async () => null,
                getPNForLID: async () => null
            },
            migrateSession: async () => ({ migrated: 0 })
        })
    })
    const ws = fakeWs
    if (handshake) {
        ws.isOpen = true
        ws.emit('open')
        ws.emit('message', Buffer.alloc(1)) // fake noise answers the server hello
        for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r))
        ws.sent = []
    }
    return sock
}

const tick = () => new Promise(resolve => setImmediate(resolve))
// reject if `promise` does not settle quickly: these waiters used to hang for their full timeout (or forever)
const settlesFast = promise => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('waiter hung')), 1000).unref?.())
])

test('#3310 server ping (urn:xmpp:ping, type get) is answered with a result iq', async () => {
    const sock = await makeSock()
    const ws = fakeWs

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
    const sock = await makeSock(false) // never opened: waitForSocketOpen must pend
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
    const sock = await makeSock()
    const ws = fakeWs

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
    const sock = await makeSock(false)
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

test('H3 websocket close codes map sensibly and keep wsCloseCode', async () => {
    const cases = [
        // [ws code, DisconnectReason, kind] — 428 only for a clean close
        [1000, DisconnectReason.connectionClosed, 'normal'],
        [4000, DisconnectReason.connectionClosed, 'application'],
        [1012, DisconnectReason.restartRequired, 'service-restart'],
        [1001, DisconnectReason.unavailableService, 'going-away'],
        [1011, DisconnectReason.unavailableService, 'server-error'],
        [1013, DisconnectReason.unavailableService, 'try-again-later'],
        [1006, DisconnectReason.connectionLost, 'abnormal'],
        [1005, DisconnectReason.connectionLost, 'abnormal'],
        [undefined, DisconnectReason.connectionLost, 'abnormal']
    ]
    for (const [code, statusCode, kind] of cases) {
        const sock = await makeSock()
        const ws = fakeWs
        const updates = []
        sock.ev.on('connection.update', u => updates.push(u))
        ws.emit('close', code, Buffer.from('bye'))
        const close = updates.find(u => u.connection === 'close')
        assert.ok(close, `close reported for ws code ${code}`)
        const err = close.lastDisconnect.error
        assert.equal(err.output.statusCode, statusCode, `ws code ${code}`)
        assert.equal(err.data.wsCloseCode, code, 'raw ws code preserved')
        assert.equal(err.data.wsCloseReason, 'bye')
        assert.equal(err.data.wsCloseKind, kind)
        await sock.end(new Error('done')) // already ended: same promise, first error wins
    }
})

test('H4 end() awaits the websocket close and a second end() shares it', async () => {
    const sock = await makeSock()
    const ws = fakeWs
    let releaseClose
    ws.close = () => new Promise(resolve => {
        ws.closeCalls++
        releaseClose = () => { ws.isClosed = true; ws.isOpen = false; resolve() }
    })
    const updates = []
    sock.ev.on('connection.update', u => updates.push(u))

    let ended = false
    const first = sock.end(new Error('bye')).then(() => { ended = true })
    const second = sock.end(new Error('again'))
    assert.equal(second, sock.end(new Error('third')), 'one shared end promise')
    // the close is reported in the same turn, before the ws finishes closing
    assert.equal(updates.filter(u => u.connection === 'close').length, 1)
    assert.equal(sock.getStatus(), 'close')
    await sleep(20)
    assert.equal(ended, false, 'end() must wait for the websocket close')
    assert.equal(ws.closeCalls, 1, 'websocket closed once')

    releaseClose()
    await first
    await second
    assert.equal(ended, true)
})

test('H4 logout() ends as loggedOut even when the unlink stanza fails', async () => {
    const sock = await makeSock()
    const ws = fakeWs
    const updates = []
    sock.ev.on('connection.update', u => updates.push(u))
    ws.sendErr = new Error('send boom')

    await assert.rejects(sock.logout(), /send boom/)
    const close = updates.find(u => u.connection === 'close')
    assert.ok(close, 'connection still ended')
    assert.equal(close.lastDisconnect.error.output.statusCode, DisconnectReason.loggedOut)
    assert.equal(ws.isClosed, true)
})

test('H4 connect() while CLOSING waits, then really connects', async () => {
    const client = new WebSocketClient('wss://example.invalid', { connectTimeoutMs: 100 })
    client.on('error', () => {}) // the replacement socket cannot reach example.invalid
    const old = new EventEmitter()
    old.readyState = 2 // CLOSING
    old.setMaxListeners(0)
    client.socket = old

    let connected = false
    const connecting = client.connect().then(() => { connected = true })
    await sleep(20)
    assert.equal(connected, false, 'connect() must not silently no-op while CLOSING')
    assert.equal(client.socket, old, 'no replacement before the old socket closes')

    old.readyState = 3 // CLOSED
    old.emit('close', 1000, Buffer.from(''))
    await connecting
    assert.equal(connected, true)
    assert.ok(client.socket && client.socket !== old, 'a new socket was created')
    await client.close()
    assert.equal(client.socket, null)
})

test('H4 connect() while OPEN keeps the existing socket', async () => {
    const client = new WebSocketClient('wss://example.invalid', {})
    const socket = new EventEmitter()
    socket.readyState = 1 // OPEN
    client.socket = socket
    await client.connect()
    assert.equal(client.socket, socket)
    client.socket = null
})
