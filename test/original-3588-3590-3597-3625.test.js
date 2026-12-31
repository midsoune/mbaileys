'use strict'
// Original #3588 native X25519 on Bun, #3590 event-buffer dirty kinds,
// #3597 fetchProps picks only used props, #3625 LID pair cache.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const logger = { debug() {}, info() {}, warn() {}, trace() {}, error() {} }
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { LIDMappingStore, LIDPairCache } = require('../lib/Signal/lid-mapping')

test('#3590 empty flush sends nothing and the buffer still works after it', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.process(map => seen.push(map))
    ev.buffer()
    assert.equal(ev.flush(), true)
    assert.deepEqual(seen, [])
    ev.buffer()
    ev.emit('chats.update', [{ id: '123@s.whatsapp.net', unreadCount: 1 }])
    ev.flush()
    assert.deepEqual(Object.keys(seen[0]), ['chats.update'])
    // a second empty flush after a real one also sends nothing
    ev.buffer()
    assert.equal(ev.flush(), true)
    assert.equal(seen.length, 1)
})

test('#3590 only held kinds are sent, cross-kind merges still land', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.process(map => seen.push(map))
    ev.buffer()
    ev.emit('messages.upsert', {
        type: 'notify',
        messages: [{ key: { id: 'm1', remoteJid: '123@s.whatsapp.net' }, message: { conversation: 'hi' } }]
    })
    // absorbed into the held upsert, not sent as its own kind
    ev.emit('messages.update', [{ key: { id: 'm1', remoteJid: '123@s.whatsapp.net' }, update: { status: 3 } }])
    ev.emit('chats.upsert', [{ id: '123@s.whatsapp.net' }])
    // deletes the held upsert again
    ev.emit('chats.delete', ['123@s.whatsapp.net'])
    ev.flush()
    assert.deepEqual(Object.keys(seen[0]).sort(), ['chats.delete', 'messages.upsert'])
    assert.equal(seen[0]['messages.upsert'].messages[0].status, 3)
})

test('#3590 a conditional callback can change any part of the buffer', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.process(map => seen.push(map))
    ev.buffer()
    ev.emit('chats.update', [{
        id: '123@s.whatsapp.net',
        unreadCount: 1,
        conditional: (data) => {
            data.groupUpdates['456@g.us'] = { id: '456@g.us', subject: 'from conditional' }
            return true
        }
    }])
    ev.flush()
    assert.deepEqual(Object.keys(seen[0]).sort(), ['chats.update', 'groups.update'])
    assert.equal(seen[0]['groups.update'][0].subject, 'from conditional')
})

test('#3590 single events alone still go out, then nothing is left', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.process(map => seen.push(map))
    ev.buffer()
    ev.emit('chats.clear', [{ id: '123@s.whatsapp.net' }])
    ev.flush()
    assert.deepEqual(Object.keys(seen[0]), ['chats.clear'])
    ev.buffer()
    ev.flush()
    assert.equal(seen.length, 1)
})

test('#3625 pair cache evicts both directions together, failed markers stay', () => {
    const cache = new LIDPairCache(3)
    const setPair = (pn, lid) => { cache.set(`pn:${pn}`, lid); cache.set(`lid:${lid}`, pn) }
    setPair('111', 'aaa')
    setPair('222', 'bbb')
    setPair('333', 'ccc')
    cache.set('failed:999', 'zzz')
    assert.equal(cache.get('pn:111'), 'aaa') // 111 is now most recent, 222 is least
    setPair('444', 'ddd')
    assert.equal(cache.get('pn:222'), undefined)
    assert.equal(cache.get('lid:bbb'), undefined)
    assert.equal(cache.get('pn:111'), 'aaa')
    assert.equal(cache.get('lid:ccc'), '333')
    assert.equal(cache.get('failed:999'), 'zzz')
    // remap removes the old pair in both directions
    setPair('111', 'eee')
    assert.equal(cache.get('lid:aaa'), undefined)
    assert.equal(cache.get('pn:111'), 'eee')
    assert.equal(cache.get('lid:eee'), '111')
    // deleting one direction deletes the pair
    cache.delete('lid:eee')
    assert.equal(cache.get('pn:111'), undefined)
})

