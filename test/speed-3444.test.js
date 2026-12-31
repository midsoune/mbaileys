'use strict'
// Original #3444 (member-pair fast path, concurrent LID mapping saves,
// session watch, pnsWithSession confirmDevices), adapted to the fork:
// migrateSession([pn], lid), single-table sqlite, _meta rows, negative cache.
const { test } = require('node:test')
const assert = require('node:assert')
const { LIDMappingStore, storesMemberPairs } = require('../lib/Signal/lid-mapping')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { addTransactionCapability, makeCacheableSignalKeyStore, initAuthCreds } = require('../lib/Utils/auth-utils')
const { memberInsert, withMemberInsert, watchSessions } = require('../lib/Utils/member-pairs')
const { useSqliteAuthState } = require('../lib/Utils/use-sqlite-auth-state')
const { extractGroupMetadata } = require('../lib/Socket/groups')
const { Curve, signedKeyPair, generateSignalPubKey } = require('../lib/Utils/crypto')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const pn = (n) => `5511900000${String(n).padStart(3, '0')}@s.whatsapp.net`
const pnUser = (n) => `5511900000${String(n).padStart(3, '0')}`
const lid = (n) => `999000${String(n).padStart(3, '0')}@lid`
const lidUser = (n) => `999000${String(n).padStart(3, '0')}`
const nextPass = () => new Promise(resolve => setImmediate(resolve))

const makeStore = (initial = {}) => {
    const data = {}
    for (const [type, rows] of Object.entries(initial)) data[type] = { ...rows }
    const calls = []
    const store = {
        get: async (type, ids) => {
            calls.push(`get ${type} ${ids.join()}`)
            await nextPass()
            return Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]]))
        },
        set: async (batch) => {
            calls.push('set')
            await nextPass()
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
    return { data, calls, store }
}
const txKeys = (store) => addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 })
const makeMapping = (store, onUpdate) => new LIDMappingStore(txKeys(store), undefined, logger, onUpdate)
const members = (count, from = 1) =>
    Array.from({ length: count }, (_, i) => ({ pn: pn(from + i), lid: lid(from + i) }))

test('#3444: memberInsert is private to the exact get/set it was registered with', () => {
    const { store } = makeStore()
    assert.equal(memberInsert(store), undefined)
    withMemberInsert(store, async () => new Set())
    assert.equal(typeof memberInsert(store), 'function')
    assert.equal(memberInsert({ ...store }), undefined)
    const wrapped = { get: store.get, set: async () => {} }
    assert.equal(memberInsert(wrapped), undefined)
})

test('#3444: concurrent remaps keep both directions pointing at the same pair', async () => {
    const { data, store } = makeStore()
    const mapping = makeMapping(store)
    await Promise.all([
        mapping.storeLIDPNMappings([{ pn: pn(1), lid: lid(1) }]),
        mapping.storeLIDPNMappings([{ pn: pn(1), lid: lid(2) }])
    ])
    assert.equal(data['lid-mapping'][pnUser(1)], lidUser(2))
    assert.equal(data['lid-mapping'][`${lidUser(2)}_reverse`], pnUser(1))
    assert.equal(data['lid-mapping'][`${lidUser(1)}_reverse`], undefined)
    assert.equal(await mapping.getLIDForPN(pn(1), { useUSync: false }), `${lidUser(2)}:0@lid`)
    assert.equal(await mapping.getPNForLID(lid(1)), null)
    mapping.close()
})

test('#3444: the same pair saved twice at once is written once; a known pair needs no store read', async () => {
    const { calls, store } = makeStore()
    const mapping = makeMapping(store)
    await Promise.all([
        mapping.storeLIDPNMappings([{ pn: pn(1), lid: lid(1) }]),
        mapping.storeLIDPNMappings([{ pn: pn(1), lid: lid(1) }])
    ])
    assert.equal(calls.filter(c => c === 'set').length, 1)
    calls.length = 0
    await mapping.storeLIDPNMappings([{ pn: pn(1), lid: lid(1) }])
    assert.deepEqual(calls, [])
    mapping.close()
})

