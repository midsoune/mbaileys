'use strict'
// key.fromThis: fromMe AND sender device == this device (creds.me device part).
const { test } = require('node:test')
const assert = require('node:assert')

require('../lib/index.js') // real entry: avoids partial circular captures
const { isFromThisDevice, markFromThis, processMessage } = require('../lib/Utils/process-message')

const me = { id: '212669005128:34@s.whatsapp.net', lid: '259631444144377:34@lid' }
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }

test('fromThis: fromMe from same device 34 -> true', () => {
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34 }, me), true)
})

test('fromThis: fromMe from phone (0/undefined) or other device 35 -> false', () => {
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 0 }, me), false)
    assert.strictEqual(isFromThisDevice({ fromMe: true }, me), false)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 35 }, me), false)
})

test('fromThis: not fromMe with same device number -> false', () => {
    assert.strictEqual(isFromThisDevice({ fromMe: false, deviceId: 34 }, me), false)
    assert.strictEqual(isFromThisDevice({ deviceId: 34 }, me), false)
    assert.strictEqual(isFromThisDevice({ fromMe: false }, me), false)
})

test('fromThis: LID form of me carries the device', () => {
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34 }, { lid: '259631444144377:34@lid' }), true)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34 }, { id: '212669005128@s.whatsapp.net', lid: '259631444144377:34@lid' }), true)
})

test('fromThis: primary phone session (no suffix) matches missing deviceId only when fromMe', () => {
    const phoneMe = { id: '212669005128@s.whatsapp.net' }
    assert.strictEqual(isFromThisDevice({ fromMe: true }, phoneMe), true)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 0 }, phoneMe), true)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34 }, phoneMe), false)
    assert.strictEqual(isFromThisDevice({ fromMe: false }, phoneMe), false)
})

test('fromThis: markFromThis stamps the key in place', () => {
    const message = { key: { id: 'm1', remoteJid: '123@s.whatsapp.net', fromMe: true, deviceId: 34 } }
    assert.strictEqual(markFromThis(message, me), message)
    assert.strictEqual(message.key.fromThis, true)
})

test('fromThis: processMessage stamps key.fromThis before processing', async () => {
    const message = {
        key: { id: 'm2', remoteJid: '123@s.whatsapp.net', fromMe: true, deviceId: 34 },
        message: { conversation: 'hi' },
        messageTimestamp: 1700000000
    }
    await processMessage(message, {
        ev: { emit() {} },
        logger,
        signalRepository: { lidMapping: { getPNForLID: async () => null } },
        creds: { me, accountSettings: {} }
    })
    assert.strictEqual(message.key.fromThis, true)
})

test('fromThis: author identity is kind-aware (LID vs meLid, PN vs meId)', () => {
    const group = '120363403504953531@g.us'
    // PN author matching me.id on this device
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '212669005128:34@s.whatsapp.net' }, me), true)
    // LID author matching me.lid on this device (uniform device extraction)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '259631444144377:34@lid' }, me), true)
    // someone else's LID on device 34 is not this device, even if fromMe is wrongly set
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '111222333444555:34@lid' }, me), false)
    // LID whose digits equal my phone number still is not me (kind mismatch)
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '212669005128:34@lid' }, me), false)
    // PN author matching, but LID alt pointing at someone else: no true
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '212669005128:34@s.whatsapp.net', participantAlt: '111222333444555:34@lid' }, me), false)
    // both forms matching
    assert.strictEqual(isFromThisDevice({ fromMe: true, deviceId: 34, remoteJid: group, participant: '212669005128:34@s.whatsapp.net', participantAlt: '259631444144377:34@lid' }, me), true)
})

test('fromThis: edit envelope device is not copied onto the original key', async () => {
    const emitted = []
    const message = {
        key: { id: 'edit1', remoteJid: '123@s.whatsapp.net', fromMe: true, deviceId: 34 },
        message: {
            protocolMessage: {
                type: 14, // MESSAGE_EDIT
                key: { id: 'orig1', remoteJid: '123@s.whatsapp.net', fromMe: true },
                editedMessage: { conversation: 'new' }
            }
        },
        messageTimestamp: 1700000000
    }
    await processMessage(message, {
        ev: { emit: (event, data) => emitted.push([event, data]) },
        logger,
        signalRepository: { lidMapping: { getPNForLID: async () => null } },
        creds: { me, accountSettings: {} }
    })
    // envelope itself was from this device...
    assert.strictEqual(message.key.fromThis, true)
    // ...but the original message key in messages.update must not inherit it
    const update = emitted.find(([event]) => event === 'messages.update')
    assert.ok(update, 'messages.update emitted')
    assert.strictEqual(update[1][0].key.id, 'orig1')
    assert.strictEqual(update[1][0].key.fromThis, false)
})
