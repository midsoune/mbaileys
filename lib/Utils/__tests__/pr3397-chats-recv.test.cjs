"use strict"
// Original #3397 integration: privacy exceptions in chats, number/LID
// change + contacts sync-request + disappearing-mode notifications in
// messages-recv. Layers below each socket are mocked; no network.
// Run: node --test --test-force-exit lib/Utils/__tests__/pr3397-chats-recv.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')
const { Boom } = require('@hapi/boom')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ---------- chats: privacy exceptions ----------
const chatsState = { queries: [], learned: [], handler: null, creds: null, ev: null }
const socketPath = path.join(__dirname, '../../Socket/socket.js')
require.cache[socketPath] = {
    id: socketPath, filename: socketPath, loaded: true,
    exports: {
        makeSocket: () => {
            const ev = new EventEmitter()
            ev.buffer = () => {}
            ev.flush = () => {}
            ev.isBuffering = () => false
            ev.createBufferedFunction = (fn) => fn
            chatsState.ev = ev
            chatsState.creds = {
                me: { id: '5511999999999:4@s.whatsapp.net' },
                accountSettings: { unarchiveChats: true, defaultDisappearingMode: { ephemeralExpiration: 86400, ephemeralSettingTimestamp: 100 } }
            }
            return {
                ev,
                ws: new EventEmitter(),
                authState: { creds: chatsState.creds, keys: { get: async () => ({}), set: async () => {}, transaction: async (w) => w() } },
                generateMessageTag: () => 'tag',
                sendNode: async () => {},
                query: async (node) => { chatsState.queries.push(node); return chatsState.handler(node) },
                signalRepository: {
                    lidMapping: {
                        getLIDForPN: async (pn) => pn === '222@s.whatsapp.net' ? '111:0@lid' : null,
                        getPNForLID: async (lid) => lid === '111@lid' ? '222:0@s.whatsapp.net' : null,
                        storeLIDPNMappings: async () => {}
                    }
                },
                onUnexpectedError: () => {},
                learnLIDMappings: async (pairs) => { chatsState.learned.push(pairs) }
            }
        }
    }
}
delete require.cache[path.join(__dirname, '../../Socket/chats.js')]
const { makeChatsSocket } = require('../../Socket/chats')
const chatsConfig = {
    logger: silent,
    shouldIgnoreJid: () => false,
    shouldSyncHistoryMessage: () => false,
    markOnlineOnConnect: false,
    fireInitQueries: false
}

const privacyReply = (users, dhash = 'abc') => ({
    tag: 'iq', attrs: {}, content: [{ tag: 'privacy', attrs: { addressing_mode: 'lid' }, content: [
        { tag: 'list', attrs: { name: 'last', value: 'contact_blacklist', dhash }, content: users }
    ] }]
})

test('#3397 fetchPrivacyExceptions: LID form, pairs learned', async () => {
    chatsState.queries = []
    chatsState.learned = []
    chatsState.handler = () => privacyReply([
        { tag: 'user', attrs: { jid: '111@lid', pn_jid: '222@s.whatsapp.net', username: 'bob' } }
    ])
    const sock = makeChatsSocket(chatsConfig)
    const exceptions = await sock.fetchPrivacyExceptions('last')
    assert.equal(chatsState.queries[0].content[0].attrs.addressing_mode, 'lid')
    assert.deepEqual(exceptions.users, [{ id: '111@lid', lid: '111@lid', phoneNumber: '222@s.whatsapp.net', username: 'bob' }])
    assert.deepEqual(chatsState.learned, [[{ lid: '111@lid', pn: '222@s.whatsapp.net' }]])
})

test('#3397 fetchPrivacyExceptions: refused LID form falls back to phone number, 429 does not', async () => {
    const sock = makeChatsSocket(chatsConfig)
    let calls = 0
    chatsState.handler = () => {
        calls++
        if (calls === 1) throw new Boom('bad request', { statusCode: 400, data: 400 })
        return privacyReply([])
    }
    const exceptions = await sock.fetchPrivacyExceptions('profile')
    assert.equal(calls, 2)
    assert.deepEqual(exceptions.users, [])

    chatsState.handler = () => { throw new Boom('rate limited', { statusCode: 429, data: 429 }) }
    await assert.rejects(sock.fetchPrivacyExceptions('profile'), /rate limited/)
})

