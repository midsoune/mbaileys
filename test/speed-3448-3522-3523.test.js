'use strict'
// Original speed PRs: #3448 watched CB: attributes, #3522 reconnect at once after a stable connection,
// #3523 pre-key digest only lists keys for 24h after a full match
const { test } = require('node:test')
const assert = require('node:assert')
const { createHash } = require('crypto')
require('../lib/index.js')
const { AbstractSocketClient, getWatchedAttributes } = require('../lib/Socket/Client/types')
const clientTypes = require('../lib/Socket/Client/types')
const { defaultReconnectPolicy } = require('../lib/Utils/reconnect')
const { makePreKeyDigestCheck } = require('../lib/Utils/prekey-digest')
const { initAuthCreds } = require('../lib/Utils/auth-utils')
const { Curve } = require('../lib/Utils/crypto')
const { encodeBigEndian } = require('../lib/Utils/generics')
const { getNextPreKeys, xmppSignedPreKey } = require('../lib/Utils/signal')

class IdleSocketClient extends AbstractSocketClient {
    get isOpen() { return false }
    get isClosed() { return true }
    connect() {}
    close() {}
    send() { return false }
}
const idleWs = () => new IdleSocketClient(new URL('wss://localhost'), {})

// ---------- #3448 ----------
test('#3448: CB: listeners note the attribute they look at, by tag', () => {
    const ws = idleWs()
    ws.on('CB:iq-speed,type:set', () => {})
    ws.once('CB:iq-speed,,pair', () => {})
    ws.prependListener('CB:message-speed,from', () => {})
    ws.addListener('CB:iq-speed,type:get', () => {})
    ws.on('CB:plain-speed', () => {})
    ws.on('frame', () => {})
    assert.deepEqual(getWatchedAttributes('iq-speed'), new Set(['type', '']))
    assert.deepEqual(getWatchedAttributes('message-speed'), new Set(['from']))
    assert.deepEqual(getWatchedAttributes('plain-speed'), new Set())
    assert.deepEqual(getWatchedAttributes('never-seen-speed'), new Set())
    // a tag with a comma: a listener name doesn't tell where it ends, so every name is made
    assert.equal(getWatchedAttributes('a,b'), undefined)
    assert.equal(clientTypes.isEveryNameWatched, false)
})

// ---------- #3522 ----------
test('#3522: first retry after a stable lost connection does not wait', () => {
    const base = { initiatedBy: 'transport', attempt: 1, isLoggedIn: true }
    for (const statusCode of [408, 428]) {
        assert.ok(defaultReconnectPolicy({ ...base, statusCode, openForMs: 10_000 }) < 250)
        assert.ok(defaultReconnectPolicy({ ...base, statusCode, openForMs: 9_999 }) >= 1000)
        assert.ok(defaultReconnectPolicy({ ...base, statusCode }) >= 1000)
        assert.ok(defaultReconnectPolicy({ ...base, statusCode, attempt: 2, openForMs: 60_000 }) >= 2000)
    }
    // any other error still waits, however long the connection was open
    for (const statusCode of [undefined, 500, 503]) {
        assert.ok(defaultReconnectPolicy({ ...base, statusCode, openForMs: 60_000 }) >= 1000)
    }
    assert.equal(defaultReconnectPolicy({ ...base, statusCode: 515 }), 0)
    assert.equal(defaultReconnectPolicy({ ...base, statusCode: 401, openForMs: 60_000 }), false)
    assert.equal(defaultReconnectPolicy({ ...base, statusCode: 428, initiatedBy: 'local', openForMs: 60_000 }), false)
    assert.equal(defaultReconnectPolicy({ ...base, statusCode: 428, isLoggedIn: false, openForMs: 60_000 }), false)
    // exponential backoff capped at 30s (+ jitter)
    const delay = defaultReconnectPolicy({ ...base, statusCode: 428, attempt: 20 })
    assert.ok(delay >= 30_000 && delay < 30_250)
})

