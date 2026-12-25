"use strict"
// Original #3384: save the pre-key before the retry receipt is sent, and
// don't send a retry receipt on a later connection. Adapted to the fork:
// no registerConnectionEndHandler (connection.update close counts the
// ended connections) and getNextPreKeys returns uploadedUpdate.
// Run: node --test --test-force-exit lib/Utils/__tests__/retry-receipt-keys-3384.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')
const { Boom } = require('@hapi/boom')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const { addTransactionCapability, initAuthCreds } = require('../auth-utils')

// Mock the layer below messages-recv; each socket gets fresh state via
// config.__test so tests cannot leak into each other.
const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: (config) => {
            const t = config.__test
            return {
                ev: t.ev,
                authState: { creds: t.creds, keys: t.keys },
                ws: t.ws,
                processingMutex: { mutex: (fn) => fn() },
                signalRepository: {
                    jidToSignalProtocolAddress: (jid) => jid,
                    validateSession: async () => ({ exists: true }),
                    lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null }
                },
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError: (err) => { t.errors.push(err) },
                assertSessions: async () => {},
                sendNode: async (node) => {
                    if (t.onSend) return t.onSend(node)
                    if (!t.ws.isOpen) {
                        throw new Boom('Connection Closed', { statusCode: 428 })
                    }
                    t.sent.push(node)
                    t.steps.push('sent')
                },
                relayMessage: async () => {},
                forgetGroupSenderKey: async () => {},
                learnUsernames: () => [],
                getKnownUsername: () => undefined,
                sendReceipt: async () => {},
                uploadPreKeys: async () => {},
                groupMetadata: async () => ({ participants: [] }),
                messageRetryManager: t.manager,
                sendPeerDataOperationMessage: async () => 'PDO',
                messageSecurityStore: undefined,
                scheduledMessageCache: undefined,
                messageSecretStore: undefined,
                fetchAccountReachoutTimelock: async () => {}
            }
        }
    }
}
delete require.cache[path.join(__dirname, '../../Socket/messages-recv.js')]
const { makeMessagesRecvSocket } = require('../../Socket/messages-recv')

const undecryptable = {
    tag: 'message',
    attrs: { from: '222222222222222:3@lid', id: 'RETRY-RECEIPT-ID', type: 'text', t: '1700000000' },
    content: [{ tag: 'enc', attrs: { type: 'msg', v: '2' }, content: Buffer.from([1]) }]
}

/** `save` runs whenever the store is asked to save a pre-key */
const setup = (save) => {
    const creds = initAuthCreds()
    creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
    const ev = new EventEmitter()
    ev.buffer = () => {}
    ev.flush = () => {}
    ev.isBuffering = () => false
    ev.on('creds.update', (update) => Object.assign(creds, update))
    const t = {
        creds, ev,
        ws: { isOpen: true, on() {} },
        steps: [], sent: [], errors: [], onSend: undefined,
        publicKey: undefined,
        manager: {
            count: 0,
            restoreRetryCount() {},
            hasExceededMaxRetries: () => false,
            getRetryCount() { return this.count },
            incrementRetryCount() { return ++this.count },
            markRetryFailed() {},
            schedulePhoneRequest() {}
        }
    }
    const data = {}
    const store = {
        get: async (type, ids) => {
            const out = {}
            for (const id of ids) {
                if (data[type]?.[id] !== undefined) out[id] = data[type][id]
            }
            return out
        },
        set: async (entries) => {
            const [pair] = Object.values(entries['pre-key'] ?? {})
            if (pair) {
                t.publicKey = pair.public
                await save(t.ws, t.ev)
                t.steps.push('saved')
            }
            for (const [type, values] of Object.entries(entries)) {
                data[type] = data[type] || {}
                for (const [id, value] of Object.entries(values)) {
                    if (value === null) delete data[type][id]
                    else data[type][id] = value
                }
            }
        }
    }
    t.keys = addTransactionCapability(store, silent, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    const sock = makeMessagesRecvSocket({
        logger: silent,
        maxMsgRetryCount: 5,
        retryRequestDelayMs: 0,
        enableAutoSessionRecreation: false,
        shouldIgnoreJid: () => false,
        getMessage: async () => undefined,
        msgRetryCounterCache: { get: async () => 0, set: async () => {} },
        __test: t
    })
    const keysNode = () => t.sent[0]?.content.find((n) => n.tag === 'keys')
    const sentKeyValue = () => keysNode()?.content
        .find((n) => n.tag === 'key')?.content
        .find((n) => n.tag === 'value')?.content
    return { sock, t, keysNode, sentKeyValue }
}

test('#3384 pre-key is saved before the receipt is sent', async () => {
    const { sock, t, keysNode, sentKeyValue } = setup(async () => { await sleep(30) })
    assert.equal(await sock.sendRetryRequest(undecryptable, true), true)
    assert.deepEqual(t.steps, ['saved', 'sent'])
    assert.ok(keysNode(), 'receipt carries keys')
    assert.deepEqual(Buffer.from(sentKeyValue()), Buffer.from(t.publicKey))
})

test('#3384 pre-key is left out when it could not be saved', async () => {
    const { sock, t, keysNode } = setup(() => Promise.reject(new Error('disk full')))
    assert.equal(await sock.sendRetryRequest(undecryptable, true), true)
    assert.deepEqual(t.steps, ['sent'])
    assert.equal(keysNode(), undefined)
})

test('#3384 connection ending while the key is saved does not fail the request', async () => {
    const { sock, t } = setup((ws) => { ws.isOpen = false })
    assert.equal(await sock.sendRetryRequest(undecryptable, true), false)
    assert.deepEqual(t.steps, ['saved'])
    assert.deepEqual(t.sent, [])
    // without a connection to begin with, it fails as before
    await assert.rejects(sock.sendRetryRequest(undecryptable, true), /Connection Closed/)
})

test('#3384 receipt is not sent on the next connection when the socket reconnects while saving', async () => {
    const { sock, t } = setup(async (ws, ev) => {
        ws.isOpen = false
        ev.emit('connection.update', { connection: 'close' })
        await sleep(10)
        ws.isOpen = true // reconnected before the save finished
    })
    assert.equal(await sock.sendRetryRequest(undecryptable, true), false)
    assert.equal(t.ws.isOpen, true)
    assert.deepEqual(t.steps, ['saved'])
    assert.deepEqual(t.sent, [])
})

test('#3384 a receipt that could not be written still fails', async () => {
    const { sock, t } = setup(() => {})
    t.onSend = () => {
        t.ws.isOpen = false
        throw new Error('write failed')
    }
    await assert.rejects(sock.sendRetryRequest(undecryptable, true), /write failed/)
    assert.deepEqual(t.steps, ['saved'])
})
