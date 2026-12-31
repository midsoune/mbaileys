'use strict'
// Original #3542: never put an older value back into the key cache.
// Original #3564: leave an undecrypted message to the next socket.
// Original #3604: finish an interrupted history sync after a restart.
// Synthetic only: in-memory stores, no session, no network.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { proto } = require('../WAProto')
const { makeCacheableSignalKeyStore, addTransactionCapability, initAuthCreds } = require('../lib/Utils/auth-utils')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { decryptMessageNode } = require('../lib/Utils/decode-wa-message')
const { inboundDecryptions, destroyedEmitters, stopWhenDestroyed } = require('../lib/Utils/inbound-decryption')
const { PendingHistory } = require('../lib/Utils/pending-history')
const { MessageSecretStore } = require('../lib/Utils/message-secret-store')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { whenEventSent } = require('../lib/Utils/due-events')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
    let resolve, reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}

// ---- #3542 ----

const makeCache = () => {
    const map = new Map()
    return {
        map,
        get: (key) => map.get(key),
        set: (key, value) => map.set(key, value),
        del: (key) => map.delete(key),
        has: (key) => map.has(key),
        keys: () => [...map.keys()],
        flushAll: async () => map.clear()
    }
}

const makeStore = (data = {}) => ({
    data,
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
    clear: async () => { for (const type in data) delete data[type] }
})

test('#3542: a slow read does not put the older value back after a save and eviction', async () => {
    const store = makeStore({ session: { '1.0': 'old' } })
    const cache = makeCache()
    const a = makeCacheableSignalKeyStore(store, logger, cache)
    const b = makeCacheableSignalKeyStore(store, logger, cache)
    const held = deferred()
    const get = store.get
    store.get = async (type, ids) => {
        const snapshot = await get(type, ids)
        await held.promise
        return snapshot
    }
    const reading = a.get('session', ['1.0'])
    await tick()
    store.get = get
    await b.set({ session: { '1.0': 'new' } })
    assert.equal(cache.get('session.1.0'), 'new')
    cache.del('session.1.0') // the newer value leaves the cache
    held.resolve()
    assert.deepEqual(await reading, { '1.0': 'old' }) // the read began before the save
    assert.equal(cache.get('session.1.0'), undefined) // but it is not cached again
    assert.deepEqual(await a.get('session', ['1.0']), { '1.0': 'new' })
})

test('#3542: a failed save leaves the record to the store, not the old cache', async () => {
    const store = makeStore({ session: { '1.0': 'old' } })
    const cache = makeCache()
    const cached = makeCacheableSignalKeyStore(store, logger, cache)
    assert.deepEqual(await cached.get('session', ['1.0']), { '1.0': 'old' })
    // the store saved it, then the connection was lost
    store.set = async () => { store.data.session['1.0'] = 'new'; throw new Error('lost') }
    await assert.rejects(cached.set({ session: { '1.0': 'new' } }), /lost/)
    assert.deepEqual(await cached.get('session', ['1.0']), { '1.0': 'new' })
})

test('#3542: two writers of one record leave it to the store', async () => {
    const store = makeStore({ session: { '1.0': 'old' } })
    const cache = makeCache()
    const a = makeCacheableSignalKeyStore(store, logger, cache)
    const b = makeCacheableSignalKeyStore(store, logger, cache)
    const held = deferred()
    const set = store.set
    let first = true
    store.set = async (batch) => {
        if (first) { first = false; await held.promise }
        return set(batch)
    }
    const writingA = a.set({ session: { '1.0': 'a' } })
    await tick()
    await b.set({ session: { '1.0': 'b' } })
    held.resolve()
    await writingA
    await tick()
    // nobody knows which writer the cache got last, so it holds neither
    assert.equal(cache.get('session.1.0'), undefined)
    assert.deepEqual(await a.get('session', ['1.0']), { '1.0': store.data.session['1.0'] })
})

test('#3542: a clear during a read does not leave the old value in the cache', async () => {
    const store = makeStore({ session: { '1.0': 'old' } })
    const cache = makeCache()
    const a = makeCacheableSignalKeyStore(store, logger, cache)
    const b = makeCacheableSignalKeyStore(store, logger, cache)
    const held = deferred()
    const get = store.get
    store.get = async (type, ids) => {
        const snapshot = await get(type, ids)
        await held.promise
        return snapshot
    }
    const reading = a.get('session', ['1.0'])
    await tick()
    store.get = get
    await b.clear()
    held.resolve()
    assert.deepEqual(await reading, { '1.0': 'old' })
    assert.equal(cache.get('session.1.0'), undefined)
    assert.deepEqual(await a.get('session', ['1.0']), {})
})

