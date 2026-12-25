"use strict"
// Original #3388: an offline call with a stanza handler is emitted on
// arrival instead of waiting in the offline queue, unless an earlier call
// is still queued (handler set late) — then it waits behind it, so the
// events of a call keep their order.
// Original #3387: a call stanza the server sends again gives no second
// `call` event (bounded LRU of emitted stanzas), but the handler still
// gets it, it is still acked, and a repeated offer renews the cached
// call details. Adapted to the fork: nodeOrderChain instead of the
// offline queue, LRUCache instead of makeBoundedLRU, and relaylatency
// now reports latencyMs like the original (the dedupe key needs it).
// Run: node --test --test-force-exit lib/Socket/__tests__/call-order-repeat-3387-3388.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const fs = require('node:fs')
const path = require('node:path')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const waitFor = async (cond, what) => {
    for (let i = 0; i < 200; i++) {
        if (cond()) return
        await sleep(5)
    }
    throw new Error(`timed out waiting for ${what}`)
}

// Mock the layer below messages-recv; each socket gets fresh state via
// config.__test so tests cannot leak into each other.
const sendPath = path.join(__dirname, '../messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: (config) => {
            const t = config.__test
            return {
                ev: t.ev,
                authState: { creds: t.creds, keys: { transaction: async (fn) => fn() } },
                ws: t.ws,
                processingMutex: { mutex: (fn) => fn() },
                signalRepository: {
                    jidToSignalProtocolAddress: (jid) => jid,
                    validateSession: async () => ({ exists: true }),
                    lidMapping: {
                        // a receipt from the blocker LID holds the ordered
                        // chain until the test releases it
                        getPNForLID: async (lid) => {
                            if (lid === t.blockLid && t.blockGate) {
                                t.blockEntered = true
                                await t.blockGate
                            }
                            return null
                        },
                        getLIDForPN: async () => null
                    }
                },
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError: (err) => { t.errors.push(err) },
                assertSessions: async () => {},
                sendNode: async (node) => { t.sent.push(node) },
                relayMessage: async () => {},
                forgetGroupSenderKey: async () => {},
                learnUsernames: () => [],
                getKnownUsername: () => undefined,
                sendReceipt: async () => {},
                uploadPreKeys: async () => {},
                groupMetadata: async () => ({ participants: [] }),
                messageRetryManager: undefined,
                sendPeerDataOperationMessage: async () => 'PDO',
                messageSecurityStore: undefined,
                scheduledMessageCache: undefined,
                messageSecretStore: undefined,
                fetchAccountReachoutTimelock: async () => {}
            }
        }
    }
}
delete require.cache[path.join(__dirname, '../messages-recv.js')]
const { makeMessagesRecvSocket } = require('../messages-recv')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { initAuthCreds } = require('../../Utils/auth-utils')

const CALLER = '9990003@lid'
const callNode = (stanzaId, tag = 'offer', attrs = {}, childAttrs = {}, content) => ({
    tag: 'call',
    attrs: { id: stanzaId, from: CALLER, t: '1700000000', ...attrs },
    content: [{
        tag,
        attrs: { 'call-id': 'CALL', 'call-creator': CALLER, caller_pn: '9990004@s.whatsapp.net', ...childAttrs },
        ...(content ? { content } : {})
    }]
})

const setup = () => {
    const creds = initAuthCreds()
    creds.me = { id: '15550000001:1@s.whatsapp.net', lid: '9990001:1@lid', name: 'Test' }
    const ev = new EventEmitter()
    ev.buffer = () => {}
    ev.flush = () => {}
    ev.isBuffering = () => false
    const ws = new EventEmitter()
    ws.isOpen = true
    const t = {
        creds, ev, ws,
        sent: [], errors: [], calls: [],
        blockLid: '1110001@lid', blockGate: undefined, blockEntered: false, releaseBlock: undefined
    }
    const sock = makeMessagesRecvSocket({
        ...DEFAULT_CONNECTION_CONFIG,
        logger: silent,
        auth: { creds, keys: {} },
        shouldIgnoreJid: () => false,
        getMessage: async () => undefined,
        __test: t
    })
    ev.on('call', (calls) => t.calls.push(...calls))
    t.sock = sock
    t.acks = () => t.sent.filter((n) => n.tag === 'ack' && n.attrs.class === 'call').map((n) => n.attrs.id)
    t.statuses = () => t.calls.map((c) => c.status)
    /** holds the ordered chain with a slow offline receipt until released */
    t.blockChain = async () => {
        t.blockEntered = false
        t.blockGate = new Promise((resolve) => { t.releaseBlock = resolve })
        ws.emit('CB:receipt', {
            tag: 'receipt',
            attrs: { id: 'BLOCK', from: t.blockLid, type: 'read', t: '1700000000', offline: '1' }
        })
        await waitFor(() => t.blockEntered, 'blocker receipt to hold the chain')
    }
    t.unblockChain = () => {
        const release = t.releaseBlock
        t.blockGate = undefined
        t.releaseBlock = undefined
        release?.()
    }
    return t
}

