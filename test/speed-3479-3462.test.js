'use strict'
// Original #3479 (OnDemandLRU) and #3462 (device cache), adapted to the fork's wireJid shape
const { test } = require('node:test')
const assert = require('node:assert')
const NodeCache = require('@cacheable/node-cache').default
const { makeBoundedLRU, OnDemandLRU } = require('../lib/Utils/bounded-lru')
const { deviceCacheKey, matchesDeviceRoster, resolveCachedDevices } = require('../lib/Socket/device-cache')
const { createKnownUsernames } = require('../lib/Utils/username')
const { MessageRetryManager } = require('../lib/Utils/message-retry-manager')

const silentLogger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const noop = () => {}

// #3479

test('#3479: OnDemandLRU has no cache before the first entry and after it is cleared', () => {
    const cache = new OnDemandLRU(2)
    assert.deepEqual(
        [cache.size, cache.get('a'), cache.peek('a'), cache.has('a'), cache.delete('a'), [...cache.keys()]],
        [0, undefined, undefined, false, false, []]
    )
    cache.clear()
    assert.equal(cache.cache, undefined)
    cache.set('a', 1)
    assert.notEqual(cache.cache, undefined)
    cache.clear()
    assert.deepEqual([cache.cache, cache.size, cache.get('a')], [undefined, 0, undefined])
})

test('#3479: OnDemandLRU keeps the limit and the options of the cache it makes', () => {
    let now = 1000
    const cache = new OnDemandLRU(2, { ttl: 50, ttlResolution: 0, perf: { now: () => now } })
    cache.set('a', 1)
    cache.set('b', 2)
    assert.equal(cache.get('a'), 1)
    cache.set('c', 3)
    assert.deepEqual([cache.size, [...cache.keys()], cache.has('b'), cache.peek('a')], [2, ['c', 'a'], false, 1])
    assert.deepEqual([cache.delete('a'), cache.has('a')], [true, false])
    now = 1051
    assert.equal(cache.get('c'), undefined)
})

test('#3479: makeBoundedLRU caps by entries without the max preallocation', () => {
    const cache = makeBoundedLRU(2)
    assert.equal(cache.max, 0)
    cache.set('a', 1)
    cache.set('b', 2)
    cache.set('c', 3)
    assert.deepEqual([cache.size, cache.has('a'), cache.get('c')], [2, false, 3])
})

test('#3479: dump/load round-trips for the group-status handoff, empty stays lazy', () => {
    const cache = new OnDemandLRU(4)
    assert.deepEqual(cache.dump(), [])
    cache.load([])
    assert.equal(cache.cache, undefined)
    cache.set('120363000000000001@g.us:MSG1', true)
    const restored = new OnDemandLRU(4)
    restored.load(cache.dump())
    assert.equal(restored.has('120363000000000001@g.us:MSG1'), true)
})

test('#3479: known usernames still cap and evict oldest first', () => {
    const known = createKnownUsernames({ max: 2 })
    known.learn([
        { id: '200000000000001@lid', username: 'one' },
        { id: '200000000000002@lid', username: 'two' },
        { id: '200000000000003@lid', username: 'three' }
    ])
    assert.equal(known.size, 2)
    assert.equal(known.get('200000000000001@lid'), undefined)
    assert.equal(known.get('200000000000003@lid'), 'three')
})

test('#3479: retry manager group-status ids survive the socket handoff', () => {
    const scope = {}
    const logger = { ...silentLogger, child: () => logger }
    const first = new MessageRetryManager(logger, 5, { groupReconnectScope: scope })
    first.groupStatusIds.set('120363000000000001@g.us:MSG1', true)
    const second = new MessageRetryManager(logger, 5, { groupReconnectScope: scope })
    assert.equal(second.groupStatusIds.has('120363000000000001@g.us:MSG1'), true)
    second.clear()
})

// #3462

test('#3462: matchesDeviceRoster matches plain, hosted, and c.us rosters', () => {
    assert.equal(
        matchesDeviceRoster('15550000001@s.whatsapp.net', [
            { user: '15550000001', server: 's.whatsapp.net', device: 0 },
            { user: '15550000001', server: 'hosted', device: 99 },
            { user: '15550000001', server: 'c.us', device: 2 }
        ]),
        true
    )
    assert.equal(
        matchesDeviceRoster('200000000000001@lid', [
            { user: '200000000000001', server: 'lid', device: 0 },
            { user: '200000000000001', server: 'hosted.lid', device: 99 }
        ]),
        true
    )
})

