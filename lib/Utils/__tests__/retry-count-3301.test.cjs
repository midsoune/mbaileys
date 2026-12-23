"use strict"
// Upstream #3301 fix(retry): keep counting retries after a restart,
// adapted to the fork (retryCounterKey quotas, audience check in
// sendMessagesAgain). The audience regression below pins that #3301's
// budget changes do not weaken the fork's original-audience check.
// Run: node --test --test-force-exit lib/Utils/__tests__/retry-count-3301.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const ME = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const CONTACT = '5511888888888@s.whatsapp.net'
const CONTACT_DEVICE = '5511888888888:3@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const ALLOWED = '5511777777777@s.whatsapp.net'
const OUTSIDER_DEVICE = '5511666666666:2@s.whatsapp.net'
const SENT_AT = String(Math.floor(Date.now() / 1000))

const { MessageRetryManager } = require('../message-retry-manager')

// Mock the layer below messages-recv; each socket gets fresh state via
// config.__test so tests cannot leak counts into each other.
const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: (config) => {
            const t = config.__test
            const keyStore = {}
            return {
                ev: {
                    on() {}, emit() {}, buffer() {}, flush() {}, isBuffering: () => false
                },
                authState: {
                    creds: {
                        me: { id: ME, lid: ME_LID },
                        account: {},
                        signedPreKey: {
                            keyId: 1,
                            keyPair: { public: Buffer.alloc(33, 1), private: Buffer.alloc(32, 2) },
                            signature: Buffer.alloc(64, 3)
                        },
                        signedIdentityKey: { public: Buffer.alloc(33, 4), private: Buffer.alloc(32, 5) },
                        registrationId: 123,
                        firstUnuploadedPreKeyId: 1,
                        nextPreKeyId: 1
                    },
                    keys: {
                        get: async (type, ids) => {
                            const out = {}
                            for (const id of ids) {
                                if (keyStore[type]?.[id] !== undefined) out[id] = keyStore[type][id]
                            }
                            return out
                        },
                        set: async (data) => {
                            for (const [type, entries] of Object.entries(data)) {
                                keyStore[type] = keyStore[type] || {}
                                for (const [id, value] of Object.entries(entries)) {
                                    if (value === null) delete keyStore[type][id]
                                    else keyStore[type][id] = value
                                }
                            }
                        },
                        transaction: async (work) => work()
                    }
                },
                ws: { on: (event, handler) => { t.handlers[event] = handler } },
                processingMutex: { mutex: (fn) => fn() },
                signalRepository: {
                    jidToSignalProtocolAddress: (jid) => jid,
                    validateSession: async () => ({ exists: true }),
                    lidMapping: {
                        getPNForLID: async () => null,
                        getLIDForPN: async () => null
                    }
                },
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError: (err) => { t.errors.push(err) },
                assertSessions: async (jids) => { t.asserted.push(...jids) },
                sendNode: async (node) => { t.sent.push(node) },
                relayMessage: async (jid, msg, opts) => { t.relayed.push({ jid, msg, opts }) },
                forgetGroupSenderKey: async (jid, deviceJid) => { t.forgotten.push({ jid, deviceJid }) },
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

const setup = (maxMsgRetryCount, { manager = true } = {}) => {
    const t = {
        handlers: {}, sent: [], relayed: [], asserted: [], errors: [], forgotten: [],
        messages: new Map(),
        manager: manager ? new MessageRetryManager(silent, maxMsgRetryCount) : null,
        cache: new Map()
    }
    const sock = makeMessagesRecvSocket({
        logger: silent,
        maxMsgRetryCount,
        retryRequestDelayMs: 0,
        enableAutoSessionRecreation: false,
        shouldIgnoreJid: () => false,
        getMessage: async (key) => t.messages.get(key.id),
        msgRetryCounterCache: {
            get: async (key) => t.cache.get(key),
            set: async (key, value) => { t.cache.set(key, value) }
        },
        __test: t
    })
    const pump = async () => {
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
        assert.deepEqual(t.errors, [])
    }
    return {
        sock, t, pump,
        receiveReceipt: async (node) => { t.handlers['CB:receipt'](node); await pump() },
        acks: () => t.sent.filter((n) => n.tag === 'ack'),
        retryReceipts: () => t.sent.filter((n) => n.tag === 'receipt' && n.attrs.type === 'retry')
    }
}

const retryReceipt = (id, count, { from = CONTACT_DEVICE, participant, moreIds = [] } = {}) => ({
    tag: 'receipt',
    attrs: { from, id, type: 'retry', t: SENT_AT, ...(participant ? { participant } : {}) },
    content: [
        { tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } },
        ...(moreIds.length
            ? [{ tag: 'list', attrs: {}, content: moreIds.map((mid) => ({ tag: 'item', attrs: { id: mid } })) }]
            : [])
    ]
})

const undecryptable = (id, encCounts = []) => ({
    tag: 'message',
    attrs: { from: CONTACT_DEVICE, id, type: 'text', t: SENT_AT },
    content: (encCounts.length ? encCounts : [undefined]).map((count) => ({
        tag: 'enc',
        attrs: { type: 'msg', v: '2', ...(count !== undefined ? { count: String(count) } : {}) },
        content: Buffer.from([1])
    }))
})

// ---------- incoming: continue from <enc count> ----------

for (const manager of [true, false]) {
    test(`#3301 continues from incoming <enc count> on empty cache (manager=${manager})`, async () => {
        const client = setup(3, { manager })
        assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_WIRE', [2])), true)
        assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_EXHAUSTED', [3])), false)
        const receipts = client.retryReceipts()
        assert.equal(receipts.length, 1)
        const retryNode = receipts[0].content.find((n) => n.tag === 'retry')
        assert.equal(retryNode.attrs.count, '3')
        assert.ok(receipts[0].content.some((n) => n.tag === 'keys'), 'count > 1 includes keys')
        // a later redelivery carrying a lower count does not restart the round
        assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_WIRE', [1])), false)
        assert.equal(client.retryReceipts().length, 1)
    })
}

test('#3301 no/invalid <enc count> still starts at 1; highest valid count wins', async () => {
    const client = setup(5)
    assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_PLAIN')), true)
    assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_BAD', ['x', -1, '2.5'])), true)
    assert.equal(await client.sock.sendRetryRequest(undecryptable('MSG_MULTI', [1, 3, 2])), true)
    const counts = client.retryReceipts().map((r) => r.content.find((n) => n.tag === 'retry').attrs.count)
    assert.deepEqual(counts, ['1', '1', '4'])
})

// ---------- outgoing: wire count cap on retry receipts ----------

test('#3301 refuses a retry receipt with too high a count even on a fresh cache', async () => {
    const client = setup(3)
    client.t.messages.set('MSG_HIGH', { conversation: 'hello' })
    await client.receiveReceipt(retryReceipt('MSG_HIGH', 6))
    assert.deepEqual(client.t.relayed, [])
    assert.deepEqual(client.t.asserted, [], 'no session work for a refused retry')
    assert.equal(client.acks().filter((n) => n.attrs.id === 'MSG_HIGH').length, 1)
})

test('#3301 resends with a low limit when the first request seen is not the first', async () => {
    const client = setup(1)
    client.t.messages.set('MSG_LATE', { conversation: 'hello' })
    await client.receiveReceipt(retryReceipt('MSG_LATE', 3))
    assert.deepEqual(client.t.relayed.map((r) => r.opts.messageId), ['MSG_LATE'])
    // our own budget (1) is now spent, whatever the wire count says
    await client.receiveReceipt(retryReceipt('MSG_LATE', 4))
    assert.equal(client.t.relayed.length, 1)
})

test('#3301 a higher maxMsgRetryCount raises the wire cap', async () => {
    const client = setup(10)
    client.t.messages.set('MSG_OK6', { conversation: 'hello' })
    client.t.messages.set('MSG_HIGH11', { conversation: 'hello' })
    await client.receiveReceipt(retryReceipt('MSG_OK6', 6))
    await client.receiveReceipt(retryReceipt('MSG_HIGH11', 11))
    assert.deepEqual(client.t.relayed.map((r) => r.opts.messageId), ['MSG_OK6'])
})

test('#3301 exhausted id in a batch does not block its siblings', async () => {
    const client = setup(3)
    client.t.messages.set('MSG_HIGH', { conversation: 'hello' })
    client.t.messages.set('MSG_OK', { conversation: 'hello' })
    await client.receiveReceipt(retryReceipt('MSG_HIGH', 6, { moreIds: ['MSG_OK'] }))
    assert.deepEqual(client.t.relayed.map((r) => r.opts.messageId), ['MSG_OK'])
})

test('#3301 ignores a retry receipt missing its <retry> child without charging the budget', async () => {
    const client = setup(1)
    client.t.messages.set('MSG_NO_RETRY', { conversation: 'hello' })
    await client.receiveReceipt({
        tag: 'receipt',
        attrs: { from: CONTACT_DEVICE, id: 'MSG_NO_RETRY', type: 'retry', t: SENT_AT },
        content: []
    })
    assert.deepEqual(client.t.relayed, [])
    assert.equal(client.acks().length, 1)
    // a subsequent valid retry receipt still has its budget available
    await client.receiveReceipt(retryReceipt('MSG_NO_RETRY', 1))
    assert.deepEqual(client.t.relayed.map((r) => r.opts.messageId), ['MSG_NO_RETRY'])
})

// ---------- fork audience check must survive #3301 ----------

test('audience: restricted group message is not resent outside its audience, allowed member gets device-only resend', async () => {
    const client = setup(5)
    client.t.messages.set('MSG_SPR', { conversation: 'subset only' })
    client.t.manager.restrictRetry(GROUP, 'MSG_SPR', [ALLOWED])
    // outsider knows the id and asks within budget: budget accepts, audience refuses
    await client.receiveReceipt(retryReceipt('MSG_SPR', 1, { from: GROUP, participant: OUTSIDER_DEVICE }))
    assert.deepEqual(client.t.relayed, [], 'no resend to outsider')
    assert.deepEqual(client.t.asserted, [], 'no session work for a denied retry')
    // an audience member asking gets the resend addressed to their device alone
    await client.receiveReceipt(retryReceipt('MSG_SPR', 1, { from: GROUP, participant: '5511777777777:2@s.whatsapp.net' }))
    assert.equal(client.t.relayed.length, 1)
    assert.equal(client.t.relayed[0].jid, GROUP)
    assert.equal(client.t.relayed[0].opts.participant.jid, '5511777777777:2@s.whatsapp.net')
    assert.equal(client.t.relayed[0].opts.participant.count, 1)
})

test('audience: wire-cap refusal and audience denial compose (allowed member, count too high)', async () => {
    const client = setup(5)
    client.t.messages.set('MSG_SPR', { conversation: 'subset only' })
    client.t.manager.restrictRetry(GROUP, 'MSG_SPR', [ALLOWED])
    await client.receiveReceipt(retryReceipt('MSG_SPR', 6, { from: GROUP, participant: '5511777777777:2@s.whatsapp.net' }))
    assert.deepEqual(client.t.relayed, [])
    assert.deepEqual(client.t.asserted, [])
})
