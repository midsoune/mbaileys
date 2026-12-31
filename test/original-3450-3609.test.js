'use strict'
// Original #3609: redistribute a group sender key when its record is missing.
// Original #3450: repeat interrupted pre-key uploads, pause after an unconfirmed one,
// and limit how long a login waits for the pre-key check.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = require('../lib/Utils/auth-utils')
const { getPreKeyUploadWait, MIN_PREKEY_UPLOAD_PAUSE_SECONDS } = require('../lib/Utils/prekey-digest')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const nowSeconds = () => Math.floor(Date.now() / 1000)

const makeRepo = () => {
    const data = {}
    const store = {
        get: async (type, ids) =>
            Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]])),
        set: async (batch) => {
            for (const type in batch) {
                data[type] ??= {}
                for (const id in batch[type]) {
                    if (batch[type][id] === null) delete data[type][id]
                    else data[type][id] = batch[type][id]
                }
            }
        },
        listIds: async function* (type) { yield* Object.keys(data[type] || {}) }
    }
    const repo = makeLibSignalRepository(
        { creds: initAuthCreds(), keys: addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }) },
        undefined, logger
    )
    return { repo, data, store }
}

test('#3609: missing sender-key record forgets holders and flags redistribution once', async () => {
    const { repo, data, store } = makeRepo()
    const group = '120363000000000000@g.us'
    const args = { group, meId: '5511900000001@s.whatsapp.net', data: Buffer.from('hello') }

    const first = await repo.encryptGroupMessage(args)
    assert.equal(first.senderKeyReplaced, undefined)

    // holders of the first key are remembered, then our record is lost
    await store.set({ 'sender-key-memory': { [group]: { '5511900000002@s.whatsapp.net': true } } })
    const [row] = Object.keys(data['sender-key'])
    delete data['sender-key'][row]

    const second = await repo.encryptGroupMessage(args)
    assert.equal(second.senderKeyReplaced, true)
    assert.equal(data['sender-key-memory'][group], undefined)
    assert.notDeepEqual(second.senderKeyDistributionMessage, first.senderKeyDistributionMessage)

    const third = await repo.encryptGroupMessage(args)
    assert.equal(third.senderKeyReplaced, undefined)
})

test('#3609: addressing-mode switch and corrupt record also redistribute', async () => {
    const { repo, data, store } = makeRepo()
    const group = '120363000000000001@g.us'
    await repo.encryptGroupMessage({ group, meId: '5511900000001@s.whatsapp.net', data: Buffer.from('a') })
    await store.set({ 'sender-key-memory': { [group]: { '5511900000002@s.whatsapp.net': true } } })

    // same devices, our other address: no record under the LID name
    const switched = await repo.encryptGroupMessage({ group, meId: '123456789012345@lid', data: Buffer.from('b') })
    assert.equal(switched.senderKeyReplaced, true)
    assert.equal(data['sender-key-memory'][group], undefined)

    // corrupt record: replaced and holders forgotten even without a memory row check
    await store.set({ 'sender-key-memory': { [group]: { '5511900000002@s.whatsapp.net': true } } })
    for (const row of Object.keys(data['sender-key'])) data['sender-key'][row] = Buffer.from('not a record')
    const repaired = await repo.encryptGroupMessage({ group, meId: '123456789012345@lid', data: Buffer.from('c') })
    assert.equal(repaired.senderKeyReplaced, true)
    assert.equal(data['sender-key-memory'][group], undefined)
})

test('#3450: unconfirmed-upload pause waits, grows, caps and ignores a set-back clock', () => {
    const now = nowSeconds()
    assert.equal(getPreKeyUploadWait({}), 0)
    assert.equal(getPreKeyUploadWait({ pendingPreKeyUpload: false }), 0)
    assert.equal(getPreKeyUploadWait({ pendingPreKeyUpload: {} }), 0)
    // just sent: about the full minimum pause remains
    const fresh = getPreKeyUploadWait({ pendingPreKeyUpload: { since: now, sentAt: now } })
    assert.ok(fresh > MIN_PREKEY_UPLOAD_PAUSE_SECONDS - 5 && fresh <= MIN_PREKEY_UPLOAD_PAUSE_SECONDS)
    // pause over
    assert.equal(getPreKeyUploadWait({ pendingPreKeyUpload: { since: now - 601, sentAt: now - 601 } }), 0)
    // unconfirmed for an hour: pause grows to half of that, so ~30min from the last send
    const grown = getPreKeyUploadWait({ pendingPreKeyUpload: { since: now - 3600, sentAt: now } })
    assert.ok(grown > 1700 && grown <= 1800)
    // capped at two hours
    const capped = getPreKeyUploadWait({ pendingPreKeyUpload: { since: now - 100000, sentAt: now } })
    assert.ok(capped > 7100 && capped <= 7200)
    // clock set back after the upload: no absurd wait
    assert.equal(getPreKeyUploadWait({ pendingPreKeyUpload: { since: now + 10000, sentAt: now + 10000 } }), 0)
})

test('#3450: socket wiring — pending mark, sent-before-confirm, busy retry, login cap', () => {
    const socket = read('lib/Socket/socket.js')
    // pending mark set at upload start; legacy unconfirmed keys count as uploaded
    assert.match(socket, /pendingPreKeyUpload: \{\},\s*\n\s*firstUnuploadedPreKeyId: creds\.nextPreKeyId/)
    // keys count as uploaded when sent, with since preserved across unconfirmed batches
    assert.match(socket, /pendingPreKeyUpload: \{ since: \(pendingPreKeyUpload && pendingPreKeyUpload\.since\) \|\| sentAt, sentAt \}/)
    // only the newest upload's confirmation clears the mark
    assert.match(socket, /if \(preKeyUpload === upload\) \{\s*\n\s*clearTimeout\(preKeyCheckTimer\)/)
    assert.match(socket, /pendingPreKeyUpload: false/)
    // only a busy server (429/503) keeps the batch for a retry
    assert.match(socket, /code !== 429 && code !== 503/)
    // login check is capped and goes on in the background; passive iq capped too
    assert.match(socket, /LOGIN_STEP_TIMEOUT_MS = 60_000/)
    assert.match(socket, /promiseTimeout\(LOGIN_STEP_TIMEOUT_MS/)
    assert.match(socket, /atMost\(LOGIN_STEP_TIMEOUT_MS\)/)
    // login check repeats an unconfirmed upload below half a batch, and defers during the pause
    assert.match(socket, /isUploadMissing = !!creds\.pendingPreKeyUpload && preKeyCount < Defaults_1\.INITIAL_PREKEY_COUNT \/ 2/)
    assert.match(socket, /getPreKeyUploadWait\(creds\)/)
    // no later check is started without a connection, and end() clears the timer
    assert.match(socket, /if \(currentConnection\(\) === undefined\) return/)
    assert.match(socket, /clearTimeout\(preKeyCheckTimer\)/)
    // an ended connection's upload is not joinable and sends nothing more
    assert.match(socket, /joinablePreKeyUpload/)
    assert.match(socket, /connection changed or another pre-key upload started/)

    const recv = read('lib/Socket/messages-recv.js')
    assert.match(recv, /getPreKeyUploadWait\(authState\.creds\)/)

    const send = read('lib/Socket/messages-send.js')
    assert.match(send, /senderKeyReplaced \? \{\} : senderKeyMap/)
})
