"use strict"
// Upstream #3305 fix(retry): broken-session replacement after LID/offline
// retry, adapted to the fork: the whole structure is new here (base-key
// check, <keys> bundle consumption, getSessionInfo), everything runs
// after the fork's retry audience gate, and session deletion covers
// both the PN and LID forms.
// Run: node --test --test-force-exit lib/Utils/__tests__/retry-session-3305.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const ME = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'
const PEER_PN_DEVICE = '5511888888888:3@s.whatsapp.net'
const PEER_LID_DEVICE = '222222222222222:3@lid'
const GROUP = '120363000000000001@g.us'
const ALLOWED = '5511777777777@s.whatsapp.net'
const OUTSIDER_DEVICE = '5511666666666:2@s.whatsapp.net'
const SENT_AT = String(Math.floor(Date.now() / 1000))
const BASE_KEY = Buffer.alloc(32, 0xab)

const { MessageRetryManager } = require('../message-retry-manager')
const { Curve, signedKeyPair, encodeBigEndian, extractE2ESessionFromRetryReceipt } = require('../index')

const bundleContent = (registrationId, mutate) => {
    const identity = Curve.generateKeyPair()
    const signedPreKey = signedKeyPair(identity, 1)
    const preKey = Curve.generateKeyPair()
    const content = [
        { tag: 'registration', attrs: {}, content: encodeBigEndian(registrationId) },
        {
            tag: 'keys',
            attrs: {},
            content: [
                { tag: 'type', attrs: {}, content: Buffer.from([5]) },
                { tag: 'identity', attrs: {}, content: identity.public },
                {
                    tag: 'key',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: encodeBigEndian(7, 3) },
                        { tag: 'value', attrs: {}, content: preKey.public }
                    ]
                },
                {
                    tag: 'skey',
                    attrs: {},
                    content: [
                        { tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
                        { tag: 'value', attrs: {}, content: signedPreKey.keyPair.public },
                        { tag: 'signature', attrs: {}, content: signedPreKey.signature }
                    ]
                }
            ]
        }
    ]
    if (mutate) mutate(content)
    return content
}

const receiptNode = (content) => ({ tag: 'receipt', attrs: {}, content })

test('extractor accepts a valid bundle and rejects malformed ones whole', () => {
    const bundle = extractE2ESessionFromRetryReceipt(receiptNode(bundleContent(4321)))
    assert.equal(bundle.registrationId, 4321)
    assert.equal(bundle.identityKey.length, 33)
    assert.equal(bundle.signedPreKey.publicKey.length, 33)
    assert.equal(bundle.preKey.keyId, 7)

    assert.equal(extractE2ESessionFromRetryReceipt(receiptNode([])), null)
    const malformed = [
        // forged signed pre-key signature
        (c) => { c[1].content[3].content[2].content = Buffer.alloc(64, 9) },
        // short identity
        (c) => { c[1].content[1].content = Buffer.alloc(31, 1) },
        // wrong bundle type
        (c) => { c[1].content[0].content = Buffer.from([4]) },
        // truncated signature
        (c) => { c[1].content[3].content[2].content = Buffer.alloc(63, 1) },
        // duplicate <keys>
        (c) => { c.push(c[1]) },
        // missing registration
        (c) => { c.splice(0, 1) },
        // oversized registration
        (c) => { c[0].content = Buffer.alloc(5, 1) }
    ]
    for (const mutate of malformed) {
        assert.equal(extractE2ESessionFromRetryReceipt(receiptNode(bundleContent(4321, mutate))), null)
    }
})

