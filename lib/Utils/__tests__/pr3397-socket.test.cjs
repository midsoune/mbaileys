"use strict"
// Original #3397 in the base socket: loginFailure before the close,
// partial accountSettings keeping the default timer, and a digest
// mismatch uploading a repair bundle. Fake transport/noise, no network.
// Run: node --test --test-force-exit lib/Utils/__tests__/pr3397-socket.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const { proto } = require('../../../WAProto')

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
                encodeFrame: (data) => data,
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

let fakeWs
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
        this.hasFailed = false
        this.sent = []
        fakeWs = this
    }
    connect() {}
    async close() { this.isClosed = true; this.isOpen = false }
    send(data, cb) { this.sent.push(Buffer.from(data)); cb?.(); return true }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}
delete require.cache[path.join(__dirname, '../../Socket/socket.js')]
const { makeSocket } = require('../../Socket/socket')
const { initAuthCreds, addTransactionCapability } = require('../auth-utils')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { decodeBinaryNode } = require('../../WABinary')

const setup = async () => {
    const creds = initAuthCreds()
    creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
    creds.registered = true
    creds.accountSettings = {
        unarchiveChats: false,
        defaultDisappearingMode: { ephemeralExpiration: 86400, ephemeralSettingTimestamp: 100 }
    }
    const data = {}
    const keys = addTransactionCapability({
        get: async (type, ids) => Object.fromEntries(ids.filter(id => data[`${type}:${id}`]).map(id => [id, data[`${type}:${id}`]])),
        set: async (entries) => {
            for (const [type, values] of Object.entries(entries)) {
                for (const [id, value] of Object.entries(values)) {
                    if (value === null) delete data[`${type}:${id}`]
                    else data[`${type}:${id}`] = value
                }
            }
        }
    }, silent)
    const sock = makeSocket({
        ...DEFAULT_CONNECTION_CONFIG,
        logger: silent,
        browser: 'chrome',
        auth: { creds, keys },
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
    ws.isOpen = true
    ws.emit('open')
    ws.emit('message', Buffer.alloc(1))
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r))
    ws.sent = []
    return { sock, ws, creds, data }
}

const sentNodes = async (ws) => {
    const nodes = []
    for (const frame of ws.sent) {
        try { nodes.push(await decodeBinaryNode(frame)) } catch {}
    }
    return nodes
}

const waitForSent = async (ws, pred, what) => {
    for (let i = 0; i < 100; i++) {
        const nodes = await sentNodes(ws)
        const found = nodes.find(pred)
        if (found) return found
        await sleep(10)
    }
    throw new Error(`timed out waiting for ${what}`)
}

test('#3397 CB:failure emits loginFailure before the close, even if a listener throws', async () => {
    const { sock, ws } = await setup()
    const updates = []
    sock.ev.on('connection.update', (u) => {
        updates.push(u)
        if (u.loginFailure) throw new Error('listener boom')
    })
    assert.throws(
        () => ws.emit('CB:failure', { tag: 'failure', attrs: { reason: '402', expire: '3600', code: 'x' } }),
        /listener boom/
    )
    const failure = updates.find(u => u.loginFailure)?.loginFailure
    assert.equal(failure.kind, 'temporarily-banned')
    assert.equal(failure.reason, 402)
    assert.ok(failure.expiresAt instanceof Date)
    await new Promise(r => setTimeout(r, 50)) // close waits for held events (#3414)
    assert.ok(updates.some(u => u.connection === 'close'), 'connection still ended')
})

test('#3397 partial accountSettings update keeps the default disappearing timer', async () => {
    const { sock, creds } = await setup()
    try {
        sock.ev.emit('creds.update', { accountSettings: { unarchiveChats: true } })
        assert.deepEqual(creds.accountSettings, {
            unarchiveChats: true,
            defaultDisappearingMode: { ephemeralExpiration: 86400, ephemeralSettingTimestamp: 100 }
        })
    } finally {
        sock.end(new Error('done'))
    }
})

const uintBytes = (value, length) => {
    const bytes = Buffer.alloc(length)
    for (let i = length - 1; i >= 0; i--) { bytes[i] = value % 256; value = Math.floor(value / 256) }
    return bytes
}

test('#3397 digest mismatch twice uploads a repair bundle and stamps the repair', async () => {
    const { sock, ws, creds } = await setup()
    try {
        const digestReply = (id) => ({
            tag: 'iq', attrs: { id, type: 'result' },
            content: [{ tag: 'digest', attrs: {}, content: [
                { tag: 'registration', attrs: {}, content: uintBytes(creds.registrationId + 1, 4) },
                { tag: 'identity', attrs: {}, content: Buffer.from(creds.signedIdentityKey.public) },
                { tag: 'skey', attrs: {}, content: [
                    { tag: 'id', attrs: {}, content: uintBytes(creds.signedPreKey.keyId, 3) },
                    { tag: 'value', attrs: {}, content: Buffer.from(creds.signedPreKey.keyPair.public) },
                    { tag: 'signature', attrs: {}, content: Buffer.from(creds.signedPreKey.signature) }
                ] },
                { tag: 'list', attrs: {} },
                { tag: 'hash', attrs: {}, content: Buffer.alloc(20, 9) }
            ] }]
        })
        const isDigestQuery = (n) => n.tag === 'iq' && n.attrs.xmlns === 'encrypt' && n.attrs.type === 'get'
        const check = sock.digestKeyBundle()
        const first = await waitForSent(ws, isDigestQuery, 'first digest query')
        ws.emit(`TAG:${first.attrs.id}`, digestReply(first.attrs.id))
        const second = await waitForSent(ws, (n) => isDigestQuery(n) && n.attrs.id !== first.attrs.id, 'second digest query')
        ws.emit(`TAG:${second.attrs.id}`, digestReply(second.attrs.id))

        const upload = await waitForSent(ws, (n) => n.tag === 'iq' && n.attrs.xmlns === 'encrypt' && n.attrs.type === 'set', 'repair upload')
        const list = upload.content.find(n => n.tag === 'list')
        assert.ok(list.content.length > 0, 'repair bundle carries pre-keys')
        assert.ok(upload.content.some(n => n.tag === 'skey'), 'repair bundle carries the signed key')
        ws.emit(`TAG:${upload.attrs.id}`, { tag: 'iq', attrs: { id: upload.attrs.id, type: 'result' }, content: [] })
        await check
        assert.ok(creds.lastPreKeyRepairTimestamp > 0, 'repair stamped for the cooldown')
        assert.ok(creds.firstUnuploadedPreKeyId >= creds.nextPreKeyId, 'uploaded marker committed')
    } finally {
        sock.end(new Error('done'))
    }
})