// ---------- #3523 ----------
const digestSetup = () => {
    const creds = initAuthCreds()
    const preKeys = { 1: Curve.generateKeyPair(), 2: Curve.generateKeyPair(), 3: Curve.generateKeyPair() }
    let reads = 0
    let repairs = 0
    const keys = {
        get: async (_type, ids) => {
            reads++
            return Object.fromEntries(ids.flatMap(id => (preKeys[id] ? [[id, preKeys[id]]] : [])))
        },
        listIds: async function* () { yield* Object.keys(preKeys) }
    }
    const digestNode = (ids = [1, 2, 3]) => {
        const hash = createHash('sha1')
            .update(creds.signedIdentityKey.public)
            .update(creds.signedPreKey.keyPair.public)
            .update(creds.signedPreKey.signature)
        for (const id of ids) hash.update(preKeys[id].public)
        return {
            tag: 'iq',
            attrs: {},
            content: [{
                tag: 'digest',
                attrs: {},
                content: [
                    { tag: 'registration', attrs: {}, content: encodeBigEndian(creds.registrationId) },
                    { tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
                    xmppSignedPreKey(creds.signedPreKey),
                    { tag: 'list', attrs: {}, content: ids.map(id => ({ tag: 'id', attrs: {}, content: encodeBigEndian(id, 3) })) },
                    { tag: 'hash', attrs: {}, content: hash.digest() }
                ]
            }]
        }
    }
    const login = async (node = digestNode()) => {
        reads = 0
        const check = makePreKeyDigestCheck({
            creds,
            saveCreds: update => Object.assign(creds, update),
            keys,
            logger: { debug() {}, warn() {}, info() {}, error() {} },
            query: async () => node,
            repairPreKeys: async isStillNeeded => { if (isStillNeeded()) repairs++ },
            getConnection: () => 1
        })
        await check()
        return { reads, repairs }
    }
    return { creds, preKeys, keys, digestNode, login }
}

test('#3523: after a full match, logins only list the keys for 24 hours', async () => {
    const { creds, login } = digestSetup()
    assert.deepEqual(await login(), { reads: 1, repairs: 0 })
    assert.equal(creds.lastPreKeyMatch.newestPreKeyId, 3)
    assert.equal(creds.lastPreKeyMatch.signedPreKeyId, 1)
    // still fresh: no key is read
    assert.deepEqual(await login(), { reads: 0, repairs: 0 })
    // older than 24h: full comparison again, and the match is saved anew
    creds.lastPreKeyMatch.timestamp -= 24 * 60 * 60
    assert.deepEqual(await login(), { reads: 1, repairs: 0 })
    assert.deepEqual(await login(), { reads: 0, repairs: 0 })
})

test('#3523: a listed key that is gone locally still repairs', async () => {
    const { creds, preKeys, digestNode, login } = digestSetup()
    await login()
    const node = digestNode()
    delete preKeys[3]
    const result = await login(node)
    assert.equal(result.repairs, 1)
    assert.ok(creds.lastPreKeyMatch)
})

test('#3523: allocating new pre-keys clears the saved match', async () => {
    const { creds, login } = digestSetup()
    await login()
    assert.ok(creds.lastPreKeyMatch)
    const stored = {}
    const keys = {
        get: async (_type, ids) => Object.fromEntries(ids.flatMap(id => (stored[id] ? [[id, stored[id]]] : []))),
        set: async data => Object.assign(stored, data['pre-key'])
    }
    const { update } = await getNextPreKeys({ creds, keys }, 5)
    Object.assign(creds, update)
    assert.equal(creds.lastPreKeyMatch, undefined)
    assert.deepEqual(await login(), { reads: 1, repairs: 0 })
})

// last: this flips the process-wide flag for good
test('#3448: too many watched names gives up and watches every name', () => {
    const ws = idleWs()
    for (let i = 0; i <= 1_000; i++) ws.on(`CB:many-speed-${i},x`, () => {})
    assert.equal(clientTypes.isEveryNameWatched, true)
    assert.equal(getWatchedAttributes('iq-speed'), undefined)
})
