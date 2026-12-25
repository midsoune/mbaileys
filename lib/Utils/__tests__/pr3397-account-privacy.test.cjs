"use strict"
// Original #3397 (useful parts): pre-key bundle repair, loginFailure,
// privacy exceptions, number/LID change events, default-timer wipe fix.
// Run: node --test --test-force-exit lib/Utils/__tests__/pr3397-account-privacy.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { Boom } = require('@hapi/boom')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const { parseLoginFailure } = require('../login-failure')
const { makePreKeyDigestCheck, reserveRepairPreKeyIds } = require('../prekey-digest')
const {
    buildPrivacyExceptionsQuery, parsePrivacyExceptions, readPrivacyExceptionChanges,
    buildPrivacyExceptionsUpdate, applyPrivacyExceptionChanges
} = require('../privacy-exceptions')
const { parseNumberChange, parseDisappearingMode, withDisappearingMode, makeAddressChangeFilter } = require('../account-notifications')
const { getNextPreKeys } = require('../signal')
const { initAuthCreds } = require('../auth-utils')
const { encodeBigEndian } = require('../generics')

// ---------- loginFailure ----------
test('#3397 loginFailure: kinds, ban expiry, notice fields', () => {
    assert.deepEqual(parseLoginFailure({ attrs: { reason: '401' } }), { kind: 'logged-out', reason: 401 })
    assert.equal(parseLoginFailure({ attrs: { reason: '403' } }).kind, 'locked')
    assert.equal(parseLoginFailure({ attrs: { reason: '406' } }).kind, 'banned')
    assert.equal(parseLoginFailure({ attrs: { reason: '405' } }).kind, 'client-outdated')
    assert.equal(parseLoginFailure({ attrs: { reason: '409' } }).kind, 'bad-client')
    assert.equal(parseLoginFailure({ attrs: { reason: '999' } }).kind, 'unknown')
    assert.deepEqual(parseLoginFailure({ attrs: {} }), { kind: 'server-error', reason: 500 })
    const before = Date.now()
    const ban = parseLoginFailure({ attrs: {
        reason: '402', expire: '3600', code: 'spam', message: 'banned', url: 'https://example.com',
        logout_message_header: 'Title', logout_message_subtext: 'Text'
    } })
    assert.equal(ban.kind, 'temporarily-banned')
    assert.equal(ban.code, 'spam')
    assert.ok(ban.expiresAt.getTime() >= before + 3600_000 && ban.expiresAt.getTime() <= Date.now() + 3600_000)
    assert.equal(ban.noticeTitle, 'Title')
    assert.equal(ban.noticeText, 'Text')
    // expire only counts for a temporary ban, and absurd values are dropped
    assert.equal(parseLoginFailure({ attrs: { reason: '401', expire: '3600' } }).expiresAt, undefined)
    assert.equal(parseLoginFailure({ attrs: { reason: '402', expire: '99999999999' } }).expiresAt, undefined)
})

// ---------- pre-key digest ----------
const digestReply = (creds, preKeys, overrides = {}) => {
    const ids = Object.keys(preKeys).map(Number)
    const hash = overrides.hash ?? (() => {
        const h = crypto.createHash('sha1')
            .update(creds.signedIdentityKey.public)
            .update(creds.signedPreKey.keyPair.public)
            .update(creds.signedPreKey.signature)
        for (const id of [...ids].sort((a, b) => a - b)) h.update(preKeys[id].public)
        return h.digest()
    })()
    const node = (tag, content) => ({ tag, attrs: {}, content })
    return { tag: 'iq', attrs: {}, content: [node('digest', [
        node('registration', encodeBigEndian(overrides.registrationId ?? creds.registrationId, 4)),
        node('identity', overrides.identity ?? creds.signedIdentityKey.public),
        node('skey', [
            node('id', encodeBigEndian(overrides.signedPreKeyId ?? creds.signedPreKey.keyId, 3)),
            node('value', creds.signedPreKey.keyPair.public),
            node('signature', creds.signedPreKey.signature)
        ]),
        node('list', (overrides.preKeyIds ?? ids).map(id => node('id', encodeBigEndian(id, 3)))),
        node('hash', hash)
    ])] }
}

