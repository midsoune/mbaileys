'use strict'
// Original #3561 listener errors, #3562 failed copy, #3563 group part read, #3567 PN/LID digits
const { test } = require('node:test')
const assert = require('node:assert')
require('../lib/index.js')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { decryptMessageNode, MISSING_KEYS_ERROR_TEXT, NO_MESSAGE_FOUND_ERROR_TEXT } = require('../lib/Utils/decode-wa-message')
const { hasContent, KEY_FIELDS } = require('../lib/Utils/message-fields')
const { flushEvents } = require('../lib/Utils/flush-events')
const { areJidsSameAccount, jidAddressKind } = require('../lib/WABinary')
const { proto } = require('../WAProto')
const logger = { debug() {}, info() {}, warn() {}, trace() {}, error() {} }
const GROUP = '120363000000000001@g.us'
const CIPHERTEXT = proto.WebMessageInfo.StubType.CIPHERTEXT

test('#3561: a throwing listener does not keep the event from the others', () => {
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.on('chats.update', () => { throw new Error('boom') })
    ev.on('chats.update', () => seen.push('second'))
    let once = 0
    ev.once('chats.update', () => { once++; throw new Error('once boom') })
    assert.throws(() => ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }]), /boom/)
    assert.deepEqual(seen, ['second'])
    assert.throws(() => ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }]), /boom/)
    assert.equal(once, 1)
    assert.equal(seen.length, 2)
})

test('#3561: flushEvents logs instead of throwing', () => {
    const errors = []
    flushEvents({ flush() { throw new Error('x') } }, { error: (o, m) => errors.push(m) })
    assert.deepEqual(errors, ['a listener failed on held events'])
})

test('#3562: failed copy does not replace the readable held message', () => {
    const ev = makeEventBuffer(logger)
    const out = []
    ev.on('messages.upsert', ({ messages }) => out.push(...messages))
    const key = { id: 'ONE', remoteJid: GROUP, participant: '123456@lid', fromMe: false }
    ev.buffer()
    ev.emit('messages.upsert', { type: 'append', messages: [{ key, message: { conversation: 'first' }, messageTimestamp: 100 }] })
    ev.emit('messages.upsert', { type: 'append', messages: [{ key, messageStubType: CIPHERTEXT, messageStubParameters: ['bad mac'], message: { senderKeyDistributionMessage: { groupId: GROUP } } }] })
    ev.flush()
    assert.equal(out.length, 1)
    assert.equal(out[0].message.conversation, 'first')
    assert.equal(out[0].messageStubType, undefined)
})

test('#3562: placeholder and other participant copies still replace', () => {
    for (const copy of [
        { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT] },
        { key: { id: 'ONE', remoteJid: GROUP, participant: '987654@lid', fromMe: false }, messageStubParameters: ['bad mac'] }
    ]) {
        const ev = makeEventBuffer(logger)
        const out = []
        ev.on('messages.upsert', ({ messages }) => out.push(...messages))
        const key = { id: 'ONE', remoteJid: GROUP, participant: '123456@lid', fromMe: false }
        ev.buffer()
        ev.emit('messages.upsert', { type: 'append', messages: [{ key, message: { conversation: 'first' } }] })
        ev.emit('messages.upsert', { type: 'append', messages: [{ key, messageStubType: CIPHERTEXT, ...copy }] })
        ev.flush()
        assert.equal(out[0].messageStubType, CIPHERTEXT)
    }
})

test('#3563: group part read + missing-keys part is complete; bad mac is not', async () => {
    const read = async (parts) => {
        const open = async (i) => {
            const r = parts[i][1]
            if (typeof r === 'string') throw new Error(r)
            const buf = proto.Message.encode(r).finish()
            return Buffer.concat([Buffer.from(buf), Buffer.from([1])])
        }
        const repo = {
            lidMapping: { getLIDForPN: async () => null, getPNForLID: async () => null },
            decryptMessage: ({ ciphertext }) => open(ciphertext[0]),
            decryptGroupMessage: ({ msg }) => open(msg[0]),
            processSenderKeyDistributionMessage: async () => {}
        }
        const stanza = { tag: 'message', attrs: { t: '1700000000', id: 'P', from: GROUP, participant: '222222@lid', type: 'text' },
            content: parts.map(([type], i) => ({ tag: 'enc', attrs: { v: '2', type }, content: Buffer.from([i]) })) }
        const { fullMessage, decrypt } = decryptMessageNode(stanza, '111111@s.whatsapp.net', '911111@lid', repo, logger)
        await decrypt()
        return fullMessage
    }
    const ok = await read([['msg', MISSING_KEYS_ERROR_TEXT], ['skmsg', { conversation: 'hello' }]])
    assert.equal(ok.message.conversation, 'hello')
    assert.equal(ok.messageStubType, undefined)
    const bad = await read([['msg', 'bad mac'], ['skmsg', { conversation: 'hello' }]])
    assert.equal(bad.messageStubType, CIPHERTEXT)
    const keyOnly = await read([['msg', MISSING_KEYS_ERROR_TEXT], ['skmsg', { senderKeyDistributionMessage: { groupId: GROUP } }]])
    assert.equal(keyOnly.messageStubType, CIPHERTEXT)
})

test('#3567: PN and LID with same digits are different accounts, hosted shares namespace', () => {
    assert.equal(areJidsSameAccount('11111@lid', '11111@s.whatsapp.net'), false)
    assert.equal(areJidsSameAccount('11111:99@hosted.lid', '11111@lid'), true)
    assert.equal(jidAddressKind('11111:99@hosted'), 'pn')
    assert.equal(hasContent({ senderKeyDistributionMessage: {} }), false)
    assert.equal(hasContent({ conversation: 'x' }), true)
    assert.ok(KEY_FIELDS.includes('messageContextInfo'))
})
