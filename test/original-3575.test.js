'use strict'
// Original #3575: do not move a session when the socket was destroyed while reads were pending.
const { test } = require('node:test')
const assert = require('node:assert')
const { makeLibSignalRepository } = require('../lib/Signal/libsignal')
const { addTransactionCapability, initAuthCreds } = require('../lib/Utils/auth-utils')
const { Curve, signedKeyPair, generateSignalPubKey } = require('../lib/Utils/crypto')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }

test('#3575: migrateSession stops when shouldStop reports a destroyed socket', async () => {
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
    const identity = Curve.generateKeyPair()
    const signed = signedKeyPair(identity, 1)
    const preKey = Curve.generateKeyPair()
    await repo.injectE2ESession({
        jid: '5511900000001@s.whatsapp.net',
        session: {
            registrationId: 1234,
            identityKey: generateSignalPubKey(identity.public),
            signedPreKey: { keyId: 1, publicKey: generateSignalPubKey(signed.keyPair.public), signature: signed.signature },
            preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) }
        }
    })
    const before = Object.keys(data.session)
    const stopped = await repo.migrateSession(['5511900000001@s.whatsapp.net'], '999000000001@lid', () => true)
    assert.equal(stopped.migrated, 0)
    assert.deepEqual(Object.keys(data.session), before)
    const moved = await repo.migrateSession(['5511900000001@s.whatsapp.net'], '999000000001@lid', () => false)
    assert.equal(moved.migrated, 1)
})
