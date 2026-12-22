"use strict"
// Upstream #3288/#3289 ports. Run: node --test --test-force-exit lib/Utils/__tests__/app-state-3288-3289.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')

const { proto } = require('../../../WAProto')
// Utils index first: loading chat-utils directly first leaves the circular
// Utils exports without its functions (pre-existing load-order fragility)
require('../index')
const {
    chatModificationToAppPatch,
    processSyncAction,
    newestAppStateSyncKeyId,
    registerAppStateKeyRequester,
    requestAppStateKeys,
    encodeSyncdPatch,
    newLTHashState
} = require('../chat-utils')
const { MessageSecretStore } = require('../message-secret-store')
const { processMessage } = require('../process-message')
const messagesMedia = require('../messages-media')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const CHAT = '15555550101@s.whatsapp.net'
const GROUP = '123456789@g.us'
const lastMessages = [{ key: { remoteJid: CHAT, id: 'msg-1', fromMe: false }, messageTimestamp: 1700000000 }]

test('#3288 clear chat keepStarred flips the deleteStarred index flag', () => {
    assert.deepEqual(chatModificationToAppPatch({ clear: true, lastMessages }, CHAT).index, ['clearChat', CHAT, '1', '0'])
    assert.deepEqual(
        chatModificationToAppPatch({ clear: true, lastMessages, keepStarred: false }, CHAT).index,
        ['clearChat', CHAT, '1', '0']
    )
    const keep = chatModificationToAppPatch({ clear: true, lastMessages, keepStarred: true }, CHAT)
    assert.deepEqual(keep.index, ['clearChat', CHAT, '0', '0'])
    assert.equal(keep.type, 'regular_high')
    assert.equal(keep.apiVersion, 6)
})

test('#3288 star is regular_high and group actions carry the participant', () => {
    const star = chatModificationToAppPatch({ star: { messages: [{ id: 'm', fromMe: true }], star: true } }, CHAT)
    assert.deepEqual(star.index, ['star', CHAT, 'm', '1', '0'])
    assert.equal(star.type, 'regular_high')
    assert.equal(star.apiVersion, 2)
    assert.deepEqual(star.syncAction.starAction, { starred: true })

    const participant = '200000000001:4@lid'
    const lastPart = (jid, key) => [
        chatModificationToAppPatch({ star: { messages: [{ id: 'm', ...key }], star: true } }, jid),
        chatModificationToAppPatch({ deleteForMe: { key: { id: 'm', ...key }, deleteMedia: false, timestamp: 1 } }, jid)
    ].map(patch => patch.index[4])
    assert.deepEqual(lastPart(GROUP, { fromMe: false, participant }), ['200000000001@lid', '200000000001@lid'])
    assert.deepEqual(lastPart(GROUP, { fromMe: true, participant }), ['0', '0'])
    assert.deepEqual(lastPart(CHAT, { fromMe: false, participant }), ['0', '0'])
    assert.deepEqual(lastPart(GROUP, { fromMe: false }), ['0', '0'])
})

test('#3288 removed lid_contact clears the contact instead of dropping it', () => {
    const ev = new EventEmitter()
    const updates = []
    ev.on('contacts.update', data => updates.push(data))
    processSyncAction(
        {
            syncAction: { value: { lidContactAction: {} }, version: 2 },
            index: ['lid_contact', '123@lid'],
            operation: proto.SyncdMutation.SyncdOperation.REMOVE
        },
        ev,
        { id: CHAT },
        undefined,
        silent
    )
    assert.deepEqual(updates, [[{ id: '123@lid', name: undefined }]])
})

test('#3288 clearChat keeping starred messages keeps poll/event secrets', async () => {
    const store = new MessageSecretStore({}, () => CHAT, silent, undefined)
    const forgotten = []
    store.forgetChat = async (jid, until) => forgotten.push([jid, until])
    const mutation = flag => ({
        syncAction: { value: { clearChatAction: { messageRange: { lastMessageTimestamp: 2000 } } } },
        index: ['clearChat', GROUP, flag, '0'],
        operation: proto.SyncdMutation.SyncdOperation.SET
    })
    await store.applySyncAction(mutation('0'))
    assert.deepEqual(forgotten, [])
    await store.applySyncAction(mutation('1'))
    assert.deepEqual(forgotten, [[GROUP, 2000]])
})

const keyIdBytes = (device, epoch) => {
    const id = Buffer.alloc(6)
    id.writeUInt16BE(device, 0)
    id.writeUInt32BE(epoch, 2)
    return id
}

