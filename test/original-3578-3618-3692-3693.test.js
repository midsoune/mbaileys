'use strict'
// Original #3692 (device keys checked before session setup), #3693 (a stale
// key answer does not replace a newer session), #3618 (same-chat order by
// arrival; the fork's one queue already orders, its connection end did not
// release a stuck handler) and #3578 (LID lookups in a transaction stay out
// of the shared cache), adapted to the fork.
const { test } = require('node:test')
const assert = require('node:assert')
const { SignalError } = require('libsignal')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { LIDMappingStore } = require('../lib/Signal/lid-mapping')
const { addTransactionCapability, initAuthCreds } = require('../lib/Utils/auth-utils')
const { Curve, generateSignalPubKey } = require('../lib/Utils/crypto')
const { encodeBigEndian } = require('../lib/Utils/generics')
const { inboundDecryptions } = require('../lib/Utils/inbound-decryption')
const { askForKeys, isNewerThan, keyRequests, seeIdentity } = require('../lib/Utils/key-requests')
const { makeOfflineNodeProcessor } = require('../lib/Utils/offline-node-processor')
const { parseAndInjectE2ESessions, xmppPreKey, xmppSignedPreKey } = require('../lib/Utils/signal')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const ME = '9111:5@lid'
const PEER = '9222:3@lid'

const makeStore = () => {
    const data = {}
    const store = {
        get: async (type, ids) =>
            Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]])),
        set: async (batch) => {
            for (const type in batch) {
                data[type] ??= {}
                for (const id in batch[type]) {
                    if (batch[type][id] === null) delete data[type][id]
                    else data[type][id] = batch[type][id]
                }
            }
        },
        listIds: async function* (type) { yield* Object.keys(data[type] || {}) }
    }
    return { data, store }
}

const makeAccount = () => {
    const { data, store } = makeStore()
    const creds = initAuthCreds()
    const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    const repo = makeLibSignalRepository({ creds, keys }, undefined, logger)
    return { data, store, creds, keys, repo }
}

// The bundle this account would answer with, pre-key stored for decrypting.
const bundleOf = async (account) => {
    const preKey = Curve.generateKeyPair()
    await account.keys.set({ 'pre-key': { 7: { private: preKey.private, public: preKey.public } } })
    const { registrationId, signedIdentityKey, signedPreKey } = account.creds
    return {
        registrationId,
        identityKey: generateSignalPubKey(signedIdentityKey.public),
        signedPreKey: {
            keyId: signedPreKey.keyId,
            publicKey: generateSignalPubKey(signedPreKey.keyPair.public),
            signature: signedPreKey.signature
        },
        preKey: { keyId: 7, publicKey: generateSignalPubKey(preKey.public) }
    }
}

const answerWith = async (peer, jid = PEER) => {
    const bundle = await bundleOf(peer)
    const content = [
        { tag: 'registration', attrs: {}, content: encodeBigEndian(bundle.registrationId) },
        { tag: 'identity', attrs: {}, content: peer.creds.signedIdentityKey.public },
        xmppPreKey({ public: bundle.preKey.publicKey.subarray(1), private: Buffer.alloc(32) }, bundle.preKey.keyId),
        xmppSignedPreKey(peer.creds.signedPreKey)
    ]
    return { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [{ tag: 'user', attrs: { jid }, content }] }] }
}

// Asks for the peer's keys; the answer (with the keys it has now) arrives
// only when the returned function is called.
const requestKeys = async (me, peer) => {
    const node = await answerWith(peer)
    let arrive
    const answer = askForKeys(me.creds, () => new Promise(resolve => { arrive = () => { resolve(node) } }))
    return async () => {
        arrive()
        await parseAndInjectE2ESessions(await answer, me.repo)
    }
}

// The peer starts a session with us and writes in it.
const writeToMe = async (peer, me, isOffline = false) => {
    await peer.repo.injectE2ESession({ jid: ME, session: await bundleOf(me) })
    const { type, ciphertext } = await peer.repo.encryptMessage({ jid: ME, data: Buffer.from('hi') })
    const message = { jid: PEER, type, ciphertext }
    inboundDecryptions.set(message, { isLeftToNextSocket: () => false, isOffline })
    assert.equal((await me.repo.decryptMessage(message)).toString(), 'hi')
}

const sessionIdentity = (me) => {
    const row = me.data.session?.['9222_1.3']
    const open = Object.values(row?._sessions || {}).find(e => e?.indexInfo?.closed === -1)
    return open && Buffer.from(open.indexInfo.remoteIdentityKey, 'base64').subarray(-32)
}

// #3692