const digestSetup = (replyOrFn) => {
    const creds = initAuthCreds()
    const preKeys = { 1: { public: Buffer.alloc(32, 1), private: Buffer.alloc(32) }, 2: { public: Buffer.alloc(32, 2), private: Buffer.alloc(32) } }
    const state = { queries: 0, repairs: 0, connection: 1 }
    const check = makePreKeyDigestCheck({
        creds,
        keys: { get: async (type, ids) => Object.fromEntries(ids.filter(id => preKeys[id]).map(id => [id, preKeys[id]])) },
        logger: silent,
        query: async () => {
            state.queries++
            return typeof replyOrFn === 'function' ? replyOrFn(creds, preKeys, state) : replyOrFn
        },
        repairPreKeys: async (isStillNeeded) => { if (isStillNeeded()) state.repairs++ },
        getConnection: () => state.connection
    })
    return { creds, preKeys, state, check }
}

test('#3397 digest: matching bundle needs no repair', async () => {
    const { state, check } = digestSetup((creds, preKeys) => digestReply(creds, preKeys))
    await check()
    assert.equal(state.queries, 1)
    assert.equal(state.repairs, 0)
})

test('#3397 digest: mismatch twice repairs once; once is not enough', async () => {
    const bad = (creds, preKeys) => digestReply(creds, preKeys, { registrationId: creds.registrationId + 1 })
    const a = digestSetup(bad)
    await a.check()
    assert.equal(a.state.queries, 2)
    assert.equal(a.state.repairs, 1)

    // second read matches (a listed key was used up during the first)
    const b = digestSetup((creds, preKeys, state) => state.queries === 1 ? bad(creds, preKeys) : digestReply(creds, preKeys))
    await b.check()
    assert.equal(b.state.repairs, 0)
})

test('#3397 digest: not-found repairs immediately, malformed never repairs', async () => {
    const a = digestSetup(() => { throw new Boom('not found', { statusCode: 404, data: 404 }) })
    await a.check()
    assert.equal(a.state.queries, 1)
    assert.equal(a.state.repairs, 1)

    const b = digestSetup({ tag: 'iq', attrs: {}, content: [] })
    await assert.rejects(b.check(), /no digest node/)
    assert.equal(b.state.repairs, 0)

    const c = digestSetup((creds, preKeys) => digestReply(creds, preKeys, { hash: Buffer.alloc(32) }))
    await c.check() // post-quantum hash: unsupported, no repair
    assert.equal(c.state.repairs, 0)
})

test('#3397 digest: cooldown and stale connection stop the repair', async () => {
    const bad = (creds, preKeys) => digestReply(creds, preKeys, { identity: Buffer.alloc(32, 9) })
    const a = digestSetup(bad)
    a.creds.lastPreKeyRepairTimestamp = Math.floor(Date.now() / 1000)
    await a.check()
    assert.equal(a.state.repairs, 0)

    const b = digestSetup((creds, preKeys, state) => { state.connection = 2; return bad(creds, preKeys) })
    await b.check()
    assert.equal(b.state.repairs, 0)
})

test('#3397 reserveRepairPreKeyIds: full pending batch reused, partial jumps', () => {
    assert.deepEqual(reserveRepairPreKeyIds({ nextPreKeyId: 31, firstUnuploadedPreKeyId: 1 }, 30), {})
    const jumped = reserveRepairPreKeyIds({ nextPreKeyId: 10, firstUnuploadedPreKeyId: 1 }, 30, (min) => min + 100)
    assert.deepEqual(jumped, { nextPreKeyId: 110, firstUnuploadedPreKeyId: 110 })
    assert.deepEqual(
        reserveRepairPreKeyIds({ nextPreKeyId: 2 ** 23, firstUnuploadedPreKeyId: 2 ** 23 }, 30),
        { nextPreKeyId: 2 ** 23, firstUnuploadedPreKeyId: 2 ** 23 }
    )
})

