'use strict'
// Original #3651 linked-device retry, #3659 async listener, #3661 group duplicate, #3664 retry cache failure.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this } }

test('#3651 cached payload stays for another device after a successful retry', () => {
    const { MessageRetryManager } = require('../lib/Utils/message-retry-manager')
    const manager = new MessageRetryManager(logger, 5)
    const jid = '5511999999999@s.whatsapp.net'
    manager.addRecentMessage(jid, 'MSG1', { conversation: 'hi' })
    manager.markRetrySuccess('MSG1', jid)
    assert.equal(manager.getRecentMessage(jid, 'MSG1')?.message?.conversation, 'hi')
    const recv = read('lib/Socket/messages-recv.js')
    assert.match(recv, /normalizeRetryChatJid/)
    assert.match(recv, /key\.remoteJid = normalizeRetryChatJid\(key\.remoteJid\)/)
})

test('#3659 async listener rejection is logged, not unhandled', async () => {
    const { makeEventBuffer } = require('../lib/Utils/event-buffer')
    const errors = []
    const ev = makeEventBuffer({ ...logger, error: (obj, msg) => errors.push(msg) })
    ev.on('messages.upsert', async () => { throw new Error('db gone') })
    ev.emit('messages.upsert', { messages: [], type: 'notify' })
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.deepEqual(errors, ['an async listener failed'])
})

test('#3659 error listener receives async rejection', async () => {
    const { makeEventBuffer } = require('../lib/Utils/event-buffer')
    const ev = makeEventBuffer(logger)
    const seen = []
    ev.on('error', (err) => seen.push(err.message))
    ev.process(async () => { throw new Error('handler gone') })
    ev.emit('messages.upsert', { messages: [], type: 'notify' })
    ev.flush()
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))
    assert.deepEqual(seen, ['handler gone'])
})

test('#3661 phone-recovered group text is remembered and ordinary notify suppressed', () => {
    const chats = read('lib/Socket/chats.js')
    assert.match(chats, /rememberPhoneText/)
    assert.match(chats, /type === 'notify' && \(isRecoveredText\(msg\) \|\| isRecoveredImage\(msg\)\)/)
    assert.match(read('lib/Utils/process-message.js'), /rememberPhoneText\?\.\(finalMsg\)/)
})

test('#3664 retry receipt survives cache/pre-key failure, resend count save is strict', () => {
    const recv = read('lib/Socket/messages-recv.js')
    assert.match(recv, /const readRetryCount/)
    assert.match(recv, /failed to prepare the pre-key, sending the retry receipt without keys/)
    assert.doesNotMatch(recv, /if \(!prepared\) throw err/)
    assert.match(recv, /await msgRetryCache\.set\(key, newValue\)/)
    assert.match(recv, /failed to save the resend count, not resending/)
})