test('#3444: a fresh list of 16+ is inserted in one step, known pairs are not re-emitted', async () => {
    const { data, calls, store } = makeStore()
    data['lid-mapping'] = { [pnUser(1)]: lidUser(1), [`${lidUser(1)}_reverse`]: pnUser(1) }
    withMemberInsert(store, async (list) => {
        calls.push('insert')
        const known = new Set()
        for (const { pnUser: p, lidUser: l } of list) {
            if (data['lid-mapping'][p] === l && data['lid-mapping'][`${l}_reverse`] === p) known.add(p)
            else if (data['lid-mapping'][p] || data['lid-mapping'][`${l}_reverse`]) return undefined
        }
        for (const { pnUser: p, lidUser: l } of list) {
            data['lid-mapping'][p] = l
            data['lid-mapping'][`${l}_reverse`] = p
        }
        return known
    })
    const emitted = []
    const mapping = makeMapping(store, m => emitted.push(m))
    await mapping.storeLIDPNMappings(members(16), { fresh: true })
    assert.deepEqual(calls, ['insert'])
    assert.equal(emitted.length, 15)
    assert.equal(await mapping.getLIDForPN(pn(16), { useUSync: false }), `${lidUser(16)}:0@lid`)
    // not fresh, and a short fresh list, both keep the get/set path
    calls.length = 0
    await mapping.storeLIDPNMappings(members(16, 101))
    assert.equal(calls.includes('insert'), false)
    calls.length = 0
    await mapping.storeLIDPNMappings(members(3, 201), { fresh: true })
    assert.equal(calls.includes('insert'), false)
    mapping.close()
})

test('#3444: moveSessions runs for pairs the store lacks, then the save re-reads', async () => {
    const { data, store } = makeStore()
    data['lid-mapping'] = { [pnUser(2)]: lidUser(2), [`${lidUser(2)}_reverse`]: pnUser(2) }
    const mapping = makeMapping(store)
    const movedFor = []
    await mapping.storeLIDPNMappings(members(3), {
        moveSessions: async (newPairs) => {
            movedFor.push(...newPairs.map(p => p.pn))
            // a move saves its pair immediately, like migrateSession does
            await mapping.storeLIDPNMappings([newPairs[0]])
            return true
        }
    })
    assert.deepEqual(movedFor, [pn(1), pn(3)])
    for (const n of [1, 2, 3]) assert.equal(data['lid-mapping'][pnUser(n)], lidUser(n))
    mapping.close()
})

test('#3444: getLIDsForPNs reads the store once for every uncached number', async () => {
    const { data, calls, store } = makeStore()
    data['lid-mapping'] = {}
    for (const n of [1, 2, 3]) { data['lid-mapping'][pnUser(n)] = lidUser(n); data['lid-mapping'][`${lidUser(n)}_reverse`] = pnUser(n) }
    const mapping = makeMapping(store)
    const found = await mapping.getLIDsForPNs([pn(1), pn(2), pn(3), pn(4)], { useUSync: false })
    assert.deepEqual(found.map(f => f.lid), [1, 2, 3].map(n => `${lidUser(n)}:0@lid`))
    assert.equal(calls.filter(c => c.startsWith('get lid-mapping')).length, 2) // forward + reverse confirmation (#3675)
    assert.equal(storesMemberPairs(mapping), true)
    mapping.close()
})

test('#3444: pnsWithSession finds older companions, status and hosted rows', async () => {
    const row = { _sessions: {} }
    const { store } = makeStore({
        session: {
            [`${pnUser(1)}.4_status`]: row,
            [`${pnUser(2)}_128.99`]: row,
            [`${pnUser(3)}.3`]: row
        },
        'device-list': { [pnUser(3)]: ['5'], [pnUser(4)]: ['5'] }
    })
    const repo = makeLibSignalRepository({ creds: initAuthCreds(), keys: txKeys(store) }, undefined, logger)
    // without confirmDevices a device list alone counts (4), with it only real rows
    assert.deepEqual(
        await repo.pnsWithSession([pn(1), pn(2), pn(3), pn(4)]),
        [pn(1), pn(2), pn(3), pn(4)])
    assert.deepEqual(
        await repo.pnsWithSession([pn(1), pn(2), pn(3), pn(4)], { confirmDevices: true }),
        [pn(1), pn(2), pn(3)])
})