test('#3692: incomplete or malformed keys fail for that device only', async () => {
    for (const edit of [
        user => ({ ...user, content: user.content.filter(c => c.tag !== 'skey') }),
        user => ({ ...user, content: user.content.filter(c => c.tag !== 'identity') }),
        user => ({ ...user, attrs: { jid: '200000000002:99@lid' } }),
        user => ({ ...user, attrs: { jid: '200000000002:4294967297@lid' } }),
        user => ({ ...user, attrs: {} })
    ]) {
        const me = makeAccount()
        const users = []
        for (let i = 0; i < 5; i++) {
            const node = await answerWith(makeAccount(), `${200000000000 + i}@lid`)
            users.push(node.content[0].content[0])
        }
        users[2] = edit(users[2])
        const answer = { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }
        const error = await parseAndInjectE2ESessions(answer, me.repo).then(() => undefined, err => err)
        assert.ok(error instanceof SignalError, String(error))
        assert.match(error.message, /INVALID_BUNDLE/)
        const sessions = await Promise.all(users.map((_, i) => me.repo.validateSession(`${200000000000 + i}@lid`)))
        assert.deepEqual(sessions.map(s => s.exists), [true, true, false, true, true])
    }
})

test('#3692: a store that fails is reported as such, not as bad keys', async () => {
    const me = makeAccount()
    let attempts = 0
    const repo = { injectE2ESession: async () => { attempts++; throw new Error('disk full') } }
    const users = []
    for (let i = 0; i < 2; i++) {
        const node = await answerWith(makeAccount(), `${200000000000 + i}@lid`)
        users.push(node.content[0].content[0])
    }
    const answer = { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: users }] }
    await assert.rejects(parseAndInjectE2ESessions(answer, repo), /disk full/)
    assert.equal(attempts, 2)
    assert.ok(me)
})

// #3693

test('#3693: a stale answer does not replace the session a newer registration started', async () => {
    const me = makeAccount()
    const before = makeAccount()
    const after = makeAccount()
    const finish = await requestKeys(me, before)
    await writeToMe(after, me)
    await finish()
    assert.deepEqual(sessionIdentity(me), after.creds.signedIdentityKey.public)
})

test('#3693: the session of a later answer is kept, and a later answer still replaces', async () => {
    const me = makeAccount()
    const before = makeAccount()
    const after = makeAccount()
    const first = await requestKeys(me, before)
    const second = await requestKeys(me, after)
    await second()
    await first()
    assert.deepEqual(sessionIdentity(me), after.creds.signedIdentityKey.public)

    const me2 = makeAccount()
    const first2 = await requestKeys(me2, before)
    const second2 = await requestKeys(me2, after)
    await first2()
    await second2()
    assert.deepEqual(sessionIdentity(me2), after.creds.signedIdentityKey.public)
})

test('#3693: a session from before the request, and an offline one, are replaced', async () => {
    const me = makeAccount()
    const before = makeAccount()
    const after = makeAccount()
    await writeToMe(before, me)
    await (await requestKeys(me, after))()
    assert.deepEqual(sessionIdentity(me), after.creds.signedIdentityKey.public)

    const me2 = makeAccount()
    const finish = await requestKeys(me2, after)
    await writeToMe(before, me2, true)
    await finish()
    assert.deepEqual(sessionIdentity(me2), after.creds.signedIdentityKey.public)
})

test('#3693: requests are forgotten when they fail or the answer has been used', async () => {
    const me = makeAccount()
    const identity = Buffer.alloc(32, 1)
    const answer = await askForKeys(me.creds, async () => ({ tag: 'iq', attrs: {}, content: [] }))
    const first = keyRequests.get(answer)
    await assert.rejects(askForKeys(me.creds, () => Promise.reject(new Error('timed out'))), /timed out/)
    seeIdentity(me.creds, identity)
    assert.equal(isNewerThan(first, identity), true)
    await parseAndInjectE2ESessions(answer, me.repo)
    assert.equal(keyRequests.has(answer), false)
    assert.equal(isNewerThan(first, identity), false)
    seeIdentity(me.creds, identity)
    assert.equal(isNewerThan(first, identity), false)
})

// #3618

