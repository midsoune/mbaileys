'use strict'
// Original #3688/#3691: a placeholder claim saved under one address of the
// author (LID) must match the phone's answer naming the other (PN), by alt
// address or by the request ID the answer names (stanzaId); two authors
// sharing one message ID never swap claims. #3688's alt-address cancel of
// the pending phone request sits in the receive handler (same alt fields).
const { test } = require('node:test')
const assert = require('node:assert')
require('../lib/index.js')
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const { stringifyMessageIdentity, messageIdentityWithoutAuthor, messageIdentityById, isSameMessageIdentity } = require('../lib/Utils/message-identity')
const { processMessage } = require('../lib/Utils/process-message')
const { proto } = require('../WAProto')

const group = '120363000000001@g.us'
const annaLid = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '100000000000011@lid', participantAlt: '15550000011@s.whatsapp.net' }
const annaPn = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '15550000011@s.whatsapp.net' }
const benLid = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '100000000000012@lid', participantAlt: '15550000012@s.whatsapp.net' }

test('#3691 isSameMessageIdentity compares alt addresses, undefined when incomparable', () => {
    assert.equal(isSameMessageIdentity(annaLid, annaPn), true)
    assert.equal(isSameMessageIdentity(annaLid, benLid), false)
    assert.equal(isSameMessageIdentity(
        { ...annaLid, participantAlt: undefined }, annaPn), undefined)
    assert.equal(isSameMessageIdentity(annaLid, { ...annaPn, id: 'OTHER' }), false)
    assert.equal(isSameMessageIdentity(annaLid, { ...annaPn, fromMe: true }), false)
})

const claim = (cache, key, extra = {}) => {
    const cacheKey = stringifyMessageIdentity(key)
    cache.set(cacheKey, { key, ...extra })
    for (const index of [messageIdentityWithoutAuthor(key), messageIdentityById(key)]) {
        cache.set(index, [...(cache.get(index) || []), cacheKey])
    }
    return cacheKey
}

const runPdo = async (cache, answerKey, stanzaId = 'REQ1') => {
    const emitted = []
    await processMessage({
        key: { remoteJid: '15559999999@s.whatsapp.net', id: 'PDO1', fromMe: true },
        message: {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
                peerDataOperationRequestResponseMessage: {
                    stanzaId,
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
    }, {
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

test('#3691 answer naming the PN matches the LID claim, duplicate dropped', async () => {
    const cache = new Map()
    claim(cache, annaLid, { requestId: 'REQ-ANNA' })
    const emitted = await runPdo(cache, annaPn, 'REQ-OTHER')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, annaLid.participant)
    assert.equal(emitted[0].key.participantAlt, annaLid.participantAlt)
    const again = await runPdo(cache, annaPn, 'REQ-OTHER')
    assert.equal(again.length, 0)
})

test('#3691 answer matched by requestId when addresses cannot be compared', async () => {
    const cache = new Map()
    claim(cache, { ...annaLid, participantAlt: undefined }, { requestId: 'REQ-ANNA' })
    const emitted = await runPdo(cache, annaPn, 'REQ-ANNA')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, annaLid.participant)
})

test('#3691 incomparable answer with another requestId merges no claim', async () => {
    const cache = new Map()
    const cacheKey = claim(cache, { ...annaLid, participantAlt: undefined }, { requestId: 'REQ-ANNA' })
    const emitted = await runPdo(cache, annaPn, 'REQ-OTHER')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, annaPn.participant)
    assert.equal(cache.get(cacheKey)?.requestId, 'REQ-ANNA')
})

test('#3691 same ID from two authors: answer takes its own claim only', async () => {
    const cache = new Map()
    const annaKey = claim(cache, annaLid, { requestId: 'REQ-ANNA' })
    claim(cache, benLid, { requestId: 'REQ-BEN' })
    const benPn = { remoteJid: group, id: 'SAME-ID', fromMe: false, participant: '15550000012@s.whatsapp.net' }
    const emitted = await runPdo(cache, benPn, 'REQ-OTHER')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].key.participant, benLid.participant)
    assert.equal(cache.get(annaKey)?.requestId, 'REQ-ANNA')
})
