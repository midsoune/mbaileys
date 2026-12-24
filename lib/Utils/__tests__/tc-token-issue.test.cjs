'use strict'
const assert = require('node:assert')
const { test } = require('node:test')
const { issueTcTokenIfNeeded } = require('../tc-token-utils')

const silent = { debug() {}, warn() {} }
const NOW = 1798132326 // capture time, bucket 2973

function fakeSock(overrides = {}) {
    const store = {}
    const issued = []
    const sock = {
        user: { id: '212669005128:34@s.whatsapp.net', lid: '259631444144377:34@lid' },
        authState: {
            keys: {
                async get(type, ids) {
                    const out = {}
                    for (const id of ids) if (store[`${type}:${id}`]) out[id] = store[`${type}:${id}`]
                    return out
                },
                async set(update) {
                    for (const [type, bucket] of Object.entries(update))
                        for (const [id, v] of Object.entries(bucket)) store[`${type}:${id}`] = v
                }
            }
        },
        signalRepository: {
            lidMapping: {
                async getLIDForPN(pn) {
                    return pn === '212637350161@s.whatsapp.net' ? '84894390714534:0@lid' : null
                }
            }
        },
        async getPrivacyTokens(jids) { issued.push(...jids); return {} },
        ...overrides
    }
    return { sock, store, issued }
}

test('issues once per bucket, addressed to the peer LID, marker stored', async () => {
    const { sock, store, issued } = fakeSock()
    assert.equal(await issueTcTokenIfNeeded(sock, '212637350161@s.whatsapp.net', silent, { nowSeconds: NOW }), true)
    assert.deepEqual(issued, ['84894390714534@lid'])
    assert.equal(store['tctoken:issued-84894390714534@lid'].timestamp, String(NOW))
    // same bucket: no second issue, PN or LID form
    assert.equal(await issueTcTokenIfNeeded(sock, '212637350161@s.whatsapp.net', silent, { nowSeconds: NOW + 3600 }), false)
    assert.equal(await issueTcTokenIfNeeded(sock, '84894390714534@lid', silent, { nowSeconds: NOW + 3600 }), false)
    assert.equal(issued.length, 1)
    // next bucket: issues again
    assert.equal(await issueTcTokenIfNeeded(sock, '84894390714534@lid', silent, { nowSeconds: NOW + 604800 }), true)
    assert.equal(issued.length, 2)
    // force bypasses the bucket check
    assert.equal(await issueTcTokenIfNeeded(sock, '84894390714534@lid', silent, { nowSeconds: NOW + 604800, force: true }), true)
})

test('skips self, groups, status, bots and newsletters', async () => {
    const { sock, issued } = fakeSock()
    for (const jid of [
        '212669005128@s.whatsapp.net', '259631444144377@lid',
        '120363403504953531@g.us', 'status@broadcast',
        '13135550001@s.whatsapp.net', '120363425556949261@newsletter', '', null
    ]) {
        assert.equal(await issueTcTokenIfNeeded(sock, jid, silent, { nowSeconds: NOW }), false, String(jid))
    }
    assert.deepEqual(issued, [])
})

test('falls back to the raw privacy IQ when getPrivacyTokens is absent', async () => {
    const nodes = []
    const { sock } = fakeSock({ getPrivacyTokens: undefined, async query(node) { nodes.push(node); return {} } })
    assert.equal(await issueTcTokenIfNeeded(sock, '84894390714534@lid', silent, { nowSeconds: NOW }), true)
    assert.deepEqual(nodes, [{
        tag: 'iq',
        attrs: { to: '@s.whatsapp.net', type: 'set', xmlns: 'privacy' },
        content: [{
            tag: 'tokens', attrs: {},
            content: [{ tag: 'token', attrs: { jid: '84894390714534@lid', t: String(NOW), type: 'trusted_contact' } }]
        }]
    }])
})

test('a failing issue returns false and stores no marker', async () => {
    const { sock, store } = fakeSock({ async getPrivacyTokens() { throw new Error('boom') } })
    assert.equal(await issueTcTokenIfNeeded(sock, '84894390714534@lid', silent, { nowSeconds: NOW }), false)
    assert.deepEqual(store, {})
})
