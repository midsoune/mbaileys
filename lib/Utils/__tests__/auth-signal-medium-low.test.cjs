"use strict"
// Medium/low auth+signal fixes. Run: node --test lib/Utils/__tests__/auth-signal-medium-low.test.cjs
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

const { makeCacheableSignalKeyStore, addTransactionCapability, initAuthCreds } = require('../auth-utils')
const { useMultiFileAuthState } = require('../use-multi-file-auth-state')
const { useSingleFileAuthState } = require('../use-single-file-auth-state')
const { useMongoFileAuthState } = require('../use-mongo-file-auth-state')
const { LIDMappingStore } = require('../../Signal/lid-mapping')
const { SenderKeyRecord } = require('../../Signal/Group/sender-key-record')
const { SenderKeyName } = require('../../Signal/Group/sender-key-name')
const { GroupSessionBuilder } = require('../../Signal/Group/group-session-builder')
const { GroupCipher } = require('../../Signal/Group/group_cipher')
const { SenderKeyMessage } = require('../../Signal/Group/sender-key-message')
const { SenderKeyDistributionMessage } = require('../../Signal/Group/sender-key-distribution-message')
const { getNextPreKeys, parseAndInjectE2ESessions } = require('../signal')
const { makeLibSignalRepository } = require('../../Signal/libsignal')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }

function memoryStore() {
    const data = {}
    return {
        data,
        async get(type, ids) {
            const out = {}
            for (const id of ids) {
                if (data[type]?.[id] !== undefined) out[id] = data[type][id]
            }
            return out
        },
        async set(update) {
            for (const type in update) {
                data[type] = data[type] || {}
                for (const id in update[type]) {
                    if (update[type][id] === null || update[type][id] === undefined) delete data[type][id]
                    else data[type][id] = update[type][id]
                }
            }
        },
        listIds: async function* (type) { yield* Object.keys(data[type] || {}) },
        async clear() { for (const k of Object.keys(data)) delete data[k] }
    }
}

test('initAuthCreds has the fields the socket assigns later', () => {
    const creds = initAuthCreds()
    for (const f of ['me', 'account', 'signalIdentities', 'myAppStateKeyId', 'platform']) {
        assert.ok(f in creds, f)
    }
})

test('cacheable store: persist-first, null evicts, listIds/clear survive wrapping', async () => {
    const inner = memoryStore()
    const store = makeCacheableSignalKeyStore(inner, silent)
    await store.set({ session: { '1.0': { a: 1 } } })
    assert.deepStrictEqual(await store.get('session', ['1.0', 'missing']), { '1.0': { a: 1 } })
    await store.set({ session: { '1.0': null } })
    assert.deepStrictEqual(await store.get('session', ['1.0']), {})
    await store.set({ 'message-secret': { x: 1, y: 2 } })
    const ids = []
    for await (const id of store.listIds('message-secret')) ids.push(id)
    assert.deepStrictEqual(ids.sort(), ['x', 'y'])
    // failed persist must not leave the value in cache
    const failing = makeCacheableSignalKeyStore({
        get: async () => ({}),
        set: async () => { throw new Error('disk full') }
    }, silent)
    await assert.rejects(failing.set({ session: { '2.0': { b: 2 } } }))
    assert.deepStrictEqual(await failing.get('session', ['2.0']), {})
    await store.clear()
    assert.deepStrictEqual(inner.data, {})
})

test('transaction store: default commit budget, absent pre-key delete, falsy values', async () => {
    const inner = memoryStore()
    const keys = addTransactionCapability(inner, silent) // no opts: used to never commit
    await keys.transaction(async () => {
        await keys.set({ 'pre-key': { 7: null }, session: { '1.0': 0 } })
    }, 'k')
    assert.strictEqual(inner.data.session['1.0'], 0)
    assert.deepStrictEqual(await keys.get('session', ['1.0', 'nope']), { '1.0': 0 })
    const ids = []
    for await (const id of keys.listIds('session')) ids.push(id)
    assert.deepStrictEqual(ids, ['1.0'])
    await keys.clear()
    assert.deepStrictEqual(inner.data, {})
})