test('#3289 newest app state key wins by epoch, then lowest device', () => {
    const active = keyIdBytes(0, 5).toString('base64')
    const old = keyIdBytes(0, 3).toString('base64')
    assert.equal(newestAppStateSyncKeyId(active, [old]), active)
    const newerDevice1 = keyIdBytes(1, 6).toString('base64')
    const newerDevice0 = keyIdBytes(0, 6).toString('base64')
    assert.equal(newestAppStateSyncKeyId(active, [newerDevice1, newerDevice0]), newerDevice0)
    assert.equal(newestAppStateSyncKeyId(undefined, [old]), old)
})

test('#3289 key requester registry is per event emitter', async () => {
    const ev = new EventEmitter()
    assert.equal(requestAppStateKeys(ev, ['x']), undefined)
    const asked = []
    registerAppStateKeyRequester(ev, async keyIds => asked.push(keyIds))
    await requestAppStateKeys(ev, ['a', 'b'])
    assert.deepEqual(asked, [['a', 'b']])
    assert.equal(requestAppStateKeys(new EventEmitter(), ['a']), undefined)
})

test('#3289 key share keeps newest active and ignores keys the phone does not have', async () => {
    const ev = new EventEmitter()
    const credUpdates = []
    ev.on('creds.update', update => credUpdates.push(update))
    const active = keyIdBytes(0, 5).toString('base64')
    const creds = { me: { id: CHAT }, myAppStateKeyId: active }
    const stored = []
    const keyStore = {
        get: async () => ({}),
        set: async data => stored.push(...Object.keys(data['app-state-sync-key'])),
        transaction: async work => work()
    }
    const share = keys => processMessage(
        {
            key: { id: `share-${stored.length}-${credUpdates.length}`, remoteJid: CHAT, fromMe: true },
            messageTimestamp: 1,
            message: {
                protocolMessage: {
                    type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE,
                    appStateSyncKeyShare: { keys }
                }
            }
        },
        {
            shouldProcessHistoryMsg: false,
            ev,
            creds,
            signalRepository: { lidMapping: { storeLIDPNMappings: async () => {} } },
            keyStore,
            logger: silent,
            options: {},
            messageSecretStore: { rememberMessages() {} }
        }
    )
    const keyData = { keyData: Buffer.alloc(32, 1) }
    const old = keyIdBytes(0, 3)
    const newerDevice1 = keyIdBytes(1, 6)
    const newerDevice0 = keyIdBytes(0, 6)
    await share([{ keyId: { keyId: old }, keyData }, { keyId: { keyId: keyIdBytes(0, 9) } }])
    await share([
        { keyId: { keyId: newerDevice1 }, keyData },
        { keyId: { keyId: newerDevice0 }, keyData }
    ])
    await share([{ keyId: { keyId: keyIdBytes(0, 10) } }])

    assert.deepEqual(stored, [old, newerDevice1, newerDevice0].map(id => id.toString('base64')))
    assert.deepEqual(
        credUpdates.map(update => update.myAppStateKeyId),
        [active, newerDevice0.toString('base64')]
    )
})

// ---- chats socket harness: fake base socket, real decode/encode ----
const KEY_ID = keyIdBytes(0, 1)
const KEY_ID_B64 = KEY_ID.toString('base64')
const KEY_DATA = { keyData: Buffer.alloc(32, 7) }
const getKey = async id => (id === KEY_ID_B64 ? KEY_DATA : undefined)

const stateAt = version => ({ version, hash: Buffer.alloc(128), indexValueMap: {} })
const makePatch = async (fromVersion, { corrupt = false, keyId = KEY_ID_B64 } = {}) => {
    const { patch } = await encodeSyncdPatch(
        chatModificationToAppPatch({ mute: 123 }, CHAT),
        keyId,
        stateAt(fromVersion),
        async () => KEY_DATA
    )
    if (corrupt) {
        const blob = Buffer.from(patch.mutations[0].record.value.blob)
        blob[blob.length - 1] ^= 0xff
        patch.mutations[0].record.value.blob = blob
    }
    return patch
}
const collectionNode = (name, { patches = [], hasMore = false, snapshot, version } = {}) => ({
    tag: 'collection',
    attrs: {
        name,
        has_more_patches: String(hasMore),
        ...(version !== undefined ? { version: String(version) } : {})
    },
    content: [
        ...(snapshot ? [{ tag: 'snapshot', attrs: {}, content: snapshot }] : []),
        ...patches.map(patch => ({
            tag: 'patch',
            attrs: {},
            content: Buffer.from(proto.SyncdPatch.encode(patch).finish())
        }))
    ]
})
const syncReply = node => ({ tag: 'iq', attrs: {}, content: [{ tag: 'sync', attrs: {}, content: [node] }] })