test('#3462: matchesDeviceRoster rejects bad keys, non-arrays, nullish and foreign entries', () => {
    assert.equal(matchesDeviceRoster('12345xlid', [{ user: '12345', server: 'lid', device: 0 }]), false)
    assert.equal(matchesDeviceRoster('12345@lid', [{ user: '12345', server: 's.whatsapp.net', device: 0 }]), false)
    assert.equal(matchesDeviceRoster('12345@lid', [{ user: '1234', server: 'lid', device: 0 }]), false)
    assert.equal(matchesDeviceRoster('12345@lid', null), false)
    assert.equal(matchesDeviceRoster('12345@lid', [null]), false)
    // the fork's old serverless roster format is rejected, so it is refetched in the new format
    assert.equal(matchesDeviceRoster('12345@lid', [{ user: '12345', device: 0 }]), false)
    assert.equal(
        matchesDeviceRoster('12345@lid', [
            { user: '12345', server: 'lid', device: 0 },
            { user: '99999', server: 'lid', device: 0 }
        ]),
        false
    )
    for (const [key, device] of [
        ['@lid', { user: '', server: 'lid', device: 0 }],
        ['12345@undefined', { user: '12345', server: undefined, device: 0 }],
        ['12345@lid', { user: '12345', server: 'lid', device: 0 }]
    ]) {
        assert.equal(matchesDeviceRoster(key, [device]), deviceCacheKey(device) === key)
    }
})

const pn = '5511999999999@s.whatsapp.net'
const lid = '200000000000001@lid'
const explicit = '200000000000001:2@lid'
const bot = '123456789012345@bot'
const lidRoster = [
    { user: '200000000000001', server: 'lid', device: 0 },
    { user: '200000000000001', server: 'lid', device: 4 }
]

test('#3462: resolveCachedDevices preserves [explicit & bots, cached] order and misses on plain NodeCache', async () => {
    const cache = new NodeCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    cache.set(lid, lidRoster)
    const { deviceResults, toFetch } = await resolveCachedDevices(
        [pn, lid, explicit, 'invalid', bot, lid],
        true,
        cache,
        silentLogger
    )
    assert.deepEqual(deviceResults.map(d => d.wireJid), [
        explicit,
        bot,
        lid,
        '200000000000001:4@lid',
        lid,
        '200000000000001:4@lid'
    ])
    assert.deepEqual(toFetch, [pn])
    // the caller gets its own objects
    for (const device of deviceResults) device.device = 7
    assert.deepEqual(cache.get(lid), lidRoster)
})

test('#3462: one roster serves the hosted and the plain address of a user', async () => {
    const cache = new NodeCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    cache.set(lid, [
        ...lidRoster,
        { user: '200000000000001', server: 'hosted.lid', device: 99 },
        { user: '200000000000001', server: 'hosted.lid', device: 0 }
    ])
    const { deviceResults, toFetch } = await resolveCachedDevices(
        ['200000000000001@hosted.lid', '5511999999999@hosted'],
        true,
        cache,
        silentLogger
    )
    assert.deepEqual(deviceResults.map(d => d.wireJid), [
        lid,
        '200000000000001:4@lid',
        '200000000000001:99@hosted.lid',
        '200000000000001@hosted.lid'
    ])
    assert.deepEqual(toFetch, ['5511999999999@hosted'])
})

test('#3462: own device is dropped from a cached roster, explicit devices are not', async () => {
    const cache = new NodeCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    cache.set(lid, lidRoster)
    const isOwnDevice = device => device.user === '200000000000001' && device.device === 4
    const { deviceResults } = await resolveCachedDevices([lid, explicit], true, cache, silentLogger, isOwnDevice)
    assert.deepEqual(deviceResults.map(d => d.wireJid), [explicit, lid])
})