test('#3618: a stuck handler does not hold up the next connection', async () => {
    const seen = []
    let releaseStuck
    const stuck = new Promise(resolve => { releaseStuck = () => { resolve() } })
    let emptied = 0
    const processor = makeOfflineNodeProcessor(new Map([
        ['message', async (node) => {
            if (node.attrs.id === 'stuck') await stuck
            seen.push(node.attrs.id)
        }]
    ]), {
        isWsOpen: () => true,
        onUnexpectedError: (err) => { throw err },
        yieldToEventLoop: () => new Promise(resolve => { setImmediate(resolve) }),
        onEmpty: () => { emptied++ }
    })
    const node = (id, offline) => ({ tag: 'message', attrs: { id, ...(offline ? { offline: '1' } : {}) } })
    processor.enqueue('message', node('stuck', true))
    processor.enqueue('message', node('kept'))
    processor.enqueue('message', node('forgotten', true))
    await new Promise(resolve => { setImmediate(resolve) })
    // the connection ends: offline nodes are forgotten, live ones kept
    assert.equal(processor.clear(n => !n.attrs.offline), 1)
    processor.enqueue('message', node('next'))
    await new Promise(resolve => { setTimeout(resolve, 20) })
    assert.deepEqual(seen, ['kept', 'next'])
    releaseStuck()
    await new Promise(resolve => { setTimeout(resolve, 20) })
    assert.deepEqual(seen, ['kept', 'next', 'stuck'])
    assert.equal(emptied, 1)
})

test('#3618: nodes keep arrival order in the queue', async () => {
    const seen = []
    const processor = makeOfflineNodeProcessor(new Map([
        ['message', async (node) => {
            await new Promise(resolve => { setTimeout(resolve, node.attrs.id === 'first' ? 15 : 0) })
            seen.push(node.attrs.id)
        }]
    ]), {
        isWsOpen: () => true,
        onUnexpectedError: (err) => { throw err },
        yieldToEventLoop: () => new Promise(resolve => { setImmediate(resolve) })
    })
    for (const id of ['first', 'second', 'third']) processor.enqueue('message', { tag: 'message', attrs: { id } })
    await new Promise(resolve => { setTimeout(resolve, 60) })
    assert.deepEqual(seen, ['first', 'second', 'third'])
})

// #3578

const makeLidStore = () => {
    const { data, store } = makeStore()
    const keys = addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
    const updates = []
    const lid = new LIDMappingStore(keys, undefined, logger, mapping => updates.push(mapping))
    return { data, keys, lid, updates }
}
const PN = '5511900000001@s.whatsapp.net'
const LID = '999000000001@lid'

test('#3578: a lookup inside a transaction does not fill the shared cache', async () => {
    const { data, keys, lid } = makeLidStore()
    data['lid-mapping'] = { '5511900000001': '999000000001', '999000000001_reverse': '5511900000001' }
    await assert.rejects(keys.transaction(async () => {
        assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), '999000000001:0@lid')
        assert.equal(await lid.getPNForLID(LID), '5511900000001:0@s.whatsapp.net')
        throw new Error('roll back')
    }, 'app'))
    assert.equal(lid.mappingCache.get('pn:5511900000001'), undefined)
    assert.equal(lid.mappingCache.get('lid:999000000001'), undefined)
    // the pair is gone from the store: a cached copy would still answer
    data['lid-mapping'] = {}
    assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), null)
})

test('#3578: a pair saved in a transaction is published only after commit', async () => {
    const { keys, lid, updates } = makeLidStore()
    let release
    let stored
    const gate = new Promise(resolve => { release = () => { resolve() } })
    const inTx = new Promise(resolve => { stored = () => { resolve() } })
    const tx = keys.transaction(async () => {
        await lid.storeLIDPNMappings([{ lid: LID, pn: PN }])
        // inside, the pair is visible; outside it is not saved yet
        assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), '999000000001:0@lid')
        stored()
        await gate
    }, 'app')
    await inTx
    assert.equal(lid.mappingCache.get('pn:5511900000001'), undefined)
    assert.deepEqual(updates, [])
    assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), null)
    release()
    await tx
    assert.equal(lid.mappingCache.get('pn:5511900000001'), '999000000001')
    assert.deepEqual(updates, [{ lid: LID, pn: PN }])
    assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), '999000000001:0@lid')
})

test('#3578: a rolled back save publishes and reports nothing', async () => {
    const { keys, lid, updates } = makeLidStore()
    await assert.rejects(keys.transaction(async () => {
        await lid.storeLIDPNMappings([{ lid: LID, pn: PN }])
        throw new Error('roll back')
    }, 'app'))
    assert.equal(lid.mappingCache.get('pn:5511900000001'), undefined)
    assert.deepEqual(updates, [])
    assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), null)

    // a nested savepoint that rolls back, inside a transaction that commits
    await keys.transaction(async () => {
        await assert.rejects(keys.transaction(async () => {
            await lid.storeLIDPNMappings([{ lid: LID, pn: PN }])
            throw new Error('savepoint')
        }, 'inner'))
    }, 'app')
    assert.equal(lid.mappingCache.get('pn:5511900000001'), undefined)
    assert.deepEqual(updates, [])
    assert.equal(await lid.getLIDForPN(PN, { useUSync: false }), null)
})
