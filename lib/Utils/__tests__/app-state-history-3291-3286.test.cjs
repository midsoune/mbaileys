"use strict"
// Upstream #3291/#3286 ports. Run: node --test --test-force-exit lib/Utils/__tests__/app-state-history-3291-3286.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')

const { proto } = require('../../../WAProto')
// Utils index first: loading chat-utils directly first leaves the circular
// Utils exports without its functions (pre-existing load-order fragility)
require('../index')
const { processSyncAction } = require('../chat-utils')
const { makeEventBuffer } = require('../event-buffer')
const { processHistoryMessage } = require('../history')
const { PROCESSABLE_HISTORY_TYPES } = require('../../Defaults')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const CHAT = '15550000001@s.whatsapp.net'
const SET = proto.SyncdMutation.SyncdOperation.SET

const runSync = (value, index, initialSyncOpts) => {
    const ev = new EventEmitter()
    const emitted = []
    const origEmit = ev.emit.bind(ev)
    ev.emit = (event, data) => { emitted.push({ event, data }); return origEmit(event, data) }
    processSyncAction(
        { syncAction: { value, version: 7 }, index, operation: SET },
        ev,
        { id: CHAT },
        initialSyncOpts,
        silent
    )
    // the fork also emits a generic appStateAction + settings.update for every mutation
    return emitted.filter(({ event }) => event !== 'appStateAction' && event !== 'settings.update')
}

test('#3291 chats.clear reports keepStarred from the deleteStarred index flag', () => {
    const messageRange = { lastMessageTimestamp: 1700000000 }
    for (const [flag, keepStarred] of [['0', true], ['1', false]]) {
        assert.deepEqual(
            runSync({ clearChatAction: { messageRange } }, ['clearChat', CHAT, flag, '0']),
            [{ event: 'chats.clear', data: { id: CHAT, keepStarred, messageRange } }]
        )
    }
})

test('#3291 chats.clear ignores a clear without a message range and the initial sync', () => {
    assert.deepEqual(runSync({ clearChatAction: {} }, ['clearChat', CHAT, '0', '0']), [])
    const messageRange = { lastMessageTimestamp: 1700000000 }
    assert.deepEqual(
        runSync({ clearChatAction: { messageRange } }, ['clearChat', CHAT, '0', '0'], { accountSettings: {} }),
        []
    )
})

test('#3291 chats.lock-settings reports hasSecretCode without the secret code', () => {
    const secretCode = { transformedData: new Uint8Array([1, 2, 3]) }
    assert.deepEqual(
        runSync({ chatLockSettings: { hideLockedChats: true, secretCode } }, ['setting_chatLock']),
        [{ event: 'chats.lock-settings', data: { hideLockedChats: true, hasSecretCode: true } }]
    )
    assert.deepEqual(
        runSync({ chatLockSettings: { hideLockedChats: false } }, ['setting_chatLock']),
        [{ event: 'chats.lock-settings', data: { hideLockedChats: false, hasSecretCode: false } }]
    )
    assert.deepEqual(runSync({ chatLockSettings: {} }, ['setting_chatLock']), [])
})

test('#3291 favorites.update emits the whole list in order, also when empty', () => {
    const ids = ['a@s.whatsapp.net', 'b@lid']
    assert.deepEqual(
        runSync({ favoritesAction: { favorites: [{ id: ids[0] }, {}, { id: ids[1] }] } }, ['favorites']),
        [{ event: 'favorites.update', data: { ids, favorites: ids } }]
    )
    assert.deepEqual(
        runSync({ favoritesAction: { favorites: [] } }, ['favorites']),
        [{ event: 'favorites.update', data: { ids: [], favorites: [] } }]
    )
})

test('#3291 event buffer delivers a cleared chat after the messages buffered before it', () => {
    const ev = makeEventBuffer(silent)
    const events = []
    ev.on('messages.upsert', () => events.push('messages.upsert'))
    ev.on('chats.clear', () => events.push('chats.clear'))
    ev.buffer()
    ev.emit('messages.upsert', { messages: [{ key: { remoteJid: CHAT, id: 'A' } }], type: 'notify' })
    ev.emit('chats.clear', { id: CHAT, keepStarred: false, messageRange: { lastMessageTimestamp: 1700000000 } })
    assert.deepEqual(events, [])
    ev.flush()
    assert.deepEqual(events, ['messages.upsert', 'chats.clear'])
})

test('#3291 event buffer keeps star changes on their side of a clear', () => {
    const ev = makeEventBuffer(silent)
    const events = []
    ev.on('messages.update', updates => {
        for (const { key, update } of updates) events.push(`${key.id} starred ${update.starred}`)
    })
    ev.on('chats.clear', () => events.push('chats.clear'))
    ev.buffer()
    ev.emit('messages.update', [{ key: { remoteJid: CHAT, id: 'A' }, update: { starred: true } }])
    ev.emit('chats.clear', { id: CHAT, keepStarred: true, messageRange: { lastMessageTimestamp: 1700000000 } })
    ev.emit('messages.update', [{ key: { remoteJid: CHAT, id: 'B' }, update: { starred: false } }])
    ev.flush()
    assert.deepEqual(events, ['A starred true', 'chats.clear', 'B starred false'])
})

