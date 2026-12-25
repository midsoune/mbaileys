"use strict"
// 142-file review medium/small items 16, 17, 18, 24, 25.
// Run: node --test --test-force-exit lib/Utils/__tests__/fixall-16-17-18-24-25.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')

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

const silent = { level: 'info', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// ---- 24: SPR numeric-only JID comparison ----
const { isMatch, sameUser } = require('../../Socket/send-private-relay')

test('24: a LID rule does not match a phone device with the same digits', () => {
    const lidRule = [{ user: '212600000000', device: null, server: 'lid' }]
    assert.equal(isMatch('212600000000:2@s.whatsapp.net', lidRule), false)
    assert.equal(isMatch('212600000000:2@lid', lidRule), true)
    const pnRule = [{ user: '212600000000', device: null, server: 's.whatsapp.net' }]
    assert.equal(isMatch('212600000000@lid', pnRule), false)
    // c.us / hosted are the phone namespace, hosted.lid the LID one
    assert.equal(isMatch('212600000000@c.us', pnRule), true)
    assert.equal(isMatch('212600000000@hosted', pnRule), true)
    assert.equal(isMatch('212600000000@hosted.lid', lidRule), true)
    // device-scoped rule still honoured
    const devRule = [{ user: '212600000000', device: 2, server: 'lid' }]
    assert.equal(isMatch('212600000000:3@lid', devRule), false)
    assert.equal(isMatch('212600000000:2@lid', devRule), true)
})

test('24: sameUser is namespace-aware (isOwn check)', () => {
    assert.equal(sameUser('212600000000:2@s.whatsapp.net', '212600000000@lid'), false)
    assert.equal(sameUser('212600000000:2@lid', '212600000000@lid'), true)
    assert.equal(sameUser('212600000000@c.us', '212600000000@s.whatsapp.net'), true)
    assert.equal(sameUser(undefined, undefined), false)
    assert.equal(sameUser('212600000000@s.whatsapp.net', undefined), false)
})

// ---- 25: expired tctoken must not be attached ----
const { isTcTokenExpired } = require('../tc-token-utils')
const fs = require('fs')
const path = require('path')

test('25: expiry window is the ~28-day bucket window', () => {
    // Bucket-aligned (current 7-day bucket + previous three), NOT a plain
    // 28-day age limit: usable age is 21-28 days depending on where in its
    // bucket the token was issued. The old assertion `now - 27d` is not
    // expired only during the last day of a bucket, so it failed ~6 days
    // out of 7. Pin `now` inside a bucket and assert the exact boundary.
    const BUCKET = 7 * 86400
    const bucketStart = BUCKET * 3000
    const now = bucketStart + 3600 // 1h into the current bucket
    const cutoff = bucketStart - 3 * BUCKET // start of the oldest valid bucket
    assert.equal(isTcTokenExpired(now, now), false)
    assert.equal(isTcTokenExpired(cutoff, now), false)
    assert.equal(isTcTokenExpired(cutoff - 1, now), true)
    assert.equal(isTcTokenExpired(now - 20 * 86400, now), false)
    // 27 days old but issued 4 buckets ago at this point in the bucket
    assert.equal(isTcTokenExpired(now - 27 * 86400, now), true)
    assert.equal(isTcTokenExpired(now - 35 * 86400, now), true)
    // at the very end of a bucket the same 27-day-old token is still valid
    const endOfBucket = bucketStart + BUCKET - 1
    assert.equal(isTcTokenExpired(endOfBucket - 27 * 86400, endOfBucket), false)
    assert.equal(isTcTokenExpired(undefined, now), true)
    assert.equal(isTcTokenExpired('garbage', now), true)
})

test('25: send path checks expiry before attaching tctoken', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../Socket/messages-send.js'), 'utf8')
    const attach = src.indexOf("tag: 'tctoken'")
    const guard = src.indexOf('isTcTokenExpired(tctokenMap[k].timestamp)')
    assert.ok(guard > 0 && guard < attach, 'expiry guard must precede the tctoken attach')
})

// ---- 18: ownJids captured before pairing ----
const { makeStatusActionMethods } = require('../../Socket/status-actions')

test('18: own identity is read live, not captured at socket build', async () => {
    const authState = { creds: {} } // pre-pairing: no creds.me yet
    const methods = makeStatusActionMethods({
        socket: { readMessages: async () => {} },
        ev: new EventEmitter(),
        authState,
        lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
        logger: silent,
        groupMetadata: async () => ({})
    })
    const ownStatus = {
        key: { id: 'ABC', remoteJid: 'status@broadcast', participant: '212600000000@s.whatsapp.net' },
        message: { conversation: 'hi' }
    }
    // pairing completes after the socket (and these methods) were built
    authState.creds.me = { id: '212600000000:4@s.whatsapp.net', lid: '123456789012345:4@lid' }
    await assert.rejects(() => methods.viewStatus(ownStatus), /another account/)
})