test('#3444: pnsWithSession reads many known devices in parts, nulls included', async () => {
    const { store } = makeStore({ session: { '10599.4': { _sessions: {} } } })
    const sizes = []
    const get = store.get
    store.get = async (type, ids) => {
        if (type === 'device-list') return Object.fromEntries(ids.map(id => [id, ['0', '1', '2', '3', '4']]))
        sizes.push(ids.length)
        return { ...Object.fromEntries(ids.map(id => [id, null])), ...(await get(type, ids)) }
    }
    const repo = makeLibSignalRepository({ creds: initAuthCreds(), keys: txKeys(store) }, undefined, logger)
    const pns = Array.from({ length: 600 }, (_, i) => `${10000 + i}@s.whatsapp.net`)
    assert.deepEqual(await repo.pnsWithSession(pns, { confirmDevices: true }), [pns[599]])
    assert.equal(sizes.reduce((a, b) => a + b), 6000)
    assert.ok(Math.max(...sizes) <= 1200)
})

test('#3444: migrateSession moves companion sessions to the LID row', async () => {
    const { data, store } = makeStore()
    const repo = makeLibSignalRepository({ creds: initAuthCreds(), keys: txKeys(store) }, undefined, logger)
    const identity = Curve.generateKeyPair()
    const signed = signedKeyPair(identity, 1)
    const preKey = Curve.generateKeyPair()
    const bundle = {
        registrationId: 1234,
        identityKey: generateSignalPubKey(identity.public),
        signedPreKey: { keyId: 1, publicKey: generateSignalPubKey(signed.keyPair.public), signature: signed.signature },
        preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) }
    }
    await repo.injectE2ESession({ jid: pn(1), session: bundle })
    await repo.injectE2ESession({ jid: `${pnUser(1)}:3@s.whatsapp.net`, session: bundle })
    const result = await repo.migrateSession([pn(1)], lid(1))
    assert.equal(result.migrated, 2)
    assert.deepEqual(Object.keys(data.session).sort(), [`${lidUser(1)}_1.0`, `${lidUser(1)}_1.3`])
    assert.equal(data['lid-mapping'][pnUser(1)], lidUser(1))
})

test('#3444: sqlite inserts fresh pairs in one step and refuses conflicts and sessions', async () => {
    const { state, close } = useSqliteAuthState(':memory:')
    try {
        const insert = memberInsert(state.keys)
        assert.equal(typeof insert, 'function')
        const list = members(20).map(({ pn: p, lid: l }) => ({
            pnUser: p.split('@')[0], lidUser: l.split('@')[0]
        }))
        assert.equal((await insert(list)).size, 0)
        assert.equal((await insert(list)).size, 20)
        const got = await state.keys.get('lid-mapping', [pnUser(1), `${lidUser(1)}_reverse`, `${pnUser(1)}_meta`])
        assert.equal(got[pnUser(1)], lidUser(1))
        assert.equal(got[`${lidUser(1)}_reverse`], pnUser(1))
        assert.equal(typeof got[`${pnUser(1)}_meta`], 'string')
        assert.equal(JSON.parse(got[`${pnUser(1)}_meta`]).source, 'member-insert')
        // a remap, and a number with a session, fall back to get/set
        assert.equal(await insert([{ pnUser: pnUser(1), lidUser: lidUser(99) }]), undefined)
        await state.keys.set({ session: { [`${pnUser(50)}.3_status`]: { x: 1 } } })
        assert.equal(await insert([{ pnUser: pnUser(50), lidUser: lidUser(50) }]), undefined)
        // batched mapping writes through set
        const batch = {}
        for (let i = 0; i < 40; i++) batch[pnUser(100 + i)] = lidUser(100 + i)
        await state.keys.set({ 'lid-mapping': batch })
        const read = await state.keys.get('lid-mapping', [pnUser(100), pnUser(139)])
        assert.deepEqual(read, { [pnUser(100)]: lidUser(100), [pnUser(139)]: lidUser(139) })
    } finally {
        close()
    }
})