// Mock the layer below messages-recv; each socket gets fresh state via
// config.__test so tests cannot leak sessions into each other.
const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: (config) => {
            const t = config.__test
            const keyStore = {}
            const deviceOf = (jid) => {
                const m = /:(\d+)@/.exec(jid || '')
                return m ? m[1] : '0'
            }
            return {
                ev: { on() {}, emit() {}, buffer() {}, flush() {}, isBuffering: () => false },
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
                    jidToSignalProtocolAddress: (jid) => {
                        const [userPart, server] = jid.split('@')
                        const [user, device = '0'] = userPart.split(':')
                        return server === 'lid' || server === 'hosted.lid'
                            ? `${user}_1.${device}`
                            : `${user}.${device}`
                    },
                    validateSession: async () => ({ exists: t.session !== null }),
                    getSessionInfo: async () => {
                        if (t.learnsLidOnLookup) t.mapping = true
                        return t.session
                    },
                    injectE2ESession: async ({ jid, session }) => {
                        t.injected.push({ jid, session })
                        t.session = { baseKey: Buffer.alloc(32, 0xcd), registrationId: session.registrationId }
                    },
                    deleteSession: async (jids) => {
                        t.deleted.push([...jids])
                        t.session = null
                    },
                    lidMapping: {
                        getLIDForPN: async (jid) =>
                            t.mapping && jid.includes('@s.whatsapp.net')
                                ? `222222222222222:${deviceOf(jid)}@lid`
                                : null,
                        getPNForLID: async (jid) =>
                            t.mapping && jid.includes('@lid')
                                ? `5511888888888:${deviceOf(jid)}@s.whatsapp.net`
                                : null
                    }
                },
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError: (err) => { t.errors.push(err) },
                assertSessions: async (jids, force) => { t.asserted.push({ jids, force }) },
                sendNode: async (node) => { t.sent.push(node) },
                relayMessage: async (jid, msg, opts) => { t.relayed.push({ jid, msg, opts }) },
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

const setup = ({
    session = { baseKey: BASE_KEY, registrationId: 1000 },
    manager = true,
    mapping = true,
    learnsLidOnLookup = false,
    enableAutoSessionRecreation = false
} = {}) => {
    const t = {
        handlers: {}, sent: [], relayed: [], errors: [], asserted: [],
        injected: [], deleted: [], messages: new Map(),
        manager: manager ? new MessageRetryManager(silent, 5) : null,
        cache: new Map(), session, mapping, learnsLidOnLookup
    }
    makeMessagesRecvSocket({
        logger: silent,
        maxMsgRetryCount: 5,
        retryRequestDelayMs: 0,
        enableAutoSessionRecreation,
        shouldIgnoreJid: () => false,
        getMessage: async (key) => t.messages.get(key.id),
        msgRetryCounterCache: {
            get: async (key) => t.cache.get(key),
            set: async (key, value) => { t.cache.set(key, value) }
        },
        __test: t
    })
    const receive = async (node) => {
        t.handlers['CB:receipt'](node)
        for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r))
        assert.deepEqual(t.errors, [])
    }
    const retryReceipt = (id, count, { from = PEER_PN_DEVICE, participant, offline, bundleRegId, mutate } = {}) => ({
        tag: 'receipt',
        attrs: {
            from, id, type: 'retry', t: SENT_AT,
            ...(participant ? { participant } : {}),
            ...(offline !== undefined ? { offline } : {})
        },
        content: [
            { tag: 'retry', attrs: { count: String(count), id, t: SENT_AT, v: '1' } },
            ...(bundleRegId !== undefined ? bundleContent(bundleRegId, mutate) : [])
        ]
    })
    return { t, receive, retryReceipt }
}

test('valid live bundle replaces the session under the canonical LID form', async () => {
    const { t, receive, retryReceipt } = setup()
    t.messages.set('M1', { conversation: 'hello' })
    await receive(retryReceipt('M1', 2, { bundleRegId: 4321 }))
    assert.equal(t.injected.length, 1)
    assert.equal(t.injected[0].jid, PEER_LID_DEVICE)
    assert.equal(t.injected[0].session.registrationId, 4321)
    // stale PN row dropped so it cannot shadow the injected LID session
    assert.deepEqual(t.deleted, [[PEER_PN_DEVICE]])
    assert.equal(t.relayed.length, 1)
})

test('malformed bundle never injects or deletes, message still resent', async () => {
    const { t, receive, retryReceipt } = setup()
    t.messages.set('M2', { conversation: 'hello' })
    await receive(retryReceipt('M2', 2, {
        bundleRegId: 4321,
        mutate: (c) => { c[1].content[3].content[2].content = Buffer.alloc(64, 9) }
    }))
    assert.equal(t.injected.length, 0)
    assert.deepEqual(t.deleted, [])
    assert.equal(t.relayed.length, 1)
})

test('out-of-audience retry never touches the session', async () => {
    const { t, receive, retryReceipt } = setup()
    t.messages.set('M3', { conversation: 'secret' })
    t.manager.restrictRetry(GROUP, 'M3', [ALLOWED])
    await receive(retryReceipt('M3', 3, {
        from: GROUP, participant: OUTSIDER_DEVICE, offline: '0', bundleRegId: 4321
    }))
    assert.equal(t.injected.length, 0)
    assert.deepEqual(t.deleted, [])
    assert.equal(t.relayed.length, 0)
})