// ---- 17: websocket close/reconnect regression ----
const { WebSocketServer } = require('ws')
const { WebSocketClient } = require('../../Socket/Client/websocket')

const startServer = () => new Promise(resolve => {
    const wss = new WebSocketServer({ port: 0 }, () => resolve(wss))
})

test('17: ws.close() forwards the close event to client listeners', async () => {
    const wss = await startServer()
    try {
        const client = new WebSocketClient(`ws://127.0.0.1:${wss.address().port}`, {})
        const closed = new Promise(resolve => client.once('close', resolve))
        await client.connect()
        await new Promise(resolve => client.once('open', resolve))
        await client.close()
        const code = await Promise.race([
            closed,
            new Promise((_, reject) => setTimeout(() => reject(new Error('close event swallowed')), 3000))
        ])
        assert.equal(typeof code, 'number')
        assert.equal(client.socket, null)
    } finally {
        await new Promise(resolve => wss.close(resolve))
    }
})

test('17: connect() after a remote close does not no-op on the dead socket', async () => {
    const wss = await startServer()
    try {
        const url = `ws://127.0.0.1:${wss.address().port}`
        const client = new WebSocketClient(url, {})
        await client.connect()
        await new Promise(resolve => client.once('open', resolve))
        // server drops the connection; client.close() is never called
        for (const ws of wss.clients) ws.terminate()
        await new Promise(resolve => client.once('close', resolve))
        await client.connect()
        await Promise.race([
            new Promise(resolve => client.once('open', resolve)),
            new Promise((_, reject) => setTimeout(() => reject(new Error('reconnect no-opped')), 3000))
        ])
        assert.equal(client.isOpen, true)
        await client.close()
    } finally {
        await new Promise(resolve => wss.close(resolve))
    }
})

// ---- 16: pre-key upload retry deadlock ----
let fakeWs
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
        this.sent = []
        fakeWs = this
    }
    connect() {}
    async close() { this.isClosed = true }
    send(data, cb) {
        this.sent.push(data)
        cb?.(undefined)
        return true
    }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}

const { makeSocket } = require('../../Socket/socket')
const { Curve, signedKeyPair } = require('../index')
// sendNode refuses to send before the Noise handshake finishes (#3389:
// pre-handshake frames would go out unencrypted), so a fake open transport
// alone no longer reaches ws.send. Simulate the finished handshake the
// upload normally runs after; the retry assertions below are unchanged.
const noiseHandler = require('../noise-handler')
const finishedNoise = () => ({
    isFinished: true,
    encodeFrame: data => data,
    decodeFrame: async () => {},
    encrypt: data => data,
    finishInit: async () => {},
    processHandshake: async () => new Uint8Array(),
    destroy() {}
})

test('16: failed pre-key upload retries instead of deadlocking on itself', async () => {
    const identity = Curve.generateKeyPair()
    const realMakeNoiseHandler = noiseHandler.makeNoiseHandler
    noiseHandler.makeNoiseHandler = finishedNoise
    let sock
    try {
        sock = makeSocket({
        waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
        connectTimeoutMs: 1000,
        keepAliveIntervalMs: 30000,
        defaultQueryTimeoutMs: 30, // every upload query times out fast
        qrTimeout: 60000,
        logger: silent,
        browser: 'chrome',
        transactionOpts: { maxCommitRetries: 1, delayBetweenTriesMs: 1 },
        auth: {
            creds: {
                me: { id: '212600000000@s.whatsapp.net' },
                registered: true,
                registrationId: 1234,
                nextPreKeyId: 1,
                firstUnuploadedPreKeyId: 1,
                signedIdentityKey: identity,
                signedPreKey: { keyId: 1, keyPair: signedKeyPair(identity, 1) }
            },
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
    } finally {
        noiseHandler.makeNoiseHandler = realMakeNoiseHandler
    }
    fakeWs.isOpen = true // let sendNode reach the fake transport; replies never arrive
    const started = Date.now()
    await assert.rejects(
        () => sock.uploadPreKeys(5),
        err => !/Pre-key upload timeout/.test(err.message)
    )
    const elapsed = Date.now() - started
    // initial attempt + 3 retries, backoff 1s+2s+4s; the deadlock
    // burned the full 30s UPLOAD_TIMEOUT with a single send
    assert.equal(fakeWs.sent.length, 4)
    assert.ok(elapsed < 20000, `took ${elapsed}ms`)
    sock.end?.(undefined)
})
