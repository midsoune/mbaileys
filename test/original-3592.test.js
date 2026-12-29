'use strict'
// Original #3592: group send reads the sender-key row once (distribution + encryption share it).
const { test } = require('node:test')
const assert = require('node:assert')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = require('../lib/Utils/auth-utils')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }

test('#3592: encryptGroupMessage reads sender-key once per send', async () => {
    const data = {}
    let senderKeyReads = 0
    const store = {
        get: async (type, ids) => {
            if (type === 'sender-key') senderKeyReads++
            return Object.fromEntries(ids.filter(id => data[type]?.[id] !== undefined).map(id => [id, data[type][id]]))
        },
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
    const args = { group: '120363000000000000@g.us', meId: '5511900000001@s.whatsapp.net', data: Buffer.from('hello') }
    const first = await repo.encryptGroupMessage(args)
    assert.ok(first.ciphertext.length)
    assert.ok(first.senderKeyDistributionMessage.length)
    assert.equal(senderKeyReads, 1)
    const second = await repo.encryptGroupMessage(args)
    assert.ok(second.ciphertext.length)
    assert.equal(senderKeyReads, 2)
})