test('#3397 getNextPreKeys never replaces a stored key', async () => {
    const store = { 'pre-key': { 5: { public: Buffer.alloc(32, 5), private: Buffer.alloc(32) } } }
    const keys = {
        get: async (type, ids) => Object.fromEntries(ids.filter(id => store[type][id]).map(id => [id, store[type][id]])),
        set: async (data) => { for (const [type, entries] of Object.entries(data)) Object.assign(store[type], entries) }
    }
    const creds = { nextPreKeyId: 5, firstUnuploadedPreKeyId: 5 }
    const { update, preKeys } = await getNextPreKeys({ creds, keys }, 3)
    assert.deepEqual(Object.keys(preKeys).map(Number), [6, 7, 8])
    assert.equal(store['pre-key'][5].public[0], 5, 'stored key untouched')
    assert.deepEqual(update, { nextPreKeyId: 9, firstUnuploadedPreKeyId: 6 })
})

// ---------- privacy exceptions ----------
test('#3397 privacy exceptions: parse, query, update shapes', () => {
    assert.deepEqual(buildPrivacyExceptionsQuery('last', 'lid'), {
        tag: 'privacy', attrs: { addressing_mode: 'lid' },
        content: [{ tag: 'list', attrs: { name: 'last', value: 'contact_blacklist' } }]
    })
    assert.deepEqual(buildPrivacyExceptionsQuery('last', 'pn').attrs, {})

    const reply = { tag: 'iq', attrs: {}, content: [{ tag: 'privacy', attrs: { addressing_mode: 'lid' }, content: [
        { tag: 'list', attrs: { name: 'last', value: 'contact_blacklist', dhash: 'abc' }, content: [
            { tag: 'user', attrs: { jid: '111@lid', pn_jid: '222@s.whatsapp.net', username: 'bob' } },
            { tag: 'user', attrs: { jid: '333@s.whatsapp.net' } },
            { tag: 'user', attrs: { jid: 'status@broadcast' } }
        ] }
    ] }] }
    const { exceptions, pairs } = parsePrivacyExceptions(reply, 'last')
    assert.equal(exceptions.addressingMode, 'lid')
    assert.equal(exceptions.dhash, 'abc')
    assert.deepEqual(exceptions.users, [
        { id: '111@lid', lid: '111@lid', phoneNumber: '222@s.whatsapp.net', username: 'bob' },
        { id: '333@s.whatsapp.net', phoneNumber: '333@s.whatsapp.net' }
    ])
    assert.deepEqual(pairs, [{ lid: '111@lid', pn: '222@s.whatsapp.net' }])

    // empty list omitted by WhatsApp
    const empty = parsePrivacyExceptions({ tag: 'iq', attrs: {}, content: [{ tag: 'privacy', attrs: {}, content: [] }] }, 'profile')
    assert.deepEqual(empty.exceptions, { category: 'profile', users: [], addressingMode: 'pn' })
    assert.throws(() => parsePrivacyExceptions({ tag: 'iq', attrs: {}, content: [] }, 'last'), /missing privacy exceptions/)

    const byLid = buildPrivacyExceptionsUpdate({ category: 'last', dhash: 'abc' }, [
        { action: 'add', id: '111@lid', lid: '111@lid', phoneNumber: '222@s.whatsapp.net' }
    ])
    assert.equal(byLid.attrs.addressing_mode, 'lid')
    assert.deepEqual(byLid.content[0].content[0].attrs, { action: 'add', jid: '111@lid', pn_jid: '222@s.whatsapp.net' })

    const byPn = buildPrivacyExceptionsUpdate({ category: 'last' }, [
        { action: 'remove', id: '111@lid', lid: '111@lid' }
    ])
    assert.deepEqual(byPn.attrs, {})
    assert.equal(byPn.content[0].attrs.dhash, 'none')
    assert.deepEqual(byPn.content[0].content[0].attrs, { action: 'remove', jid: '111@lid' })
})