test('#3462: the cache is not read when it is not wanted or not needed', async () => {
    const cache = new NodeCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    cache.set(lid, lidRoster)
    let reads = 0
    const origGet = cache.get.bind(cache)
    const origMget = cache.mget.bind(cache)
    cache.get = (...args) => { reads++; return origGet(...args) }
    cache.mget = (...args) => { reads++; return origMget(...args) }
    assert.deepEqual(await resolveCachedDevices([lid, explicit, '5511999999999@c.us'], false, cache, silentLogger), {
        deviceResults: [{ user: '200000000000001', device: 2, wireJid: explicit }],
        toFetch: [lid, pn]
    })
    assert.deepEqual((await resolveCachedDevices([explicit], true, cache, silentLogger)).toFetch, [])
    assert.equal(reads, 0)
})

test('#3462: custom async get/set cache (no mget), get errors propagate', async () => {
    const map = new Map([[lid, lidRoster]])
    const asyncCache = {
        get: async key => map.get(key),
        set: async (key, value) => { map.set(key, value) },
        del: async key => { map.delete(key) },
        flushAll: async () => { map.clear() }
    }
    const { deviceResults, toFetch } = await resolveCachedDevices([pn, lid, explicit, bot], true, asyncCache, silentLogger)
    assert.deepEqual(deviceResults.map(d => d.wireJid), [explicit, bot, lid, '200000000000001:4@lid'])
    assert.deepEqual(toFetch, [pn])
    const failingCache = { ...asyncCache, get: async () => { throw new Error('redis down') } }
    await assert.rejects(resolveCachedDevices([lid], true, failingCache, silentLogger), /redis down/)
})

test('#3462: custom mget cache preserves order and is preferred over get', async () => {
    const mgetCalls = []
    const mgetCache = {
        get: async () => { throw new Error('get must not be called') },
        mget: async keys => {
            mgetCalls.push(keys)
            const res = {}
            for (const k of keys) if (k === lid) res[k] = lidRoster
            return res
        },
        set: async () => {},
        del: async () => {},
        flushAll: async () => {}
    }
    const { deviceResults, toFetch } = await resolveCachedDevices([pn, lid, explicit, bot], true, mgetCache, silentLogger)
    assert.deepEqual(mgetCalls, [[pn, lid]])
    assert.deepEqual(deviceResults.map(d => d.wireJid), [explicit, bot, lid, '200000000000001:4@lid'])
    assert.deepEqual(toFetch, [pn])
    mgetCache.mget = async () => undefined
    assert.deepEqual((await resolveCachedDevices([pn, lid], true, mgetCache, silentLogger)).toFetch, [pn, lid])
})

test('#3462: NodeCache subclasses overriding get or mget are honored, including throws', async () => {
    const calls = []
    class SubGetCache extends NodeCache {
        get(key) {
            calls.push(String(key))
            return super.get(key)
        }
    }
    const cache = new SubGetCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    cache.set(lid, lidRoster)
    const first = await resolveCachedDevices([pn, lid, explicit], true, cache, silentLogger)
    assert.deepEqual(calls, [pn, lid])
    assert.deepEqual(first.deviceResults.map(d => d.wireJid), [explicit, lid, '200000000000001:4@lid'])
    assert.deepEqual(first.toFetch, [pn])

    class ThrowingGetCache extends NodeCache {
        get() { throw new Error('subclass get boom') }
    }
    await assert.rejects(
        resolveCachedDevices([lid], true, new ThrowingGetCache({ stdTTL: 60, useClones: false, checkperiod: 0 }), silentLogger),
        /subclass get boom/
    )

    const mgetCalls = []
    class SubMgetCache extends NodeCache {
        mget(keys) {
            mgetCalls.push(keys.map(String))
            return super.mget(keys)
        }
    }
    const mgetCache = new SubMgetCache({ stdTTL: 60, useClones: false, checkperiod: 0 })
    mgetCache.set(lid, lidRoster)
    const second = await resolveCachedDevices([pn, lid, explicit], true, mgetCache, silentLogger)
    assert.deepEqual(mgetCalls, [[pn, lid]])
    assert.deepEqual(second.deviceResults.map(d => d.wireJid), [explicit, lid, '200000000000001:4@lid'])
    assert.deepEqual(second.toFetch, [pn])

    class ThrowingMgetCache extends NodeCache {
        mget() { throw new Error('subclass mget boom') }
    }
    await assert.rejects(
        resolveCachedDevices([lid], true, new ThrowingMgetCache({ stdTTL: 60, useClones: false, checkperiod: 0 }), silentLogger),
        /subclass mget boom/
    )
})