test('#3444: cacheable store forwards the insert only with the built-in cache', async () => {
    const { data, store } = makeStore()
    data['lid-mapping'] = { [pnUser(1)]: lidUser(1) }
    withMemberInsert(store, async () => new Set())
    const callerCache = makeCacheableSignalKeyStore(store, logger, {
        get: () => undefined, set() {}, del() {}, flushAll() {}, keys: () => [], has: () => false
    })
    assert.equal(memberInsert(callerCache), undefined)
    const cached = makeCacheableSignalKeyStore(store, logger)
    assert.equal(typeof memberInsert(cached), 'function')
    // prime the cache, then insert: the stale copy must be dropped
    assert.deepEqual(await cached.get('lid-mapping', [pnUser(1)]), { [pnUser(1)]: lidUser(1) })
    data['lid-mapping'][pnUser(1)] = lidUser(2)
    await memberInsert(cached)([{ pnUser: pnUser(1), lidUser: lidUser(2) }])
    assert.deepEqual(await cached.get('lid-mapping', [pnUser(1)]), { [pnUser(1)]: lidUser(2) })
})

test('#3444: a pair read does not wait for an unrelated slow save, but waits for its own', async () => {
    const { data, store } = makeStore()
    data['lid-mapping'] = { [pnUser(1)]: lidUser(1), [pnUser(2)]: lidUser(2) }
    let release
    const gate = new Promise(resolve => { release = resolve })
    const set = store.set
    store.set = async (batch) => { await gate; return set(batch) }
    const cached = makeCacheableSignalKeyStore(store, logger)
    const saving = cached.set({ 'lid-mapping': { [pnUser(2)]: lidUser(22) } })
    // unrelated pair: answered while the save is still gated
    assert.deepEqual(await cached.get('lid-mapping', [pnUser(1)]), { [pnUser(1)]: lidUser(1) })
    let ownDone = false
    const own = cached.get('lid-mapping', [pnUser(2)]).then(v => { ownDone = true; return v })
    await nextPass()
    await nextPass()
    assert.equal(ownDone, false)
    release()
    await saving
    assert.deepEqual(await own, { [pnUser(2)]: lidUser(22) })
})

test('#3444: the session watch sees plain sets and peer transactions', async () => {
    const { store } = makeStore()
    const keys = txKeys(store)
    const changed = await watchSessions(keys, async () => {
        await keys.set({ session: { [`${pnUser(1)}.0`]: { x: 1 } } })
        // started during the watch, commits after it: still reported
        void keys.transaction(async () => {
            await new Promise(resolve => setTimeout(resolve, 20))
            await keys.set({ session: { [`${pnUser(2)}.0`]: { x: 1 } } })
        }, `peer:${pnUser(2)}.0`)
        await nextPass()
    })
    assert.ok(changed.has(pnUser(1)))
    assert.ok(changed.has(pnUser(2)))
    await new Promise(resolve => setTimeout(resolve, 40))
})

test('#3444: transaction wrapper forwards the insert, but not inside a transaction', async () => {
    const { store } = makeStore()
    let inserts = 0
    withMemberInsert(store, async () => { inserts++; return new Set() })
    const keys = txKeys(store)
    assert.deepEqual(await memberInsert(keys)([{ pnUser: pnUser(1), lidUser: lidUser(1) }]), new Set())
    assert.equal(inserts, 1)
    await keys.transaction(async () => {
        assert.equal(await memberInsert(keys)([{ pnUser: pnUser(1), lidUser: lidUser(1) }]), undefined)
    }, 'lid-mapping')
    assert.equal(inserts, 1)
})

test('#3444: group participants keep every field with one object shape', () => {
    const metadata = extractGroupMetadata({
        tag: 'result',
        attrs: {},
        content: [{
            tag: 'group',
            attrs: { id: '120363000000000001@g.us', subject: 'g' },
            content: [
                { tag: 'participant', attrs: { jid: lid(1), phone_number: pn(1), type: 'admin', join_time: '1700000000', group_history_sent: 'true' } },
                { tag: 'participant', attrs: { jid: pn(2), lid: lid(2), error: '403' } }
            ]
        }]
    })
    const [first, second] = metadata.participants
    assert.equal(first.phoneNumber, pn(1))
    assert.equal(first.lid, lid(1))
    assert.equal(first.admin, 'admin')
    assert.equal(first.joinTime, 1700000000)
    assert.equal(first.historySentState, 'HISTORY_SENT')
    assert.equal(second.error, '403')
    assert.equal(second.admin, null)
    assert.deepEqual(Object.keys(first).slice(0, 7), Object.keys(second).slice(0, 7))
})
