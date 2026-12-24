"use strict"
// Original #3363/#3364/#3342/#3341/#3339/#3343 adapted to the fork.
// Run: node --test --test-force-exit lib/Utils/__tests__/original-3339-3364.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('../index') // load Utils fully before event-buffer (circular requires)
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

test('#3341 wabinary: non-string attrs do not count in list size', () => {
    const { encodeBinaryNode } = require('../../WABinary/encode')
    const a = encodeBinaryNode({ tag: 'iq', attrs: { id: '1', count: 3, ok: true, nil: null } })
    const b = encodeBinaryNode({ tag: 'iq', attrs: { id: '1' } })
    assert.deepEqual(Buffer.from(a), Buffer.from(b))
})

test('#3339 event-buffer: stale completion does not flush newer buffer', async () => {
    const { makeEventBuffer } = require('../event-buffer')
    const ev = makeEventBuffer(silent)
    const seen = []
    ev.on('messages.upsert', () => seen.push(1))
    let release
    const slow = ev.createBufferedFunction(() => new Promise(r => { release = r }))()
    ev.flush() // generation bump while slow still running
    const fast = ev.createBufferedFunction(async () => {
        ev.emit('messages.upsert', { messages: [{ key: { id: '1', remoteJid: '5511888888888@s.whatsapp.net' } }], type: 'notify' })
    })()
    await fast
    release()
    await slow
    await new Promise(r => setTimeout(r, 250))
    assert.equal(seen.length, 1)
})

function memoryKeys(store) {
    return {
        get: async (type, ids) => Object.fromEntries(ids.filter(id => store[type]?.[id] !== undefined).map(id => [id, store[type][id]])),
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
}

test('#3364 damaged sender-key record is replaced by a new distribution', async () => {
    const { Curve, signedKeyPair } = require('../crypto')
    const { makeLibSignalRepository } = require('../../Signal/libsignal')
    const { SenderKeyDistributionMessage } = require('../../Signal/Group/sender-key-distribution-message')
    const identity = Curve.generateKeyPair()
    const store = { 'sender-key': {} }
    const keys = memoryKeys(store)
    const repo = makeLibSignalRepository({ creds: { registrationId: 1, signedIdentityKey: identity, signedPreKey: signedKeyPair(identity, 1) }, keys }, async () => [], silent)
    const group = '120363000000000001@g.us'
    const author = '5511888888888@s.whatsapp.net'
    // corrupt row under the sender-key name
    store['sender-key'][`${group}::5511888888888.0`] = Buffer.from('not json{{{')
    const dist = new SenderKeyDistributionMessage(42, 0, Buffer.alloc(32, 7), Curve.generateKeyPair().public)
    await repo.processSenderKeyDistributionMessage({ item: { groupId: group, axolotlSenderKeyDistributionMessage: dist.serialize() }, authorJid: author })
    assert.ok(store['sender-key'][`${group}::5511888888888.0`])
})

test('#3342 LID-form load falls back to the PN session row', async () => {
    const { Curve, signedKeyPair } = require('../crypto')
    const { encodeBigEndian } = require('../generics')
    const { extractE2ESessionFromRetryReceipt } = require('../signal')
    const { makeLibSignalRepository } = require('../../Signal/libsignal')
    const identity = Curve.generateKeyPair()
    const store = {
        'lid-mapping': { '5511888888888': '222222222222222', '222222222222222_reverse': '5511888888888' },
        session: {}
    }
    const repo = makeLibSignalRepository({ creds: { registrationId: 1, signedIdentityKey: identity, signedPreKey: signedKeyPair(identity, 1) }, keys: memoryKeys(store) }, async () => [], silent)
    const peerIdentity = Curve.generateKeyPair()
    const spk = signedKeyPair(peerIdentity, 1)
    const preKey = Curve.generateKeyPair()
    const bundle = extractE2ESessionFromRetryReceipt({ tag: 'receipt', attrs: {}, content: [
        { tag: 'registration', attrs: {}, content: encodeBigEndian(4321) },
        { tag: 'keys', attrs: {}, content: [
            { tag: 'type', attrs: {}, content: Buffer.from([5]) },
            { tag: 'identity', attrs: {}, content: peerIdentity.public },
            { tag: 'key', attrs: {}, content: [
                { tag: 'id', attrs: {}, content: encodeBigEndian(7, 3) },
                { tag: 'value', attrs: {}, content: preKey.public } ] },
            { tag: 'skey', attrs: {}, content: [
                { tag: 'id', attrs: {}, content: encodeBigEndian(1, 3) },
                { tag: 'value', attrs: {}, content: spk.keyPair.public },
                { tag: 'signature', attrs: {}, content: spk.signature } ] }
        ] }
    ] })
    // session created under PN form only (mapping learned afterwards in real life)
    await repo.injectE2ESession({ jid: '5511888888888:3@s.whatsapp.net', session: bundle })
    assert.ok(store.session['5511888888888.3'])
    const viaLid = await repo.validateSession('222222222222222:3@lid')
    assert.equal(viaLid.exists, true)
})