test('#3397 updatePrivacyExceptions: dhash guard, conflict, refused category', async () => {
    const sock = makeChatsSocket(chatsConfig)
    const current = {
        category: 'last', addressingMode: 'lid', dhash: 'abc',
        users: [{ id: '333@lid', lid: '333@lid', phoneNumber: '444@s.whatsapp.net' }]
    }
    chatsState.queries = []
    chatsState.handler = () => ({
        tag: 'iq', attrs: {}, content: [{ tag: 'privacy', attrs: {}, content: [
            { tag: 'category', attrs: { name: 'last', value: 'contact_blacklist', dhash: 'def' }, content: [] }
        ] }]
    })
    const next = await sock.updatePrivacyExceptions(current, { add: ['222@s.whatsapp.net'], remove: ['333@lid'] })
    const sent = chatsState.queries[0].content[0]
    assert.equal(sent.attrs.addressing_mode, 'lid')
    assert.equal(sent.content[0].attrs.dhash, 'abc')
    assert.deepEqual(sent.content[0].content.map(n => n.attrs), [
        { action: 'add', jid: '111@lid', pn_jid: '222@s.whatsapp.net' },
        { action: 'remove', jid: '333@lid', pn_jid: '444@s.whatsapp.net' }
    ])
    assert.equal(next.dhash, 'def')
    assert.deepEqual(next.users, [{ id: '111@lid', lid: '111@lid', phoneNumber: '222@s.whatsapp.net' }])

    await assert.rejects(
        sock.updatePrivacyExceptions(current, { add: ['111@lid'], remove: ['222@s.whatsapp.net'] }),
        /both added and removed/
    )

    chatsState.handler = () => { throw new Boom('conflict', { statusCode: 409, data: 409 }) }
    await assert.rejects(sock.updatePrivacyExceptions(current, { add: ['222@s.whatsapp.net'] }), /read them again/)

    chatsState.handler = () => ({
        tag: 'iq', attrs: {}, content: [{ tag: 'privacy', attrs: {}, content: [
            { tag: 'category', attrs: { name: 'last', value: 'error' }, content: [
                { tag: 'error', attrs: { code: '401', text: 'not authorized' } }
            ] }
        ] }]
    })
    await assert.rejects(sock.updatePrivacyExceptions(current, { add: ['222@s.whatsapp.net'] }), /not authorized/)
})

test('#3397 fetchDefaultDisappearingMode refreshes accountSettings, keeps other settings', async () => {
    const sock = makeChatsSocket(chatsConfig)
    const updates = []
    chatsState.ev.on('creds.update', (u) => {
        updates.push(u)
        Object.assign(chatsState.creds, u)
    })
    chatsState.handler = () => ({
        tag: 'iq', attrs: {}, content: [{ tag: 'disappearing_mode', attrs: { duration: '604800', t: '200' } }]
    })
    const mode = await sock.fetchDefaultDisappearingMode()
    assert.deepEqual(mode, { duration: 604800, timestamp: 200 })
    assert.deepEqual(chatsState.creds.accountSettings, {
        unarchiveChats: true,
        defaultDisappearingMode: { ephemeralExpiration: 604800, ephemeralSettingTimestamp: 200 }
    })
    // older answer does not emit again
    chatsState.handler = () => ({
        tag: 'iq', attrs: {}, content: [{ tag: 'disappearing_mode', attrs: { duration: '0', t: '150' } }]
    })
    await sock.fetchDefaultDisappearingMode()
    assert.equal(updates.length, 1)
})

// ---------- messages-recv: contact/account notifications ----------
const recvState = { ev: null, ws: null, learned: [], fetchedTimer: 0, creds: null }
const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: (config) => {
            const t = config.__test
            recvState.ev = t.ev
            recvState.ws = t.ws
            recvState.creds = t.creds
            return {
                ev: t.ev,
                authState: { creds: t.creds, keys: t.keys },
                ws: t.ws,
                processingMutex: { mutex: (fn) => fn() },
                signalRepository: {
                    jidToSignalProtocolAddress: (jid) => jid,
                    validateSession: async () => ({ exists: true }),
                    lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null, storeLIDPNMappings: async () => {} }
                },
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError: () => {},
                assertSessions: async () => {},
                sendNode: async () => {},
                relayMessage: async () => {},
                forgetGroupSenderKey: async () => {},
                learnUsernames: () => [],
                getKnownUsername: () => undefined,
                sendReceipt: async () => {},
                uploadPreKeys: async () => {},
                groupMetadata: async () => ({ participants: [] }),
                messageRetryManager: undefined,
                sendPeerDataOperationMessage: async () => 'PDO',
                messageSecurityStore: undefined,
                scheduledMessageCache: undefined,
                messageSecretStore: undefined,
                fetchAccountReachoutTimelock: async () => {},
                learnLIDMappings: async (pairs) => { recvState.learned.push(pairs) },
                fetchDefaultDisappearingMode: async () => { recvState.fetchedTimer++ }
            }
        }
    }
}
delete require.cache[path.join(__dirname, '../../Socket/messages-recv.js')]
const { makeMessagesRecvSocket } = require('../../Socket/messages-recv')
const { initAuthCreds } = require('../auth-utils')
const { addTransactionCapability } = require('../auth-utils')