test('#3397 privacy exceptions: change validation and apply (LID decides)', () => {
    const { added, lids, pns } = readPrivacyExceptionChanges(['111:2@lid', '222@s.whatsapp.net'], [])
    assert.deepEqual([...added], ['111@lid', '222@s.whatsapp.net'])
    assert.deepEqual(lids, ['111@lid'])
    assert.deepEqual(pns, ['222@s.whatsapp.net'])
    assert.throws(() => readPrivacyExceptionChanges(['status@broadcast'], []), /Invalid jid/)

    const current = [
        { id: '111@lid', lid: '111@lid', phoneNumber: '222@s.whatsapp.net', username: 'bob' },
        { id: '333@lid', lid: '333@lid', phoneNumber: '444@s.whatsapp.net' }
    ]
    // number 222 moved to a new person (999@lid): removing by LID 111
    // must not remove 333, and re-adding 111 keeps the username
    const next = applyPrivacyExceptionChanges(current, [
        { action: 'add', id: '111@lid', lid: '111@lid', phoneNumber: '555@s.whatsapp.net' },
        { action: 'remove', id: '333@lid', lid: '333@lid', phoneNumber: '444@s.whatsapp.net' }
    ])
    assert.deepEqual(next, [{ id: '111@lid', lid: '111@lid', phoneNumber: '555@s.whatsapp.net', username: 'bob' }])
})

// ---------- number / LID changes ----------
test('#3397 parseNumberChange and address change filter', () => {
    const modify = { tag: 'modify', attrs: { old: '111@s.whatsapp.net', new: '222@s.whatsapp.net', old_lid: '333@lid', new_lid: '333@lid' } }
    assert.deepEqual(parseNumberChange(modify, '1700000000'), {
        oldJid: '111@s.whatsapp.net', newJid: '222@s.whatsapp.net',
        oldLid: '333@lid', newLid: '333@lid', timestamp: 1700000000
    })
    assert.equal(parseNumberChange({ attrs: { old: '111@lid', new: '222@s.whatsapp.net' } }, '1'), undefined)
    assert.deepEqual(parseNumberChange({ attrs: { old: '111@s.whatsapp.net', new: '222@s.whatsapp.net' } }, undefined),
        { oldJid: '111@s.whatsapp.net', newJid: '222@s.whatsapp.net' })

    const accept = makeAddressChangeFilter()
    const mark = accept('111@s.whatsapp.net', '222@s.whatsapp.net', 100, ['333@lid'])
    assert.ok(mark)
    assert.ok(accept('111@s.whatsapp.net', '222@s.whatsapp.net', 100, ['333@lid']), 'unhandled change let through again')
    mark()
    assert.equal(accept('111@s.whatsapp.net', '222@s.whatsapp.net', 100, ['333@lid']), undefined, 'duplicate dropped')
    assert.equal(accept('222@s.whatsapp.net', '111@s.whatsapp.net', 99), undefined, 'older change dropped')
    assert.ok(accept('222@s.whatsapp.net', '444@s.whatsapp.net', 101))
})

// ---------- default disappearing timer ----------
test('#3397 disappearing mode: parse and newer-wins merge', () => {
    assert.deepEqual(parseDisappearingMode({ attrs: { duration: '86400', t: '1700000000' } }),
        { duration: 86400, timestamp: 1700000000 })
    assert.equal(parseDisappearingMode({ attrs: { duration: '86400' } }), undefined)
    assert.deepEqual(parseDisappearingMode({ attrs: { duration: '0', t: '5' } }), { duration: 0, timestamp: 5 })

    const settings = { unarchiveChats: true, defaultDisappearingMode: { ephemeralExpiration: 86400, ephemeralSettingTimestamp: 100 } }
    assert.equal(withDisappearingMode(settings, { duration: 86400, timestamp: 100 }), undefined, 'same')
    assert.equal(withDisappearingMode(settings, { duration: 0, timestamp: 99 }), undefined, 'older')
    assert.deepEqual(withDisappearingMode(settings, { duration: 604800, timestamp: 101 }), {
        unarchiveChats: true,
        defaultDisappearingMode: { ephemeralExpiration: 604800, ephemeralSettingTimestamp: 101 }
    })
})
