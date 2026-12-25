"use strict"
// Original #3389: a node sent while the handshake has not finished must
// reject with 428 instead of going out unencrypted and reporting success.
// Run: node --test lib/Utils/__tests__/send-before-handshake-3389.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

const { proto } = require('../../../WAProto')
const noisePath = path.join(__dirname, '../noise-handler.js')
require.cache[noisePath] = {
    id: noisePath, filename: noisePath, loaded: true,
    exports: {
        verifyNoiseCertificateChain: () => {},
        makeNoiseHandler: () => {
            let isGreeted = false
            let isFinished = false
            return {
                get isFinished() { return isFinished },
                encodeFrame: (data) => data,
                encrypt: (data) => data,
                processHandshake: () => new Uint8Array(),
                finishInit: async () => { isFinished = true },
                destroy: () => {},
                decodeFrame: async (data, onFrame) => {
                    if (!isGreeted) {
                        isGreeted = true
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
    send(data, cb) {
        this.sent.push(data)
        cb?.()
        return true
    }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}
delete require.cache[path.join(__dirname, '../../Socket/socket.js')]
const { makeSocket } = require('../../Socket/socket')
const { initAuthCreds } = require('../auth-utils')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { DisconnectReason } = require('../../Types')

const node = { tag: 'iq', attrs: { id: '1', type: 'get', xmlns: 'w:p', to: 's.whatsapp.net' } }

test('#3389 sendNode rejects 428 before the handshake finishes, sends after', async () => {
    const creds = initAuthCreds()
    creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
    creds.registered = true
    const sock = makeSocket({
        ...DEFAULT_CONNECTION_CONFIG,
        logger: silent,
        browser: 'chrome',
        auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
        makeSignalRepository: () => ({
            lidMapping: {
                storeLIDPNMappings: async () => {},
                getLIDForPN: async () => null,
                getPNForLID: async () => null
            }
        })
    })
    const ws = fakeWs
    ws.isOpen = true
    try {
        // socket open at transport level, handshake not even started
        await assert.rejects(sock.sendNode(node), (err) => {
            assert.equal(err.output?.statusCode, DisconnectReason.connectionClosed)
            return true
        })
        assert.equal(ws.sent.length, 0, 'nothing written before handshake')

        ws.emit('open')
        ws.emit('message', Buffer.alloc(1)) // fake noise answers server hello
        // let validateConnection run to finishInit
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))

        await sock.sendNode(node)
        assert.ok(ws.sent.length > 0, 'node written after handshake')
    } finally {
        sock.end(new Error('done'))
    }
})
