"use strict"
// checkForWaWebUpdate: WA Web "Click here to update" equivalent check.
// Run: node --test lib/Utils/__tests__/wa-web-update-check.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')

const { checkForWaWebUpdate } = require('../generics')
const bundled = require('../../Defaults/baileys-version.json').version

const withFetch = async (impl, fn) => {
    const original = global.fetch
    global.fetch = impl
    try {
        return await fn()
    } finally {
        global.fetch = original
    }
}

const swResponse = revision => async () => ({
    ok: true,
    text: async () => `{"client_revision":${revision}}`
})

test('update available when served revision is newer than current', async () => {
    await withFetch(swResponse(9999999999), async () => {
        const r = await checkForWaWebUpdate([2, 3000, 100])
        assert.equal(r.updateAvailable, true)
        assert.equal(r.isLatest, false)
        assert.deepEqual(r.currentVersion, [2, 3000, 100])
        assert.deepEqual(r.latestVersion, [2, 3000, 9999999999])
        assert.equal(r.error, undefined)
    })
})

test('same version: no update, isLatest true', async () => {
    await withFetch(swResponse(100), async () => {
        const r = await checkForWaWebUpdate([2, 3000, 100])
        assert.equal(r.updateAvailable, false)
        assert.equal(r.isLatest, true)
    })
})

test('older served revision: no update', async () => {
    await withFetch(swResponse(50), async () => {
        const r = await checkForWaWebUpdate({ currentVersion: [2, 3000, 100] })
        assert.equal(r.updateAvailable, false)
        assert.equal(r.isLatest, true)
        assert.deepEqual(r.latestVersion, [2, 3000, 50])
    })
})

test('defaults current version to bundled baileys-version.json', async () => {
    await withFetch(swResponse(bundled[2] + 1), async () => {
        const r = await checkForWaWebUpdate()
        assert.deepEqual(r.currentVersion, bundled)
        assert.equal(r.updateAvailable, true)
    })
})

test('fetch failure: never throws, updateAvailable false with error', async () => {
    await withFetch(async () => { throw new Error('network down') }, async () => {
        const r = await checkForWaWebUpdate([2, 3000, 100])
        assert.equal(r.updateAvailable, false)
        assert.equal(r.isLatest, false)
        assert.ok(r.error)
    })
})

test('missing client_revision: updateAvailable false with error', async () => {
    await withFetch(async () => ({ ok: true, text: async () => 'no revision here' }), async () => {
        const r = await checkForWaWebUpdate([2, 3000, 100])
        assert.equal(r.updateAvailable, false)
        assert.equal(r.isLatest, false)
        assert.ok(r.error)
    })
})

test('options passthrough: caller signal and headers reach fetch', async () => {
    const caller = new AbortController()
    let seen
    await withFetch(async (url, options) => {
        seen = { url: String(url), options }
        return { ok: true, text: async () => '{"client_revision":101}' }
    }, async () => {
        const r = await checkForWaWebUpdate([2, 3000, 100], {
            signal: caller.signal,
            headers: { 'x-test': '1' }
        })
        assert.equal(r.updateAvailable, true)
    })
    assert.equal(seen.url, 'https://web.whatsapp.com/sw.js')
    assert.equal(seen.options.signal, caller.signal)
    assert.equal(seen.options.headers['x-test'], '1')
})
