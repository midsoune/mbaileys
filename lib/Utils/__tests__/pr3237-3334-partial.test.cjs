"use strict"
// Partial ports of upstream #3237 (forgetGroupSenderKey device/address-type
// matching, plain ack for ignored chats, labels.edit fields) and #3334
// (deleted-username learning, 5000-entry username memory).
// Run: node --test --test-force-exit lib/Utils/__tests__/pr3237-3334-partial.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const fs = require('fs')
const path = require('path')

const { proto } = require('../../../WAProto')
require('../index')
const { processSyncAction } = require('../chat-utils')
const { makeEventBuffer } = require('../event-buffer')
const { createKnownUsernames, getMessageKeyUsernames, usernameOwner, KNOWN_USERNAMES_MAX } = require('../username')
const { forgetDeviceFromMemory, makeSenderKeyMemoryGate } = require('../../Socket/sender-key-memory')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const GROUP = '120363000000000000@g.us'

// ---- #3237 forgetGroupSenderKey matching ----

test('#3237 forgets only the device that asked, not the user\'s other devices', () => {
    const memory = { '400000000004:2@lid': true, '400000000004:3@lid': true, '400000000005:2@lid': true }
    assert.deepEqual(
        forgetDeviceFromMemory(memory, '400000000004:2@lid', '212600000004@s.whatsapp.net'),
        { '400000000004:3@lid': true, '400000000005:2@lid': true }
    )
})

test('#3237 forgets when the retry comes in the other addressing', () => {
    const memory = { '400000000004:2@lid': true, '400000000005:2@lid': true }
    // retry arrived as PN device 2, memory is keyed by LID
    assert.deepEqual(
        forgetDeviceFromMemory(memory, '212600000004:2@s.whatsapp.net', '400000000004@lid'),
        { '400000000005:2@lid': true }
    )
    // and the reverse: memory keyed by PN, retry arrived as LID
    assert.deepEqual(
        forgetDeviceFromMemory({ '212600000004:2@s.whatsapp.net': true, '212600000005:2@s.whatsapp.net': true },
            '400000000004:2@lid', '212600000004@s.whatsapp.net'),
        { '212600000005:2@s.whatsapp.net': true }
    )
})

test('#3237 keeps a LID that shares its digits with the phone number that asked', () => {
    const memory = { '212600000004:2@lid': true, '212600000004:2@s.whatsapp.net': true }
    assert.deepEqual(
        forgetDeviceFromMemory(memory, '212600000004:2@s.whatsapp.net', '999000000004@lid'),
        { '212600000004:2@lid': true }
    )
})

test('#3237 stays as it is when the device was not in it and a mapping is known', () => {
    const memory = { '400000000005:2@lid': true }
    assert.equal(forgetDeviceFromMemory(memory, '400000000004:2@lid', '212600000004@s.whatsapp.net'), undefined)
})

test('#3237 resets the whole group when the device cannot be matched', () => {
    const memory = { '400000000005:2@lid': true }
    assert.equal(forgetDeviceFromMemory(memory, '400000000004:2@lid', null), null)
    assert.equal(forgetDeviceFromMemory(undefined, '400000000004:2@lid', null), undefined)
})

test('#3237 gate: a forget waits for in-flight group sends, later sends wait for the forget', async () => {
    const gate = makeSenderKeyMemoryGate()
    const order = []
    const release = await gate.enterSend(GROUP)
    const forget = gate.runForget(GROUP, async () => { order.push('forget') })
    const lateSend = gate.enterSend(GROUP).then((releaseLate) => { order.push('late-send'); return releaseLate })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(order, [])
    release()
    const releaseLate = await lateSend
    await forget
    assert.deepEqual(order, ['forget', 'late-send'])
    releaseLate()
})

// ---- #3237 labels.edit fields ----

const runLabelEdit = (labelEditAction) => {
    const ev = new EventEmitter()
    const emitted = []
    ev.on('labels.edit', (label) => emitted.push(label))
    // through the wire format, where unset fields come back as null
    const decoded = proto.SyncActionValue.LabelEditAction.decode(
        proto.SyncActionValue.LabelEditAction.encode(labelEditAction).finish()
    )
    processSyncAction(
        { syncAction: { value: { labelEditAction: decoded }, version: 7 }, index: ['label', 'label123'], operation: proto.SyncdMutation.SyncdOperation.SET },
        ev,
        { id: '15550000001@s.whatsapp.net' },
        undefined,
        silent
    )
    return emitted[0]
}

test('#3237 labels.edit passes on list type, state and order, keeping false/0', () => {
    const { ListType } = proto.SyncActionValue.LabelEditAction
    const label = runLabelEdit({ name: 'VIP', color: 1, type: ListType.CUSTOM, isActive: false, isImmutable: true, orderIndex: 0 })
    assert.equal(label.type, ListType.CUSTOM)
    assert.equal(label.isActive, false)
    assert.equal(label.isImmutable, true)
    assert.equal(label.orderIndex, 0)
})