test('offline bundle without a local session is skipped, fresh fetch follows', async () => {
    const { t, receive, retryReceipt } = setup({ session: null })
    t.messages.set('M4', { conversation: 'hello' })
    await receive(retryReceipt('M4', 2, { offline: '0', bundleRegId: 4321 }))
    assert.equal(t.injected.length, 0)
    assert.deepEqual(t.deleted, [])
    assert.equal(t.asserted.length, 1)
    assert.equal(t.relayed.length, 1)
})

test('offline bundle with mismatched registrationId deletes both PN and LID forms', async () => {
    const { t, receive, retryReceipt } = setup()
    t.messages.set('M5', { conversation: 'hello' })
    await receive(retryReceipt('M5', 2, { offline: '0', bundleRegId: 4321 }))
    assert.equal(t.injected.length, 0)
    assert.deepEqual(t.deleted, [[PEER_PN_DEVICE, PEER_LID_DEVICE]])
    assert.equal(t.asserted.length, 1)
    assert.equal(t.relayed.length, 1)
})

test('offline bundle with matching registrationId is injected', async () => {
    const { t, receive, retryReceipt } = setup({
        session: { baseKey: BASE_KEY, registrationId: 4321 }
    })
    t.messages.set('M6', { conversation: 'hello' })
    await receive(retryReceipt('M6', 2, { offline: '0', bundleRegId: 4321 }))
    assert.equal(t.injected.length, 1)
    assert.equal(t.relayed.length, 1)
})

test('base-key collision across PN then LID retries deletes both forms', async () => {
    const { t, receive, retryReceipt } = setup({ mapping: false, learnsLidOnLookup: true })
    t.messages.set('M7', { conversation: 'hello' })
    await receive(retryReceipt('M7', 2, { from: PEER_PN_DEVICE }))
    assert.deepEqual(t.deleted, [])
    await receive(retryReceipt('M7', 3, { from: PEER_LID_DEVICE }))
    assert.equal(t.deleted.length, 1)
    assert.deepEqual([...t.deleted[0]].sort(), [PEER_LID_DEVICE, PEER_PN_DEVICE].sort())
})

test('base-key collision still detected when the retry manager is disabled', async () => {
    const { t, receive, retryReceipt } = setup({ manager: false })
    t.messages.set('M8', { conversation: 'hello' })
    await receive(retryReceipt('M8', 2))
    assert.deepEqual(t.deleted, [])
    await receive(retryReceipt('M8', 3))
    assert.deepEqual(t.deleted, [[PEER_PN_DEVICE, PEER_LID_DEVICE]])
})

test('changed base key on a later retry is not a collision', async () => {
    const { t, receive, retryReceipt } = setup()
    t.messages.set('M9', { conversation: 'hello' })
    await receive(retryReceipt('M9', 2))
    t.session = { baseKey: Buffer.alloc(32, 0xcd), registrationId: 1000 }
    await receive(retryReceipt('M9', 3))
    assert.deepEqual(t.deleted, [])
})

test('getSessionInfo reads the LID row through the PN form (real repository)', async () => {
    const { makeLibSignalRepository } = require('../../Signal/libsignal')
    const store = {
        'lid-mapping': {
            '5511888888888': '222222222222222',
            '222222222222222_reverse': '5511888888888'
        },
        session: {}
    }
    const keys = {
        get: async (type, ids) => Object.fromEntries(
            ids.filter((id) => store[type]?.[id] !== undefined).map((id) => [id, store[type][id]])
        ),
        set: async (data) => {
            for (const [type, entries] of Object.entries(data)) {
                store[type] = store[type] || {}
                for (const [id, value] of Object.entries(entries)) {
                    if (value === null) delete store[type][id]
                    else store[type][id] = value
                }
            }
        },
        transaction: async (work) => work()
    }
    const identity = Curve.generateKeyPair()
    const creds = {
        registrationId: 123,
        signedIdentityKey: identity,
        signedPreKey: signedKeyPair(identity, 1)
    }
    const repo = makeLibSignalRepository({ creds, keys }, async () => [], silent)
    assert.equal(await repo.getSessionInfo(PEER_PN_DEVICE), null)

    const bundle = extractE2ESessionFromRetryReceipt(receiptNode(bundleContent(4321)))
    await repo.injectE2ESession({ jid: PEER_LID_DEVICE, session: bundle })
    const viaPn = await repo.getSessionInfo(PEER_PN_DEVICE)
    const viaLid = await repo.getSessionInfo(PEER_LID_DEVICE)
    assert.equal(viaPn.registrationId, 4321)
    assert.equal(viaPn.baseKey.length, 32)
    assert.deepEqual(viaPn.baseKey, viaLid.baseKey)
})
