'use strict'
// Original #3684-#3686: retry/placeholder/event state keyed by the full
// message identity (chat, ID, fromMe, participant), not by ID alone.
const { test } = require('node:test')
const assert = require('node:assert')
require('../lib/index.js')
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const { stringifyMessageIdentity, messageIdentityWithoutAuthor } = require('../lib/Utils/message-identity')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { MessageRetryManager } = require('../lib/Utils/message-retry-manager')
const { processMessage } = require('../lib/Utils/process-message')
const { proto } = require('../WAProto')

const group = '120363000000001@g.us'
const key = (participant, extra = {}) => ({ remoteJid: group, id: 'SAME-ID', fromMe: false, participant, ...extra })

test('#3684 identity separates participant/chat/fromMe, merges devices', () => {
    assert.notEqual(stringifyMessageIdentity(key('111@s.whatsapp.net')), stringifyMessageIdentity(key('222@s.whatsapp.net')))
    assert.notEqual(stringifyMessageIdentity(key('111@s.whatsapp.net')), stringifyMessageIdentity(key('111@s.whatsapp.net', { fromMe: true })))
    assert.notEqual(stringifyMessageIdentity(key('111@s.whatsapp.net')), stringifyMessageIdentity({ ...key('111@s.whatsapp.net'), remoteJid: '120363000000002@g.us' }))
    assert.equal(stringifyMessageIdentity(key('111:2@s.whatsapp.net')), stringifyMessageIdentity(key('111:7@s.whatsapp.net')))
    assert.equal(messageIdentityWithoutAuthor(key('111@s.whatsapp.net')), messageIdentityWithoutAuthor(key('222@s.whatsapp.net')))
})

test('#3684 event buffer keeps same ID from two participants apart', () => {
    const ev = makeEventBuffer(logger)
    const received = []
    ev.on('messages.upsert', data => received.push(...data.messages))
    ev.buffer()
    ev.emit('messages.upsert', { type: 'notify', messages: [{ key: key('111@s.whatsapp.net'), message: { conversation: 'first' } }] })
    ev.emit('messages.upsert', { type: 'notify', messages: [{ key: key('222@s.whatsapp.net'), message: { conversation: 'second' } }] })
    ev.emit('messages.delete', { keys: [key('222@s.whatsapp.net')] })
    ev.flush()
    ev.destroy?.()
    assert.deepEqual(received.map(m => m.message.conversation), ['first'])
})

test('#3685 retry counters and phone requests are per identity', async () => {
    const manager = new MessageRetryManager(logger, 5)
    const a = key('111@s.whatsapp.net')
    const b = key('222@s.whatsapp.net')
    assert.equal(manager.incrementRetryCount(a), 1)
    assert.equal(manager.incrementRetryCount(a), 2)
    assert.equal(manager.getRetryCount(b), 0)
    assert.equal(manager.incrementRetryCount(b), 1)
    manager.restoreRetryCount(b, 4)
    assert.equal(manager.getRetryCount(a), 2)
    assert.equal(manager.getRetryCount(b), 4)
    const fired = []
    manager.schedulePhoneRequest(a, () => fired.push('a'), 5)
    manager.schedulePhoneRequest(b, () => fired.push('b'), 5)
    manager.cancelPendingPhoneRequest(a)
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(fired, ['b'])
    manager.clear()
})

test('#3685 same ID sent to two chats: bare-ID removal drops neither', () => {
    const manager = new MessageRetryManager(logger, 5)
    manager.addRecentMessage('111@s.whatsapp.net', 'SAME-ID', { conversation: 'one' })
    manager.addRecentMessage('222@s.whatsapp.net', 'SAME-ID', { conversation: 'two' })
    manager.removeRecentMessage('SAME-ID')
    assert.equal(manager.getRecentMessage('111@s.whatsapp.net', 'SAME-ID')?.message.conversation, 'one')
    assert.equal(manager.getRecentMessage('222@s.whatsapp.net', 'SAME-ID')?.message.conversation, 'two')
    manager.deleteRecentMessage('111@s.whatsapp.net', 'SAME-ID')
    manager.removeRecentMessage('SAME-ID')
    assert.equal(manager.getRecentMessage('222@s.whatsapp.net', 'SAME-ID'), undefined)
    manager.clear()
})

const pdoAnswer = (answerKey) => ({
    key: { remoteJid: '15559999999@s.whatsapp.net', id: 'PDO1', fromMe: true },
    message: {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
            peerDataOperationRequestResponseMessage: {
                stanzaId: 'REQ1',
                peerDataOperationResult: [{
                    placeholderMessageResendResponse: {
                        webMessageInfoBytes: proto.WebMessageInfo.encode({
                            key: answerKey,
                            message: { conversation: 'resent' },
                            messageTimestamp: 1700000000
                        }).finish()
                    }
                }]
            }
        }
    },
    messageTimestamp: 1700000000
})

const runPdo = async (cache, answerKey) => {
    const emitted = []
    await processMessage(pdoAnswer(answerKey), {
        ev: { emit: (name, data) => { if (name === 'messages.upsert') emitted.push(...data.messages) } },
        logger,
        creds: { me: { id: '15559999999:5@s.whatsapp.net', lid: '15558888888:5@lid' }, accountSettings: {} },
        placeholderResendCache: {
            get: async k => cache.get(k),
            set: async (k, v) => cache.set(k, v),
            del: async k => cache.delete(k)
        },
        messageSecretStore: { rememberMessages() {} }
    })
    return emitted
}

test('#3686 placeholder answer without participant uses the single waiting request, once', async () => {
    const cache = new Map()
    const full = stringifyMessageIdentity(key('111@s.whatsapp.net'))
    cache.set(full, { key: key('111@s.whatsapp.net') })
    cache.set(messageIdentityWithoutAuthor(key('111@s.whatsapp.net')), [full])
    const answerKey = { remoteJid: group, id: 'SAME-ID', fromMe: false }
    const emitted = await runPdo(cache, answerKey)
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, '111@s.whatsapp.net')
    const again = await runPdo(cache, answerKey)
    assert.equal(again.length, 0)
})

test('#3686 placeholder answer without participant and two candidates merges no metadata', async () => {
    const cache = new Map()
    for (const participant of ['111@s.whatsapp.net', '222@s.whatsapp.net']) {
        const full = stringifyMessageIdentity(key(participant))
        cache.set(full, { key: key(participant) })
    }
    cache.set(messageIdentityWithoutAuthor(key('111@s.whatsapp.net')), [
        stringifyMessageIdentity(key('111@s.whatsapp.net')),
        stringifyMessageIdentity(key('222@s.whatsapp.net'))
    ])
    const emitted = await runPdo(cache, { remoteJid: group, id: 'SAME-ID', fromMe: false })
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, undefined)
})
