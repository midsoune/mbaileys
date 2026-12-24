"use strict"
// Original #3365: status audience lists (purple ring / customlist /
// updateStatusAudience whole-setting + 409 / group status error).
// Run: node --test --test-force-exit lib/Utils/__tests__/status-audience-3365.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
require('../index')
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const JID = '212600000001@s.whatsapp.net'
const SETTING = {
    mode: 'CUSTOM_LIST',
    userJid: [],
    modes: ['CUSTOM_LIST'],
    customLists: [{ listId: 'close_friends', name: 'Close friends', emoji: '💜', isSelected: true, userJid: [JID] }]
}

test('#3365 statusAudience metadata carries list name/emoji (stored-list field names too)', () => {
    const { makeStatusAudienceMetadata } = require('../modern-messages')
    const a = makeStatusAudienceMetadata({ listName: 'Family', listEmoji: '🏠' })
    assert.equal(a.listName, 'Family')
    assert.equal(a.listEmoji, '🏠')
    const b = makeStatusAudienceMetadata({ name: 'Family', emoji: '🏠' })
    assert.equal(b.listName, 'Family')
    assert.equal(b.listEmoji, '🏠')
    assert.equal(a.audienceType, b.audienceType)
})

test('#3365 group status with a custom list throws a clear 400', async () => {
    const { generateWAMessageContent } = require('../messages')
    await assert.rejects(
        generateWAMessageContent({ text: 'hi', groupStatus: true, statusAudience: true }),
        /group statuses do not support custom lists/)
    const { prepareModernMessageContent } = require('../modern-messages')
    assert.throws(
        () => prepareModernMessageContent({ text: 'hi', groupStatus: true, closeFriends: true }),
        /group statuses do not support custom lists/)
})

test('#3365 reading lists: settings.update carries structured statusPrivacy', () => {
    const { processSyncAction } = require('../chat-utils')
    const ev = new EventEmitter()
    const seen = []
    ev.on('settings.update', u => seen.push(['settings.update', u]))
    ev.on('status.privacy', u => seen.push(['status.privacy', u]))
    processSyncAction({
        index: ['status_privacy'],
        operation: 0,
        syncAction: { version: 7, value: { statusPrivacy: {
            mode: 4, userJid: [], modes: [4],
            customLists: [{ listId: 'close_friends', name: 'Close friends', emoji: '💜', isSelected: true, userJid: [JID] }]
        } } }
    }, ev, { id: '212669005128@s.whatsapp.net' }, undefined, silent)
    const settings = seen.find(([e]) => e === 'settings.update')[1]
    assert.equal(settings.statusPrivacy.mode, 'CUSTOM_LIST')
    assert.equal(settings.statusPrivacy.customLists[0].name, 'Close friends')
    assert.deepEqual(seen.find(([e]) => e === 'status.privacy')[1], settings.statusPrivacy)
})

test('#3365 updateStatusAudience: whole-setting validation + 409 on stale expected', async () => {
    const { normalizeStatusAudienceSetting } = require('../../Socket/chats')
    assert.deepEqual(normalizeStatusAudienceSetting(SETTING), SETTING)
    // omitted customLists would delete every list on the phone: refused
    assert.throws(() => normalizeStatusAudienceSetting({ mode: 'CONTACTS' }), /replaces the whole setting/)
    assert.throws(() => normalizeStatusAudienceSetting({ mode: 'NOPE', customLists: [] }), /mode must be one of/)

    const ev = new EventEmitter()
    ev.createBufferedFunction = work => async (...args) => work(...args)
    ev.buffer = () => {}
    ev.flush = () => {}
    const socketPath = require.resolve('../../Socket/socket')
    const chatsPath = require.resolve('../../Socket/chats')
    require.cache[socketPath] = { exports: { makeSocket: () => ({
        ev,
        ws: new EventEmitter(),
        authState: { creds: { me: { id: '212669005128@s.whatsapp.net' } }, keys: { transaction: async w => w(), get: async () => ({}), set: async () => {} } },
        generateMessageTag: () => 'tag',
        sendNode: async () => {},
        query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
        signalRepository: { lidMapping: {} },
        onUnexpectedError: err => { throw err }
    }) } }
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
    assert.equal(typeof sock.updateStatusAudience, 'function')
    // another device changed the lists since `expected` was received
    ev.emit('status.privacy', SETTING)
    const stale = { ...SETTING, customLists: [] }
    await assert.rejects(
        sock.updateStatusAudience(SETTING, { expected: stale }),
        err => err.output?.statusCode === 409 && /changed on another device/.test(err.message))
})