test('#3286 history reads a recent conversations answer, even without conversations', () => {
    const id = '11111111111111@lid'
    const pnJid = '1234567890123@s.whatsapp.net'
    const syncType = proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
    assert.ok(PROCESSABLE_HISTORY_TYPES.includes(syncType))
    const result = processHistoryMessage({
        syncType,
        conversations: [{ id, pnJid, messages: [{ message: { key: { remoteJid: id, id: 'M1', fromMe: false } } }] }]
    })
    assert.deepEqual(result.chats.map(chat => chat.id), [id])
    assert.deepEqual(result.messages.map(message => message.key.id), ['M1'])
    assert.deepEqual(result.lidPnMappings, [{ lid: id, pn: pnJid }])
    assert.deepEqual(processHistoryMessage({ syncType }).chats, [])
})

test('#3286 event buffer delivers chats and messages again for a recent conversations snapshot', () => {
    const ev = makeEventBuffer(silent)
    const received = []
    ev.on('messaging-history.set', data => received.push(data))
    const { RECENT, RECENT_CONVERSATIONS_ON_DEMAND } = proto.HistorySync.HistorySyncType
    const deliver = (syncType, unreadCount) => {
        ev.buffer()
        ev.emit('messaging-history.set', {
            chats: [{ id: '1@lid', unreadCount }],
            contacts: [],
            messages: [{ key: { remoteJid: '1@lid', id: 'M1', fromMe: false } }],
            syncType
        })
        ev.flush()
        const { chats, messages } = received.at(-1)
        return [chats.map(chat => chat.unreadCount), messages.length]
    }
    assert.deepEqual(deliver(RECENT, 1), [[1], 1])
    assert.deepEqual(deliver(RECENT, 2), [[], 0])
    assert.deepEqual(deliver(RECENT_CONVERSATIONS_ON_DEMAND, 3), [[3], 1])

    const upserts = []
    ev.on('messages.upsert', upsert => upserts.push(upsert))
    ev.buffer()
    ev.emit('messages.upsert', {
        messages: [{ key: { remoteJid: '1@lid', id: 'M1', fromMe: false } }],
        type: 'notify'
    })
    // a copy waiting in messages.upsert is not duplicated into the history set
    assert.deepEqual(deliver(RECENT_CONVERSATIONS_ON_DEMAND, 3), [[3], 0])
    assert.deepEqual(upserts.map(({ messages }) => messages.length), [1])
})

test('#3286 fetchRecentConversations defaults to 10/10 and refuses zero counts', async () => {
    const sent = []
    const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
    require.cache[sendPath] = {
        id: sendPath, filename: sendPath, loaded: true,
        exports: {
            makeMessagesSocket: () => ({
                ev: makeEventBuffer(silent),
                authState: {
                    creds: { me: { id: CHAT } },
                    keys: { get: async () => ({}), set: async () => {} }
                },
                ws: { on() {}, isOpen: true },
                processingMutex: { mutex: fn => fn() },
                signalRepository: {},
                query: async () => { throw new Error('query not mocked') },
                upsertMessage: async () => {},
                upsertInboundMessage: async () => {},
                resyncAppState: async () => {},
                onUnexpectedError() {},
                assertSessions: async () => {},
                sendNode: async () => {},
                relayMessage: async () => {},
                sendReceipt: async () => {},
                uploadPreKeys: async () => {},
                groupMetadata: async () => ({}),
                messageRetryManager: {},
                sendPeerDataOperationMessage: async message => { sent.push(message); return 'pdo-id' },
                messageSecurityStore: {},
                scheduledMessageCache: new Map(),
                messageSecretStore: {},
                fetchAccountReachoutTimelock: async () => {}
            })
        }
    }
    delete require.cache[path.join(__dirname, '../../Socket/messages-recv.js')]
    const { makeMessagesRecvSocket } = require('../../Socket/messages-recv')
    const sock = makeMessagesRecvSocket({ logger: silent })

    assert.equal(await sock.fetchRecentConversations(), 'pdo-id')
    await sock.fetchRecentConversations(25, 15)
    assert.deepEqual(sent, [
        {
            recentConversationsOnDemandRequest: { conversationCount: 10, messagesPerConversation: 10 },
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
        },
        {
            recentConversationsOnDemandRequest: { conversationCount: 25, messagesPerConversation: 15 },
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
        }
    ])
    await assert.rejects(sock.fetchRecentConversations(0), /greater than 0/)
    await assert.rejects(sock.fetchRecentConversations(10, -1), /greater than 0/)
    assert.equal(sent.length, 2)
})