test('auth stores share one get/set contract; mongo lists and clears', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'))
    const multi = await useMultiFileAuthState(path.join(dir, 'multi'))
    const single = useSingleFileAuthState(path.join(dir, 'single.json'), silent)
    const docs = new Map()
    const collection = {
        findOne: async ({ _id }) => docs.get(_id) || null,
        updateOne: async ({ _id }, update) => { docs.set(_id, { _id, ...update.$set }) },
        deleteOne: async ({ _id }) => { docs.delete(_id) },
        deleteMany: async () => { for (const k of [...docs.keys()]) if (k !== 'creds') docs.delete(k) },
        find: ({ _id }) => {
            const re = new RegExp(_id.$regex)
            const rows = [...docs.keys()].filter(k => re.test(k)).map(k => ({ _id: k }))
            return { [Symbol.asyncIterator]: async function* () { yield* rows } }
        }
    }
    const mongo = await useMongoFileAuthState(collection)
    for (const { state } of [multi, single, mongo]) {
        await state.keys.set({ 'lid-mapping': { 123: '456' }, session: { '1.0': 0 } })
        assert.deepStrictEqual(await state.keys.get('lid-mapping', ['123', 'missing']), { 123: '456' })
        assert.deepStrictEqual(await state.keys.get('session', ['1.0']), { '1.0': 0 }) // falsy is a value
        const ids = []
        for await (const id of state.keys.listIds('lid-mapping')) ids.push(id)
        assert.deepStrictEqual(ids, ['123'])
        await state.keys.clear()
        assert.deepStrictEqual(await state.keys.get('lid-mapping', ['123']), {})
        assert.ok(state.creds.noiseKey, 'creds survive clear')
    }
    // single-file clones across the boundary
    await single.state.keys.set({ session: { '9.0': { n: 1 } } })
    const got = await single.state.keys.get('session', ['9.0'])
    got['9.0'].n = 99
    assert.strictEqual((await single.state.keys.get('session', ['9.0']))['9.0'].n, 1)
})

test('sender key record: replay does not roll back, rotation replaces, dedupe on load', async () => {
    const signingA = Buffer.concat([Buffer.from([5]), crypto.randomBytes(32)])
    const signingB = Buffer.concat([Buffer.from([5]), crypto.randomBytes(32)])
    const rec = new SenderKeyRecord()
    // Real chain: derive the iteration-5 seed from the iteration-0 seed,
    // so replaying the original distribution below is a true replay of
    // the same chain (a different random seed at iteration 0 is a
    // poisoned/corrupt chain, which addSenderKeyState rightly replaces).
    const { SenderChainKey } = require('../../Signal/Group/sender-chain-key')
    const seedAt0 = crypto.randomBytes(32)
    let chainKey = new SenderChainKey(0, seedAt0)
    for (let i = 0; i < 5; i++) chainKey = chainKey.getNext()
    rec.addSenderKeyState(7, 5, chainKey.getSeed(), signingA)
    const seedAt5 = rec.getSenderKeyState(7).getSenderChainKey().getSeed()
    rec.addSenderKeyState(7, 0, seedAt0, signingA) // replayed old distribution
    assert.strictEqual(rec.senderKeyStates.length, 1)
    assert.strictEqual(rec.getSenderKeyState(7).getSenderChainKey().getIteration(), 5)
    assert.ok(rec.getSenderKeyState(7).getSenderChainKey().getSeed().equals(seedAt5))
    rec.addSenderKeyState(7, 0, crypto.randomBytes(32), signingB) // rotation, same id
    assert.strictEqual(rec.senderKeyStates.length, 1)
    assert.strictEqual(rec.getSenderKeyState(7).getSenderChainKey().getIteration(), 0)
    // legacy duplicated record: most advanced state wins
    const legacy = new SenderKeyRecord()
    legacy.senderKeyStates.push(
        new (require('../../Signal/Group/sender-key-state').SenderKeyState)(9, 1, crypto.randomBytes(32), null, signingA),
        new (require('../../Signal/Group/sender-key-state').SenderKeyState)(9, 4, crypto.randomBytes(32), null, signingA)
    )
    const loaded = SenderKeyRecord.deserialize(JSON.parse(JSON.stringify(legacy.serialize())))
    assert.strictEqual(loaded.senderKeyStates.length, 1)
    assert.strictEqual(loaded.getSenderKeyState(9).getSenderChainKey().getIteration(), 4)
    assert.throws(() => SenderKeyRecord.deserialize('{"not":"array"}'), /Corrupt sender key/)
})

