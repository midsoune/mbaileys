"use strict"
// Upstream #3278/#3279 ports. Run: node --test --test-force-exit lib/Utils/__tests__/group-status-3278-3279.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')

require('../index')
const { EventEmitter } = require('events')
const { STATUS_EXPIRY_SECONDS, DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { generateWAMessageContent } = require('../messages')
const { MessageRetryManager } = require('../message-retry-manager')
// Fake transport: never open, so sendNode traces the stanza then rejects
// Connection Closed (and no real wss connection is attempted).
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
    }
    connect() {}
    async close() { this.isClosed = true }
    send(data, cb) { cb?.(new Error('Connection Closed')); return false }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}
const { makeMessagesSocket } = require('../../Socket/messages-send')
// sendNode refuses to send (or trace) before the Noise handshake finishes
// (#3389: pre-handshake frames would go out unencrypted), so simulate the
// finished handshake these receipts normally run after. Assertions unchanged.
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

const GROUP = '123456789@g.us'
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

test('#3279 STATUS_EXPIRY_SECONDS is defined as 24h', () => {
    assert.equal(STATUS_EXPIRY_SECONDS, 24 * 60 * 60)
})

test('#3278 delete key fills remoteJid and normalizes participant', async () => {
    const m = await generateWAMessageContent(
        { delete: { id: 'M1', fromMe: false, participant: '999:4@lid' } },
        { jid: GROUP }
    )
    assert.equal(m.protocolMessage.key.remoteJid, GROUP)
    assert.equal(m.protocolMessage.key.participant, '999@lid')
})

test('#3278 group reaction key fills remoteJid and normalizes participant', async () => {
    const m = await generateWAMessageContent(
        { react: { text: '', key: { id: 'M2', fromMe: false, participant: '999:4@lid' } } },
        { jid: GROUP }
    )
    assert.equal(m.reactionMessage.key.remoteJid, GROUP)
    assert.equal(m.reactionMessage.key.participant, '999@lid')
    assert.equal(m.reactionMessage.text, '')
})

test('#3279 group status ids are remembered', () => {
    const mgr = new MessageRetryManager(silent, 5, {})
    mgr.rememberGroupStatusMessage(GROUP, 'GS1')
    assert.equal(mgr.isGroupStatusMessage(GROUP, 'GS1'), true)
    assert.equal(mgr.isGroupStatusMessage(GROUP, 'OTHER'), false)
})

function makeSock(traces) {
    const logger = { level: 'trace', trace(o) { traces.push(o.xml || '') }, debug() {}, info() {}, warn() {}, error() {}, child() { return logger } }
    const keys = { async get() { return {} }, async set() {}, async transaction(work) { await work() } }
    const realMakeNoiseHandler = noiseHandler.makeNoiseHandler
    noiseHandler.makeNoiseHandler = finishedNoise
    try {
        return makeMessagesSocket({
            ...DEFAULT_CONNECTION_CONFIG,
            logger,
            auth: { creds: { me: { id: '212669005128:1@s.whatsapp.net', lid: '123:1@lid' }, registered: true }, keys },
            enableRecentMessageCache: true,
            patchMessageBeforeSending: async m => m
        })
    } finally {
        noiseHandler.makeNoiseHandler = realMakeNoiseHandler
    }
}

test('#3279 read receipt for known group status carries class=status', async () => {
    const traces = []
    const sock = makeSock(traces)
    sock.messageRetryManager.rememberGroupStatusMessage(GROUP, 'GS1')
    await assert.rejects(
        sock.sendReceipts([{ remoteJid: GROUP, id: 'GS1', participant: '999:2@lid' }], 'read'),
        /Connection Closed/
    )
    assert.match(traces.join('\n'), /class='status'/)
})

test('#3279 status read receipt carries class=status and peer_participant_pn', async () => {
    const traces = []
    const sock = makeSock(traces)
    await assert.rejects(
        sock.sendReceipts([{ remoteJid: 'status@broadcast', id: 'S1', participant: '888:1@lid', participantAlt: '212600000000:3@s.whatsapp.net' }], 'read'),
        /Connection Closed/
    )
    const xml = traces.join('\n')
    assert.match(xml, /class='status'/)
    assert.match(xml, /peer_participant_pn='212600000000@s\.whatsapp\.net'/)
})

test('#3279 PSA status read becomes read-self', async () => {
    const traces = []
    const sock = makeSock(traces)
    await assert.rejects(
        sock.sendReceipts([{ remoteJid: 'status@broadcast', id: 'S2', participant: '0@s.whatsapp.net' }], 'read'),
        /Connection Closed/
    )
    assert.match(traces.join('\n'), /type='read-self'/)
})