test('#3542: lid-mapping fast path does not re-cache an older pair', async () => {
    const store = makeStore({ 'lid-mapping': { 123: '456' } })
    const cached = makeCacheableSignalKeyStore(store, logger)
    const held = deferred()
    const get = store.get
    store.get = async (type, ids) => {
        const snapshot = await get(type, ids)
        await held.promise
        return snapshot
    }
    const reading = cached.get('lid-mapping', ['123'])
    await tick()
    store.get = get
    await cached.set({ 'lid-mapping': { 123: '789' } })
    held.resolve()
    // the pair save finished meanwhile: the newer cached pair wins
    assert.deepEqual(await reading, { 123: '789' })
    assert.deepEqual(await cached.get('lid-mapping', ['123']), { 123: '789' })
})

// ---- #3564 ----

test('#3564: stopWhenDestroyed stops after a load that waited past the destroy', async () => {
    const held = deferred()
    let stored = false
    const store = {
        loadSession: async () => { await held.promise; return 'session' },
        loadSenderKey: async () => 'key',
        loadPreKey: async () => undefined,
        isTrustedIdentity: async () => true,
        storeSession: async () => { stored = true },
        storeSenderKey: async () => {},
        removePreKey: async () => {}
    }
    let destroyed = false
    const inbound = { isLeftToNextSocket: () => destroyed }
    const wrapped = stopWhenDestroyed(store, inbound)
    const loading = wrapped.loadSession('1.0')
    destroyed = true
    held.resolve()
    await assert.rejects(loading, /destroyed/)
    assert.equal(inbound.isStopped, true)
    await assert.rejects(wrapped.storeSession('1.0', {}), /destroyed/)
    assert.equal(stored, false)
    // a key already used up finishes on the old socket
    const used = { isLeftToNextSocket: () => true, hasUsedKey: true }
    assert.equal(await stopWhenDestroyed(store, used).loadSenderKey('x'), 'key')
})

test('#3564: a group message left undecrypted can be read by the next socket', async () => {
    const group = '120363000000000000@g.us'
    const aliceJid = '5511900000001@s.whatsapp.net'
    const makeRepo = (store) => makeLibSignalRepository(
        { creds: initAuthCreds(), keys: addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }) },
        undefined, logger
    )
    const alice = makeRepo(makeStore())
    const { ciphertext, senderKeyDistributionMessage } =
        await alice.encryptGroupMessage({ group, meId: aliceJid, data: Buffer.from('hello') })

    const bobStore = makeStore()
    const bob = makeRepo(bobStore)
    await bob.processSenderKeyDistributionMessage({
        authorJid: aliceJid,
        item: { groupId: group, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage }
    })
    const rowBefore = JSON.stringify(bobStore.data['sender-key'])

    // the key read waits past the destroy of the socket
    const held = deferred()
    const get = bobStore.get
    let holdRead = true
    bobStore.get = async (type, ids) => {
        const snapshot = await get(type, ids)
        if (holdRead && type === 'sender-key') { holdRead = false; await held.promise }
        return snapshot
    }
    let destroyed = false
    const inbound = { isLeftToNextSocket: () => destroyed }
    const options = { group, authorJid: aliceJid, msg: ciphertext }
    inboundDecryptions.set(options, inbound)
    const decrypting = bob.decryptGroupMessage(options)
    await tick()
    destroyed = true
    held.resolve()
    await assert.rejects(decrypting, /destroyed/)
    inboundDecryptions.delete(options)
    assert.equal(inbound.isStopped, true)
    assert.equal(inbound.hasUsedKey, undefined)
    // the sender-key chain was not advanced
    assert.equal(JSON.stringify(bobStore.data['sender-key']), rowBefore)
    bobStore.get = get
    const plaintext = await bob.decryptGroupMessage({ group, authorJid: aliceJid, msg: ciphertext })
    assert.equal(Buffer.from(plaintext).toString(), 'hello')
})

test('#3564: decode rethrows a stopped decryption instead of a stub', async () => {
    const stanza = {
        tag: 'message',
        attrs: { from: '120363000000000000@g.us', participant: '5511900000001@s.whatsapp.net', id: 'ABC', t: '1' },
        content: [{ tag: 'enc', attrs: { type: 'skmsg' }, content: Buffer.from([1]) }]
    }
    const repository = {
        lidMapping: { getLIDForPN: async () => null },
        decryptGroupMessage: async (options) => {
            inboundDecryptions.get(options).isStopped = true
            throw new Error('The socket was destroyed before the message was decrypted')
        }
    }
    const inbound = { isLeftToNextSocket: () => true }
    const { fullMessage, decrypt } = decryptMessageNode(
        stanza, '5511900000002@s.whatsapp.net', '', repository, logger, 1, inbound)
    await assert.rejects(decrypt(), /destroyed/)
    assert.equal(fullMessage.messageStubType, undefined)
})