const setupChats = ({ savedVersion, replies }) => {
    const store = {
        'app-state-sync-key': { [KEY_ID_B64]: KEY_DATA },
        'app-state-sync-version': savedVersion === undefined ? {} : { regular_high: stateAt(savedVersion) }
    }
    const keys = {
        get: async (type, ids) => Object.fromEntries(ids.map(id => [id, store[type]?.[id]])),
        set: async data => {
            for (const [type, entries] of Object.entries(data)) {
                store[type] ??= {}
                for (const [id, value] of Object.entries(entries)) {
                    if (value === null) delete store[type][id]
                    else store[type][id] = value
                }
            }
        },
        transaction: async work => work()
    }
    const ev = new EventEmitter()
    ev.createBufferedFunction = work => async (...args) => work(...args)
    ev.buffer = () => {}
    ev.flush = () => {}
    const queries = []
    const queue = [...replies]
    const query = async node => {
        queries.push(node)
        const reply = queue.shift()
        if (!reply) throw new Error('unexpected query')
        return typeof reply === 'function' ? reply(node) : reply
    }
    const authState = {
        creds: { me: { id: CHAT }, myAppStateKeyId: KEY_ID_B64 },
        keys
    }
    const socketPath = require.resolve('../../Socket/socket')
    const chatsPath = require.resolve('../../Socket/chats')
    require.cache[socketPath] = {
        exports: {
            makeSocket: () => ({
                ev,
                ws: new EventEmitter(),
                authState,
                generateMessageTag: () => 'tag',
                sendNode: async () => {},
                query,
                signalRepository: { lidMapping: {} },
                onUnexpectedError: err => { throw err }
            })
        }
    }
    delete require.cache[chatsPath]
    const { makeChatsSocket } = require('../../Socket/chats')
    const sock = makeChatsSocket({
        logger: silent,
        appStateMacVerification: { snapshot: false, patch: false },
        shouldIgnoreJid: () => false,
        shouldSyncHistoryMessage: () => false,
        options: {},
        emitOwnEvents: true
    })
    const collectionQueries = () => queries.map(node => node.content[0].content[0])
    return { sock, ev, store, queries, collectionQueries }
}

const snapshotReply = async (version, hasMore) => {
    const { patch } = await encodeSyncdPatch(
        chatModificationToAppPatch({ mute: 123 }, CHAT),
        KEY_ID_B64,
        stateAt(version - 1),
        getKey
    )
    const snapshot = {
        version: { version },
        records: patch.mutations.map(mutation => mutation.record),
        keyId: { id: KEY_ID },
        mac: Buffer.alloc(32)
    }
    const blobRef = Buffer.from(proto.ExternalBlobReference.encode({}).finish())
    const original = messagesMedia.downloadContentFromMessage
    messagesMedia.downloadContentFromMessage = async () => [Buffer.from(proto.SyncdSnapshot.encode(snapshot).finish())]
    return {
        node: syncReply(collectionNode('regular_high', { snapshot: blobRef, hasMore })),
        restore: () => { messagesMedia.downloadContentFromMessage = original }
    }
}

test('#3289 recovery snapshot behind saved state catches up, then saves', async () => {
    const snap = await snapshotReply(3, true)
    const catchUp = await makePatch(5)
    const corrupt = await makePatch(5, { corrupt: true })
    try {
        const { sock, ev, store, collectionQueries } = setupChats({
            savedVersion: 5,
            replies: [
                syncReply(collectionNode('regular_high', { patches: [corrupt], version: 5 })),
                snap.node,
                syncReply(collectionNode('regular_high', { patches: [catchUp], version: 5 }))
            ]
        })
        const actions = []
        ev.on('appStateAction', action => actions.push(action))
        await sock.resyncAppState(['regular_high'], false)
        assert.deepEqual(collectionQueries().map(c => [c.attrs.version, c.attrs.return_snapshot]), [
            ['5', 'false'],
            ['0', 'true'],
            ['3', 'false']
        ])
        assert.equal(store['app-state-sync-version'].regular_high.version, 6)
        assert.equal(actions.length, 1)
    } finally {
        snap.restore()
    }
})