test('#3237 labels.edit leaves out what the action does not carry', () => {
    const label = runLabelEdit({ name: 'VIP', color: 1 })
    assert.equal(label.type, undefined)
    assert.equal(label.isActive, undefined)
    assert.equal(label.isImmutable, undefined)
    assert.equal(label.orderIndex, undefined)
})

test('#3237 an ignored message gets a plain ack, not a nack', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../Socket/messages-recv.js'), 'utf8')
    const ignored = src.indexOf("'ignored message'")
    assert.ok(ignored > 0)
    const ack = src.slice(ignored, ignored + 400)
    assert.match(ack, /await sendMessageAckOnce\(\)/)
    assert.doesNotMatch(ack, /NACK_REASONS/)
})

// ---- #3334 deleted-username learning ----

test('#3334 a removed username is learned once, then stays quiet', () => {
    const known = createKnownUsernames()
    assert.deepEqual(known.learn([{ id: '400000000004@lid', username: 'john' }]),
        [{ id: '400000000004@lid', username: 'john' }])
    assert.deepEqual(known.learn([{ id: '400000000004@lid', username: 'john' }]), [])
    assert.deepEqual(known.learn([{ id: '400000000004@lid', username: null }]),
        [{ id: '400000000004@lid', username: null }])
    assert.equal(known.get('400000000004@lid'), undefined)
    assert.deepEqual(known.learn([{ id: '400000000004@lid', username: null }]), [])
})

test('#3334 synced contacts seed the memory without replacing a newer username', () => {
    const known = createKnownUsernames()
    known.remember([{ id: '212600000004@s.whatsapp.net', lid: '400000000004@lid', username: 'john' }])
    assert.equal(known.get('400000000004@lid'), 'john')
    // a late sync must not replace what WhatsApp told us since
    known.learn([{ id: '400000000004@lid', username: 'new.name' }])
    known.remember([{ id: '400000000004@lid', username: 'old.name' }])
    assert.equal(known.get('400000000004@lid'), 'new.name')
    // PN-only contacts are not seeded: usernames are LID-keyed
    known.remember([{ id: '212600000005@s.whatsapp.net', username: 'jane' }])
    assert.equal(known.get('212600000005@s.whatsapp.net'), undefined)
})

test('#3334 hosted devices are keyed by the plain user', () => {
    assert.equal(usernameOwner('400000000004:2@hosted.lid'), '400000000004@lid')
    assert.equal(usernameOwner('212600000004:2@hosted'), '212600000004@s.whatsapp.net')
    const known = createKnownUsernames()
    known.learn([{ id: '400000000004:2@hosted.lid', username: 'john' }])
    assert.equal(known.get('400000000004@lid'), 'john')
})

test('#3334 message-key usernames prefer the LID', () => {
    assert.deepEqual(
        getMessageKeyUsernames({
            remoteJid: '212600000004@s.whatsapp.net',
            remoteJidAlt: '400000000004@lid',
            remoteJidUsername: 'john',
            participant: '212600000005@s.whatsapp.net',
            participantAlt: '400000000005@hosted.lid',
            participantUsername: 'jane'
        }),
        [
            { id: '400000000004@lid', username: 'john' },
            { id: '400000000005@hosted.lid', username: 'jane' }
        ]
    )
    assert.deepEqual(getMessageKeyUsernames({ remoteJid: GROUP }), [])
})

test('#3334 username memory is capped at 5000, evicting the oldest', () => {
    assert.equal(KNOWN_USERNAMES_MAX, 5000)
    const known = createKnownUsernames({ max: 3 })
    for (let i = 0; i < 5; i++) {
        known.learn([{ id: `40000000000${i}@lid`, username: `user${i}` }])
    }
    assert.equal(known.size, 3)
    assert.equal(known.get('400000000000@lid'), undefined)
    assert.equal(known.get('400000000004@lid'), 'user4')
    // reading refreshes an entry, so it survives the next eviction
    known.get('400000000002@lid')
    known.learn([{ id: '400000000009@lid', username: 'user9' }])
    assert.equal(known.get('400000000002@lid'), 'user2')
    assert.equal(known.get('400000000003@lid'), undefined)
})

test('#3334 event tap sees buffered events before the listeners do', () => {
    const ev = makeEventBuffer(silent)
    const tapped = []
    const heard = []
    const untap = ev.tap((events) => tapped.push(Object.keys(events)[0]))
    ev.on('contacts.upsert', () => heard.push('contacts.upsert'))
    ev.buffer()
    ev.emit('contacts.upsert', [{ id: '400000000004@lid', username: 'john' }])
    assert.deepEqual(tapped, ['contacts.upsert'])
    assert.deepEqual(heard, [])
    ev.flush()
    assert.deepEqual(heard, ['contacts.upsert'])
    untap()
    ev.emit('contacts.upsert', [{ id: '400000000005@lid', username: 'jane' }])
    assert.deepEqual(tapped, ['contacts.upsert'])
})