test('#3564: the event buffer marks a socket destroyed only when listeners go', async () => {
    const ev = makeEventBuffer(logger)
    const release = ev.hold()
    ev.removeAllListeners()
    assert.equal(destroyedEmitters.has(ev), false) // grace period: app still listening
    release()
    assert.equal(destroyedEmitters.has(ev), true)
})

test('#3564/#3604: messages-recv and chats wiring', () => {
    const recv = read('lib/Socket/messages-recv.js')
    assert.match(recv, /destroyedEmitters\.has\(ev\) && !inbound\.loggedOut/)
    assert.match(recv, /left undecrypted messages for the next socket/)
    assert.match(recv, /pendingHistory\.receive\(msg\)/)
    assert.match(recv, /pendingHistory\.process\(msg, upsertType\)/)
    assert.match(recv, /pendingHistory\.onCaughtUp\(\)/)
    assert.match(recv, /pendingHistory\.onConnectionEnd\(loggedOut\)/)
    assert.match(recv, /logout: \(msg\) => pendingHistory\.logout/)
    const chats = read('lib/Socket/chats.js')
    assert.match(chats, /chunk\?\.isResumed/)
    assert.match(chats, /history\.onDuplicate\(\)/)
    assert.match(chats, /messageSecretStore\.reopen\(\)/)
    const socket = read('lib/Socket/socket.js')
    assert.doesNotMatch(socket, /pendingHistoryMessages/)
})

// ---- #3604 ----

const historyMsg = (id = 'HIST1', notification = {}) => ({
    key: { remoteJid: '5511900000002@s.whatsapp.net', fromMe: true, id },
    messageTimestamp: 123,
    message: {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
            historySyncNotification: {
                syncType: proto.HistorySync.HistorySyncType.RECENT,
                chunkOrder: 1,
                ...notification
            }
        }
    }
})

const makePending = (overrides = {}) => {
    const creds = overrides.creds ?? { processedHistoryMessages: [] }
    const receipts = []
    const upserts = []
    const ev = {
        emit: (event, update) => {
            assert.equal(event, 'creds.update')
            Object.assign(creds, update)
            return true
        }
    }
    const pending = new PendingHistory({
        creds,
        ev,
        logger,
        secrets: { whenSaved: () => undefined },
        shouldSync: () => true,
        isOwnJid: (jid) => jid === '5511900000002@s.whatsapp.net',
        sendReceipt: async (msg) => { receipts.push(msg.key.id) },
        upsert: async (msg, type, chunk) => { upserts.push({ msg, type, chunk }); chunk.onReported(true) },
        ...overrides.context
    })
    pending.isLoggedIn = true
    return { pending, creds, receipts, upserts }
}

test('#3604: a chunk is kept until reported, receipted and processed', async () => {
    const { pending, creds, receipts } = makePending()
    const msg = historyMsg()
    assert.equal(pending.receive(msg), true)
    assert.equal(creds.pendingHistoryMessages.length, 1)
    assert.equal(creds.pendingHistoryMessages[0].starts, 1)
    assert.ok(creds.pendingHistoryMessages[0].notification.length)
    await pending.process(msg, 'append')
    await tick()
    assert.deepEqual(receipts, ['HIST1'])
    assert.deepEqual(creds.pendingHistoryMessages, [])
    assert.equal(creds.processedHistoryMessages[0].key.id, 'HIST1')
})

test('#3604: an interrupted chunk resumes after the next login, once caught up', async () => {
    const first = makePending()
    assert.equal(first.pending.receive(historyMsg()), true)
    // the connection ends before the chunk is processed; creds were saved
    const saved = JSON.parse(JSON.stringify(first.creds))
    const second = makePending({ creds: saved })
    second.pending.isLoggedIn = false
    second.pending.onCaughtUp()
    await tick()
    assert.equal(second.upserts.length, 0) // not logged in yet
    second.pending.onLogin()
    await tick(); await tick()
    assert.equal(second.upserts.length, 1)
    assert.equal(second.upserts[0].chunk.isResumed, true)
    assert.equal(second.upserts[0].type, 'append')
    assert.deepEqual(second.receipts, ['HIST1'])
    assert.deepEqual(saved.pendingHistoryMessages, [])
})