test('#3387 a repeated call stanza gives one event, but handler and ack every time', async () => {
    const t = setup()
    const seen = []
    t.sock.setCallStanzaHandler((node) => { seen.push(node.attrs.id); return { ack: 'baileys' } })
    t.ws.emit('CB:call', callNode('STANZA-1'))
    t.ws.emit('CB:call', callNode('STANZA-1'))
    t.ws.emit('CB:call', callNode('STANZA-2', 'relaylatency', {}, { latency: '10' }))
    t.ws.emit('CB:call', callNode('STANZA-3', 'relaylatency', {}, { latency: '10' }))
    t.ws.emit('CB:call', callNode('STANZA-4', 'terminate'))
    await waitFor(() => t.calls.length >= 4, 'call events')
    await sleep(30)
    assert.deepEqual(t.statuses(), ['offer', 'relaylatency', 'relaylatency', 'terminate'])
    assert.deepEqual(seen, ['STANZA-1', 'STANZA-1', 'STANZA-2', 'STANZA-3', 'STANZA-4'])
    assert.deepEqual(t.acks(), ['STANZA-1', 'STANZA-1', 'STANZA-2', 'STANZA-3', 'STANZA-4'])
    assert.deepEqual(t.errors, [])
})

test('#3387 a latency update with another value still gives an event', async () => {
    const t = setup()
    t.ws.emit('CB:call', callNode('STANZA-1', 'relaylatency', {}, { latency: '10' }))
    t.ws.emit('CB:call', callNode('STANZA-1', 'relaylatency', {}, { latency: '20' }))
    t.ws.emit('CB:call', callNode('STANZA-1', 'relaylatency', {}, { latency: '20' }))
    await waitFor(() => t.calls.length >= 2, 'latency events')
    await sleep(30)
    assert.deepEqual(t.statuses(), ['relaylatency', 'relaylatency'])
    assert.deepEqual(t.calls.map((c) => c.latencyMs), [10, 20])
})

test('#3387 a repeated offer renews the cached details for later events', async () => {
    const t = setup()
    const offer = () => callNode('STANZA-1', 'offer', {}, { 'group-jid': '1203630001@g.us' }, [{ tag: 'video', attrs: {} }])
    t.ws.emit('CB:call', offer())
    await waitFor(() => t.calls.length >= 1, 'offer event')
    // terminate drops the cached offer details
    t.ws.emit('CB:call', callNode('STANZA-2', 'terminate'))
    await waitFor(() => t.calls.length >= 2, 'terminate event')
    // the server sends the offer again: no second event, cache renewed
    t.ws.emit('CB:call', offer())
    await sleep(30)
    assert.deepEqual(t.statuses(), ['offer', 'terminate'])
    t.ws.emit('CB:call', callNode('STANZA-3', 'terminate', {}, { reason: 'timeout' }))
    await waitFor(() => t.calls.length >= 3, 'timeout event')
    assert.deepEqual(t.statuses(), ['offer', 'terminate', 'timeout'])
    assert.equal(t.calls[2].isVideo, true)
    assert.equal(t.calls[2].isGroup, true)
    assert.equal(t.calls[2].groupJid, '1203630001@g.us')
})

test('#3387 the emitted-stanza cache is bounded at 1024', () => {
    const src = fs.readFileSync(path.join(__dirname, '../messages-recv.js'), 'utf8')
    assert.ok(src.includes('emittedCallStanzas = new lru_cache_1.LRUCache({ maxSize: 1024, sizeCalculation: () => 1 })'))
})

test('#3388 an offline call behind a slow offline node is emitted on arrival with a handler', async (tctx) => {
    const t = setup()
    tctx.after(() => t.unblockChain())
    await t.blockChain()
    t.sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
    t.ws.emit('CB:call', callNode('STANZA-1', 'offer', { offline: '1' }))
    await waitFor(() => t.calls.length >= 1, 'offline call event on arrival')
    assert.deepEqual(t.statuses(), ['offer'])
    t.unblockChain()
    await sleep(30)
    // not handled a second time when the chain drains
    assert.deepEqual(t.statuses(), ['offer'])
    assert.deepEqual(t.errors, [])
})

test('#3388 an offline call behind a slow offline node waits for its turn without a handler', async (tctx) => {
    const t = setup()
    tctx.after(() => t.unblockChain())
    await t.blockChain()
    t.ws.emit('CB:call', callNode('STANZA-1', 'offer', { offline: '1' }))
    await sleep(50)
    assert.deepEqual(t.statuses(), [])
    t.unblockChain()
    await waitFor(() => t.calls.length >= 1, 'offline call event after the chain drains')
    assert.deepEqual(t.statuses(), ['offer'])
})

test('#3388 order is kept when the handler is set while the offer is still queued', async (tctx) => {
    const t = setup()
    tctx.after(() => t.unblockChain())
    await t.blockChain()
    const offline = { offline: '1' }
    t.ws.emit('CB:call', callNode('STANZA-1', 'offer', offline, {}, [{ tag: 'video', attrs: {} }]))
    t.sock.setCallStanzaHandler(() => ({ ack: 'handled' }))
    t.ws.emit('CB:call', callNode('STANZA-2', 'terminate', offline, { reason: 'timeout' }))
    await sleep(50)
    // the terminate must not overtake the queued offer
    assert.deepEqual(t.statuses(), [])
    t.unblockChain()
    await waitFor(() => t.calls.length >= 2, 'offer then timeout')
    assert.deepEqual(t.statuses(), ['offer', 'timeout'])
    assert.equal(t.calls[1].isVideo, true)
    // the offer had no handler at arrival, so Baileys acked it; the
    // terminate's handler owns its ack
    assert.deepEqual(t.acks(), ['STANZA-1'])

    // the queue has no call left, so the next one is emitted on arrival again
    await t.blockChain()
    t.ws.emit('CB:call', callNode('STANZA-3', 'offer', offline, { 'call-id': 'NEXT' }))
    await waitFor(() => t.calls.length >= 3, 'next offline call on arrival')
    t.unblockChain()
    await sleep(30)
    assert.equal(t.calls.length, 3)
    assert.deepEqual(t.errors, [])
})