test('group cipher uses consecutive iterations and decrypts out of order', async () => {
    const name = new SenderKeyName('123@g.us', { id: '111', deviceId: 0, toString: () => '111.0' })
    let senderRec = new SenderKeyRecord()
    const senderStore = { loadSenderKey: async () => senderRec, storeSenderKey: async (n, r) => { senderRec = r } }
    const builder = new GroupSessionBuilder(senderStore)
    const dist = await builder.create(name)
    let recvRec = new SenderKeyRecord()
    const recvStore = { loadSenderKey: async () => recvRec, storeSenderKey: async (n, r) => { recvRec = r } }
    await new GroupSessionBuilder(recvStore).process(name, dist)
    const enc = new GroupCipher(senderStore, name)
    const dec = new GroupCipher(recvStore, name)
    const cts = []
    for (let i = 0; i < 3; i++) cts.push(await enc.encrypt(Buffer.from(`msg${i}`)))
    assert.deepStrictEqual(cts.map(ct => new SenderKeyMessage(null, null, null, null, ct).getIteration()), [0, 1, 2])
    assert.strictEqual((await dec.decrypt(cts[2])).toString(), 'msg2')
    assert.strictEqual((await dec.decrypt(cts[0])).toString(), 'msg0') // skipped key retained
    // re-processing the same distribution must not roll the receiver back
    await new GroupSessionBuilder(recvStore).process(name, dist)
    assert.strictEqual((await dec.decrypt(cts[1])).toString(), 'msg1')
})

test('distribution/message validation rejects bad version, length, fields', async () => {
    const good = new SenderKeyDistributionMessage(5, 0, crypto.randomBytes(32),
        Buffer.concat([Buffer.from([5]), crypto.randomBytes(32)]))
    assert.strictEqual(new SenderKeyDistributionMessage(null, null, null, null, good.serialize()).getId(), 5)
    const badVersion = Buffer.from(good.serialize()); badVersion[0] = 0x22
    assert.throws(() => new SenderKeyDistributionMessage(null, null, null, null, badVersion), /version/)
    assert.throws(() => new SenderKeyDistributionMessage(null, null, null, null, Buffer.from([0x33])), /too short/)
    assert.throws(() => new SenderKeyMessage(null, null, null, null, Buffer.alloc(10)), /too short/)
    const store = { loadSenderKey: async () => new SenderKeyRecord(), storeSenderKey: async () => { throw new Error('must not store') } }
    const name = new SenderKeyName('123@g.us', { id: '111', deviceId: 0, toString: () => '111.0' })
    const badChain = new SenderKeyDistributionMessage(5, 0, crypto.randomBytes(16),
        Buffer.concat([Buffer.from([5]), crypto.randomBytes(32)]))
    await assert.rejects(new GroupSessionBuilder(store).process(name, badChain), /chain key/)
})

test('lid mapping: remap cleans stale rows, negative cache, USync validation', async () => {
    const inner = memoryStore()
    const keys = addTransactionCapability(inner, silent)
    let usyncCalls = 0
    const store = new LIDMappingStore(keys, async () => { usyncCalls++; return [{ exists: false }] }, silent)
    await store.storeLIDPNMappings([{ lid: '1000@lid', pn: '111@s.whatsapp.net' }])
    assert.strictEqual(await store.getPNForLID('1000@lid'), '111:0@s.whatsapp.net')
    await store.storeLIDPNMappings([{ lid: '2000@lid', pn: '111@s.whatsapp.net' }]) // remap
    assert.strictEqual(await store.getPNForLID('1000@lid'), null) // stale reverse gone
    assert.strictEqual(await store.getLIDForPN('111@s.whatsapp.net'), '2000:0@lid')
    // negative cache: repeated unknown PN = one USync
    assert.strictEqual(await store.getLIDForPN('999@s.whatsapp.net'), null)
    assert.strictEqual(await store.getLIDForPN('999@s.whatsapp.net'), null)
    assert.strictEqual(usyncCalls, 1)
    // wrong USync answer (different PN) is rejected and negative-cached
    const bad = new LIDMappingStore(keys, async () => [{ exists: true, jid: '555@s.whatsapp.net', lid: '3000@lid' }], silent)
    assert.strictEqual(await bad.getLIDForPN('777@s.whatsapp.net'), null)
    // stale reverse row planted directly is dropped, not trusted
    await inner.set({ 'lid-mapping': { '4000_reverse': '111' } }) // 111 now maps to 2000
    const fresh = new LIDMappingStore(keys, null, silent)
    assert.strictEqual(await fresh.getPNForLID('4000@lid'), null)
    assert.strictEqual(inner.data['lid-mapping']['4000_reverse'], undefined)
})