test('#3625 lookup overlapping a finished save re-reads when the pair left the cache', async () => {
    const rows = { '212600000001': '111111111111111', '111111111111111_reverse': '212600000001' }
    const store = new LIDMappingStore({
        get: async (_type, ids) => {
            const out = Object.fromEntries(ids.filter(id => id in rows).map(id => [id, rows[id]]))
            if (!store._swapped) {
                store._swapped = true
                // the overlapping save finishes with a new pair, which is
                // not in the cache (already evicted)
                rows['212600000001'] = '222222222222222'
                rows['222222222222222_reverse'] = '212600000001'
                delete rows['111111111111111_reverse']
                store.saving.delete(fakeSave)
            }
            return out
        },
        set: async () => {}
    }, null, null, null)
    const fakeSave = { byPn: new Map([['212600000001', {}]]), byLid: new Map([['222222222222222', '212600000001']]) }
    store.saving.add(fakeSave)
    assert.equal(await store.peekLIDUserForPN('212600000001'), '222222222222222')
})

test('#3588 native X25519 is Bun-only and matches on both sides', () => {
    const modPath = require.resolve('../lib/Utils/x25519-native')
    delete require.cache[modPath]
    const offBun = require(modPath)
    const alice = crypto.generateKeyPairSync('x25519')
    const bob = crypto.generateKeyPairSync('x25519')
    const raw = (key, field) => Buffer.from(key.export({ format: 'jwk' })[field], 'base64url')
    const alicePriv = raw(alice.privateKey, 'd')
    const alicePub = raw(alice.publicKey, 'x')
    const bobPriv = raw(bob.privateKey, 'd')
    const bobPub = raw(bob.publicKey, 'x')
    if (!process.versions.bun) {
        assert.equal(offBun.toX25519PrivateKey(alicePriv), undefined)
    }
    Object.defineProperty(process.versions, 'bun', { value: 'test', configurable: true })
    try {
        delete require.cache[modPath]
        const onBun = require(modPath)
        const shared1 = onBun.nativeX25519SharedKey(
            onBun.toX25519PrivateKey(alicePriv), onBun.toX25519PublicKey(bobPub))
        const shared2 = onBun.nativeX25519SharedKey(
            onBun.toX25519PrivateKey(bobPriv),
            onBun.toX25519PublicKey(Buffer.concat([Buffer.from([0x05]), alicePub])))
        assert.ok(shared1?.length === 32)
        assert.deepEqual(shared1, shared2)
        assert.equal(onBun.toX25519PrivateKey(Buffer.alloc(31)), undefined)
        assert.equal(onBun.toX25519PublicKey(Buffer.alloc(33)), undefined)
        assert.equal(onBun.nativeX25519SharedKey(undefined, undefined), undefined)
    } finally {
        delete process.versions.bun
        delete require.cache[modPath]
    }
})

test('#3597 fetchProps keeps only the used properties', () => {
    const chats = fs.readFileSync(path.join(__dirname, '..', 'lib', 'Socket', 'chats.js'), 'utf8')
    const fetchProps = chats.slice(chats.indexOf('const fetchProps'), chats.indexOf('const updateTextStatus'))
    assert.doesNotMatch(fetchProps, /reduceBinaryNodeToDictionary/)
    assert.match(fetchProps, /SERVER_PROP_CODES\.get\(key\)/)
    assert.match(fetchProps, /return props/)
    // the auth half was already equivalent: the built-in cache is updated
    // synchronously for every type, and nobody waits for a removal
    const auth = fs.readFileSync(path.join(__dirname, '..', 'lib', 'Utils', 'auth-utils.js'), 'utf8')
    assert.match(auth, /cacheSet\(key, cloneAuthValue\(data\[type\]\[id\]\)\)/)
    assert.match(auth, /for \(const key of keys\) void endWrite\(key\)/)
})
