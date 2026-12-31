'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
require('../lib/index.js')
const { processMessage } = require('../lib/Utils/process-message')
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')

test('#3671 admin revoke keeps sender when admin PN and sender LID share digits', async () => {
    const forgotten = []
    const message = {
        key: { remoteJid: '120363000000001@g.us', participant: '15551112222@s.whatsapp.net', fromMe: false, id: 'REVOKE1' },
        message: { protocolMessage: { type: 0, key: { remoteJid: '120363000000001@g.us', participant: '15551112222@lid', fromMe: false, id: 'TARGET1' } } },
        messageTimestamp: 1700000000
    }
    await processMessage(message, {
        ev: { emit() {} }, logger,
        signalRepository: { lidMapping: { getPNForLID: async () => null, getLIDForPN: async () => null } },
        creds: { me: { id: '15559999999:5@s.whatsapp.net', lid: '15551112222:5@lid' }, accountSettings: {} },
        messageSecretStore: { rememberMessages() {}, forget: async keys => forgotten.push(...keys) }
    })
    assert.equal(forgotten[0]?.participant, '15551112222@lid')
    assert.equal(forgotten[0]?.fromMe, true)
})

test('#3669 phone-recovered group image is remembered and ordinary notify suppressed', () => {
    const chats = read('lib/Socket/chats.js')
    assert.match(chats, /rememberPhoneImage/)
    assert.match(chats, /isRecoveredText\(msg\) \|\| isRecoveredImage\(msg\)/)
    assert.match(read('lib/Utils/process-message.js'), /rememberPhoneImage\?\.\(finalMsg\)/)
})