test('pre-keys: failed upload retry re-offers same batch, consumed ids skipped', async () => {
    const inner = memoryStore()
    const creds = { nextPreKeyId: 1, firstUnuploadedPreKeyId: 1 }
    const first = await getNextPreKeys({ creds, keys: inner }, 3)
    Object.assign(creds, first.update) // socket emits this before upload
    assert.strictEqual(creds.firstUnuploadedPreKeyId, 1)
    const retry = await getNextPreKeys({ creds, keys: inner }, 3)
    assert.deepStrictEqual(Object.keys(retry.preKeys), ['1', '2', '3']) // same batch, nothing burned
    assert.strictEqual(creds.nextPreKeyId, 4)
    Object.assign(creds, retry.uploadedUpdate) // upload succeeded
    assert.strictEqual(creds.firstUnuploadedPreKeyId, 4)
    // consumed-after-upload ids are skipped even without uploadedUpdate
    const creds2 = { nextPreKeyId: 4, firstUnuploadedPreKeyId: 1 }
    await inner.set({ 'pre-key': { 1: null, 2: null } })
    const next = await getNextPreKeys({ creds: creds2, keys: inner }, 2)
    assert.deepStrictEqual(Object.keys(next.preKeys), ['3', '4'])
})

test('parseAndInjectE2ESessions: incomplete bundle does not stop the rest', async () => {
    const injected = []
    const repository = { injectE2ESession: async ({ jid }) => { injected.push(jid) } }
    const bundle = (jid, complete) => ({
        tag: 'user', attrs: { jid }, content: [
            { tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 7]) },
            ...(complete ? [
                { tag: 'identity', attrs: {}, content: crypto.randomBytes(32) },
                { tag: 'skey', attrs: {}, content: [
                    { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
                    { tag: 'value', attrs: {}, content: crypto.randomBytes(32) },
                    { tag: 'signature', attrs: {}, content: crypto.randomBytes(64) }
                ] },
                { tag: 'key', attrs: {}, content: [
                    { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 2]) },
                    { tag: 'value', attrs: {}, content: crypto.randomBytes(32) }
                ] }
            ] : [])
        ]
    })
    const node = { tag: 'iq', attrs: {}, content: [{ tag: 'list', attrs: {}, content: [
        bundle('1@s.whatsapp.net', false),
        bundle('2@s.whatsapp.net', true),
        bundle('3@s.whatsapp.net', true)
    ] }] }
    await assert.rejects(parseAndInjectE2ESessions(node, repository), /Incomplete/)
    assert.deepStrictEqual(injected.sort(), ['2@s.whatsapp.net', '3@s.whatsapp.net'])
})

test('libsignal repo: unknown type throws, delete clears status row, migrate counts truthfully', async () => {
    const inner = memoryStore()
    const keys = addTransactionCapability(inner, silent)
    const auth = { creds: initAuthCreds(), keys }
    const repo = makeLibSignalRepository(auth, null, silent)
    await assert.rejects(
        repo.decryptMessage({ jid: '111@s.whatsapp.net', type: 'bogus', ciphertext: Buffer.alloc(1) }),
        /Unknown message type/)
    await inner.set({ session: { '111.0': { x: 1 }, '111.0_status': { x: 2 } } })
    await repo.deleteSession('111@s.whatsapp.net')
    assert.deepStrictEqual(inner.data.session, {})
    const result = await repo.migrateSession(['222@s.whatsapp.net'], '3000@lid')
    assert.deepStrictEqual(result, { migrated: 0, skipped: 1, total: 1 }) // no session != migrated
})