const recvSetup = () => {
    const creds = initAuthCreds()
    creds.me = { id: '5511999999999:4@s.whatsapp.net', lid: '123456789012345:4@lid', name: 'Me' }
    creds.accountSettings = { unarchiveChats: true, defaultDisappearingMode: { ephemeralExpiration: 86400, ephemeralSettingTimestamp: 100 } }
    const ev = new EventEmitter()
    ev.buffer = () => {}
    ev.flush = () => {}
    ev.isBuffering = () => false
    ev.on('creds.update', (u) => Object.assign(creds, u))
    const ws = new EventEmitter()
    ws.isOpen = true
    const data = {}
    const keys = addTransactionCapability({
        get: async (type, ids) => Object.fromEntries(ids.filter(id => data[`${type}:${id}`]).map(id => [id, data[`${type}:${id}`]])),
        set: async (entries) => {
            for (const [type, values] of Object.entries(entries)) {
                for (const [id, value] of Object.entries(values)) {
                    if (value === null) delete data[`${type}:${id}`]
                    else data[`${type}:${id}`] = value
                }
            }
        }
    }, silent)
    const sock = makeMessagesRecvSocket({
        logger: silent,
        shouldIgnoreJid: () => false,
        getMessage: async () => undefined,
        msgRetryCounterCache: { get: async () => 0, set: async () => {} },
        __test: { creds, ev, ws, keys }
    })
    return { sock, creds, ev, ws }
}

const notify = async (ws, node) => {
    ws.emit('CB:notification', node)
    await sleep(20)
}

test('#3397 contacts notification: number change emits once, mappings learned', async () => {
    recvState.learned = []
    const { ev, ws } = recvSetup()
    const changes = []
    ev.on('contacts.number-change', (c) => changes.push(c))
    const node = {
        tag: 'notification',
        attrs: { type: 'contacts', from: 's.whatsapp.net', t: '1700000000', id: 'N1' },
        content: [{ tag: 'modify', attrs: { old: '111@s.whatsapp.net', new: '222@s.whatsapp.net', old_lid: '333@lid', new_lid: '333@lid' } }]
    }
    await notify(ws, node)
    await notify(ws, node) // redelivery: dropped
    assert.deepEqual(changes, [{
        oldJid: '111@s.whatsapp.net', newJid: '222@s.whatsapp.net',
        oldLid: '333@lid', newLid: '333@lid', timestamp: 1700000000
    }])
    assert.deepEqual(recvState.learned, [[{ lid: '333@lid', pn: '222@s.whatsapp.net' }]])
})

test('#3397 contacts notification: sync-request and update', async () => {
    const { ev, ws } = recvSetup()
    const syncs = []
    const updates = []
    ev.on('contacts.sync-request', (s) => syncs.push(s))
    ev.on('contacts.update', (u) => updates.push(u))
    await notify(ws, {
        tag: 'notification', attrs: { type: 'contacts', from: 's.whatsapp.net', id: 'N2' },
        content: [{ tag: 'sync', attrs: { after: '1700000100' } }]
    })
    await notify(ws, {
        tag: 'notification', attrs: { type: 'contacts', from: 's.whatsapp.net', id: 'N3' },
        content: [{ tag: 'update', attrs: { jid: '111@s.whatsapp.net' } }]
    })
    assert.deepEqual(syncs, [{ after: 1700000100 }])
    assert.deepEqual(updates, [[{ id: '111@s.whatsapp.net', imgUrl: 'changed' }]])
})

test('#3397 mex LidChangeNotification emits contacts.lid-change once', async () => {
    const { ev, ws } = recvSetup()
    const changes = []
    ev.on('contacts.lid-change', (c) => changes.push(c))
    const node = {
        tag: 'notification',
        attrs: { type: 'mex', from: 's.whatsapp.net', t: '1700000000', id: 'N4' },
        content: [{
            tag: 'mex', attrs: { op_name: 'LidChangeNotification' },
            content: Buffer.from(JSON.stringify({ data: { xwa2_notify_lid_change: { old: '111@lid', new: '222@lid' } } }))
        }]
    }
    await notify(ws, node)
    await notify(ws, node)
    assert.deepEqual(changes, [{ oldLid: '111@lid', newLid: '222@lid' }])
})

test('#3397 account_sync disappearing_mode: newer wins, modify refetches', async () => {
    recvState.fetchedTimer = 0
    const { creds, ws } = recvSetup()
    await notify(ws, {
        tag: 'notification', attrs: { type: 'account_sync', from: 's.whatsapp.net', id: 'N5' },
        content: [{ tag: 'disappearing_mode', attrs: { duration: '0', t: '50', action: 'modify' } }]
    })
    assert.equal(creds.accountSettings.defaultDisappearingMode.ephemeralExpiration, 86400, 'older ignored')
    await notify(ws, {
        tag: 'notification', attrs: { type: 'account_sync', from: 's.whatsapp.net', id: 'N6' },
        content: [{ tag: 'disappearing_mode', attrs: { duration: '604800', t: '200', action: 'modify' } }]
    })
    assert.deepEqual(creds.accountSettings, {
        unarchiveChats: true,
        defaultDisappearingMode: { ephemeralExpiration: 604800, ephemeralSettingTimestamp: 200 }
    })
    assert.equal(recvState.fetchedTimer, 2, 'modify asks to read the timer again')
})