test('#3604: a chunk started three times, or of another account, is dropped', async () => {
    const entry = (starts, remoteJid = '5511900000002@s.whatsapp.net') => ({
        key: { remoteJid, fromMe: true, id: 'HIST1' },
        messageTimestamp: 123,
        notification: Buffer.from(proto.Message.HistorySyncNotification.encode({
            syncType: proto.HistorySync.HistorySyncType.RECENT, chunkOrder: 1
        }).finish()),
        starts
    })
    for (const creds of [
        { processedHistoryMessages: [], pendingHistoryMessages: [entry(3)] },
        { processedHistoryMessages: [], pendingHistoryMessages: [entry(1, '5511900000099@s.whatsapp.net')] }
    ]) {
        const { pending, upserts, receipts } = makePending({ creds })
        pending.onLogin()
        pending.onCaughtUp()
        await tick(); await tick()
        assert.equal(upserts.length, 0)
        assert.deepEqual(receipts, [])
        assert.deepEqual(creds.pendingHistoryMessages, [])
    }
})

test('#3604: unwanted, failing and oversized notifications are not kept', () => {
    const unwanted = makePending({ context: { shouldSync: () => false } })
    assert.equal(unwanted.pending.receive(historyMsg()), false)
    assert.equal(unwanted.creds.pendingHistoryMessages, undefined)
    const failing = makePending({ context: { shouldSync: () => { throw new Error('no') } } })
    assert.equal(failing.pending.receive(historyMsg()), false)
    const big = makePending()
    const msg = historyMsg('HIST2', {
        syncType: proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP,
        initialHistBootstrapInlinePayload: Buffer.alloc(70 * 1024, 1)
    })
    assert.equal(big.pending.receive(msg), true) // processed as before
    assert.equal(big.creds.pendingHistoryMessages, undefined) // but not kept
    assert.equal(big.pending.receive({ key: { fromMe: false, id: 'X' }, message: {} }), undefined)
})

test('#3604: logout clears kept chunks only once it was sent', async () => {
    const { pending, creds } = makePending()
    assert.equal(pending.receive(historyMsg()), true)
    await assert.rejects(pending.logout(async () => { throw new Error('send failed') }), /send failed/)
    assert.equal(creds.pendingHistoryMessages.length, 1)
    await pending.logout(async () => {})
    assert.deepEqual(creds.pendingHistoryMessages, [])
    // a logout seen on the connection end clears too
    const again = makePending()
    assert.equal(again.pending.receive(historyMsg()), true)
    again.pending.onConnectionEnd(false)
    assert.equal(again.creds.pendingHistoryMessages.length, 1)
    again.pending.onConnectionEnd(true)
    assert.deepEqual(again.creds.pendingHistoryMessages, [])
})

test('#3604: finish waits for the event and the secrets', async () => {
    const held = deferred()
    const { pending, creds, receipts } = makePending({
        context: { secrets: { whenSaved: () => held.promise } }
    })
    const msg = historyMsg()
    assert.equal(pending.receive(msg), true)
    await pending.process(msg, 'append')
    await tick()
    assert.deepEqual(receipts, [])
    assert.equal(creds.pendingHistoryMessages.length, 1)
    held.resolve()
    await tick(); await tick()
    assert.deepEqual(receipts, ['HIST1'])
    assert.deepEqual(creds.pendingHistoryMessages, [])

    const ev = makeEventBuffer(logger)
    ev.buffer()
    ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], isLatest: true })
    let sent = false
    const waiting = whenEventSent(ev).then(() => { sent = true })
    await tick()
    assert.equal(sent, false)
    ev.flush()
    await waiting
    assert.equal(sent, true)
    assert.equal(whenEventSent(ev), undefined)
})

test('#3604: message secrets wait, fail, and retry after reopen', async () => {
    let fail = true
    const saved = {}
    const keys = {
        get: async () => ({}),
        set: async (batch) => {
            if (fail) throw new Error('store down')
            Object.assign(saved, batch['message-secret'])
        }
    }
    const store = new MessageSecretStore(keys, () => '5511900000002@s.whatsapp.net', logger)
    store.remember(
        { remoteJid: '5511900000001@s.whatsapp.net', fromMe: true, id: 'M1' },
        { messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } },
        123
    )
    await tick(); await tick()
    const waiting = store.whenSaved()
    assert.ok(waiting)
    store.close()
    fail = false
    let done = false
    void waiting.then(() => { done = true })
    await tick()
    assert.equal(done, false) // closed: no retry until the socket reconnects
    store.reopen()
    await waiting
    assert.equal(done, true)
    assert.equal(Object.keys(saved).length, 1)
    assert.equal(store.whenSaved(), undefined)
})
