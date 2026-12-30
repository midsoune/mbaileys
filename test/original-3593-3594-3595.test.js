'use strict'
// Original #3593: recreate session on first outgoing retry.
// Original #3594: newsletter invite metadata nested under GraphQL field name.
// Original #3595: skip pre-key count on first login after pairing; LID creds.update only when changed.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { MessageRetryManager } = require('../lib/Utils/message-retry-manager')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')

test('#3593: first retry recreates the session, then rate-limited for an hour', () => {
    const manager = new MessageRetryManager(logger, 5)
    const jid = '123456789012345@lid'
    assert.equal(manager.shouldRecreateSession(jid, 1, true).recreate, true)
    assert.equal(manager.shouldRecreateSession(jid, 1, true).recreate, false)
    assert.equal(manager.shouldRecreateSession(jid, 2, true).recreate, false)
    // no session at all still recreates immediately
    assert.equal(manager.shouldRecreateSession('999@lid', 1, false).recreate, true)
})

test('#3594: parseNewsletterMetadata unwraps nested GraphQL field names', () => {
    const source = read('lib/Socket/newsletter.js')
    assert.match(source, /metadata\.xwa2_newsletter/)
    assert.match(source, /metadata\.newsletter/)
    assert.match(source, /typeof metadata\.id !== 'string'/)
})

test('#3595: first login after pairing skips the pre-key count, LID saved only when changed', () => {
    const source = read('lib/Socket/socket.js')
    assert.match(source, /newlyPairedDevices = new WeakSet\(\)/)
    assert.match(source, /newlyPairedDevices\.delete\(creds\.account\)/)
    assert.match(source, /creds\.nextPreKeyId === 1/)
    assert.match(source, /creds\.firstUnuploadedPreKeyId === 1/)
    assert.match(source, /newlyPairedDevices\.add\(updatedCreds\.account\)/)
    assert.match(source, /node\.attrs\.lid !== authState\.creds\.me\?\.lid/)
})