test('#3289 non-progressing recovery stops without changing saved state or reporting', async () => {
    const snap = await snapshotReply(3, true)
    const behindPatch = await makePatch(3)
    const corrupt = await makePatch(5, { corrupt: true })
    try {
        const { sock, ev, store, collectionQueries } = setupChats({
            savedVersion: 5,
            replies: [
                syncReply(collectionNode('regular_high', { patches: [corrupt], version: 5 })),
                snap.node,
                syncReply(collectionNode('regular_high', { patches: [behindPatch], hasMore: true, version: 3 })),
                syncReply(collectionNode('regular_high', { patches: [corrupt], version: 4 })),
                snap.node,
                syncReply(collectionNode('regular_high', { patches: [corrupt], version: 3 }))
            ]
        })
        const actions = []
        ev.on('appStateAction', action => actions.push(action))
        const savedBefore = store['app-state-sync-version'].regular_high
        await sock.resyncAppState(['regular_high'], false)
        assert.deepEqual(collectionQueries().map(c => c.attrs.version), ['5', '0', '3', '4', '0', '3'])
        assert.equal(store['app-state-sync-version'].regular_high, savedBefore)
        assert.equal(store['app-state-sync-version'].regular_high.version, 5)
        assert.deepEqual(actions, [])
    } finally {
        snap.restore()
    }
})

test('#3289 missing key is requested once and blocked collection re-syncs on key arrival', async () => {
    const unknownId = keyIdBytes(0, 99)
    const patch = await makePatch(5, { keyId: unknownId.toString('base64') })
    const { sock, ev, store, queries } = setupChats({
        savedVersion: 5,
        replies: [
            syncReply(collectionNode('regular_high', { patches: [patch], version: 5 })),
            syncReply(collectionNode('regular_high', {}))
        ]
    })
    const asked = []
    registerAppStateKeyRequester(ev, async keyIds => asked.push(keyIds))
    await sock.resyncAppState(['regular_high'], false)
    assert.deepEqual(asked, [[unknownId.toString('base64')]])
    assert.equal(store['app-state-sync-version'].regular_high.version, 5)

    ev.emit('creds.update', { myAppStateKeyId: KEY_ID_B64 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(queries.length, 2)
    // no longer blocked: another key share does not re-sync again
    ev.emit('creds.update', { myAppStateKeyId: KEY_ID_B64 })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(queries.length, 2)
})

test('#3289 appPatch retries after 409 by re-syncing, up to 3 attempts', async () => {
    const emptySync = () => syncReply(collectionNode('regular_high', {}))
    const conflict = () => syncReply({
        tag: 'collection',
        attrs: { name: 'regular_high' },
        content: [{ tag: 'error', attrs: { code: '409', text: 'conflict' } }]
    })
    const isUpload = node => !!node.content[0].content[0].content?.length

    let uploads = 0
    const ok = setupChats({
        savedVersion: 5,
        replies: [
            emptySync(),
            node => { uploads++; assert.ok(isUpload(node)); return conflict() },
            emptySync(),
            node => { uploads++; return emptySync() }
        ]
    })
    await ok.sock.chatModify({ mute: 123 }, CHAT)
    assert.equal(uploads, 2)
    assert.equal(ok.store['app-state-sync-version'].regular_high.version, 6)

    uploads = 0
    const stuck = setupChats({
        savedVersion: 5,
        replies: [
            emptySync(), node => { uploads++; return conflict() },
            emptySync(), node => { uploads++; return conflict() },
            emptySync(), node => { uploads++; return conflict() }
        ]
    })
    await assert.rejects(stuck.sock.chatModify({ mute: 123 }, CHAT), /rejected/)
    assert.equal(uploads, 3)
    assert.equal(stuck.store['app-state-sync-version'].regular_high.version, 5)
})

test('#3288 chatModify stars every message of the list in regular_high', async () => {
    const emptySync = () => syncReply(collectionNode('regular_high', {}))
    const uploads = []
    const replies = []
    for (let i = 0; i < 2; i++) {
        replies.push(emptySync())
        replies.push(node => {
            uploads.push(node.content[0].content[0].attrs.name)
            return emptySync()
        })
    }
    const { sock, store } = setupChats({ savedVersion: undefined, replies })
    await sock.chatModify(
        { star: { messages: [{ id: 'A' }, { id: 'B', fromMe: true }], star: true } },
        CHAT
    )
    assert.deepEqual(uploads, ['regular_high', 'regular_high'])
    assert.equal(store['app-state-sync-version'].regular_high.version, 2)
})
