const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { openSqliteAuthStore, openPostgresAuthStore, makeCacheableSignalKeyStore, describeError } = require('../lib/Utils')

test('3353 many accounts one sqlite file, isolated + list + delete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-sqlite-'))
    const file = path.join(dir, 'auth.db')
    const store = openSqliteAuthStore(file)
    const a = store.account('bot1')
    const b = store.account('bot2')
    assert.notStrictEqual(a.state.creds.noiseKey.private.toString('hex'),
        b.state.creds.noiseKey.private.toString('hex'))
    await a.state.keys.set({ session: { '111.0': { v: 'a' } } })
    await b.state.keys.set({ session: { '111.0': { v: 'b' } } })
    assert.deepStrictEqual((await a.state.keys.get('session', ['111.0']))['111.0'], { v: 'a' })
    assert.deepStrictEqual((await b.state.keys.get('session', ['111.0']))['111.0'], { v: 'b' })
    assert.deepStrictEqual(store.listAccounts().sort(), ['bot1', 'bot2'])
    store.deleteAccount('bot1')
    assert.deepStrictEqual(store.listAccounts(), ['bot2'])
    store.close()
    // reopening sees only bot2, with its creds intact
    const store2 = openSqliteAuthStore(file)
    assert.deepStrictEqual(store2.listAccounts(), ['bot2'])
    assert.deepStrictEqual(
        (await store2.account('bot2').state.keys.get('session', ['111.0']))['111.0'], { v: 'b' })
    store2.close()
    fs.rmSync(dir, { recursive: true, force: true })
})

test('3550 describeError strips attached key material', () => {
    const err = new Error('boom')
    err.code = 'X'
    err.command = { key: 'secret-key-material' }
    const described = describeError(err)
    assert.strictEqual(described.message, 'boom')
    assert.strictEqual(described.code, 'X')
    assert.ok(!JSON.stringify(described).includes('secret-key-material'))
})

test('3352 slow keystore call warns once without ids', async () => {
    const warnings = []
    const logger = { warn: (obj, msg) => warnings.push([obj, msg]), trace: () => {} }
    const store = {
        slowCallWarnMs: 10,
        get: async () => { await new Promise(r => setTimeout(r, 40)); return {} },
        set: async () => {}
    }
    const cached = makeCacheableSignalKeyStore(store, logger)
    await cached.get('session', ['12345.0'])
    assert.strictEqual(warnings.length, 1)
    assert.strictEqual(warnings[0][0].op, 'get')
    assert.deepStrictEqual(warnings[0][0].types, ['session'])
    assert.ok(!JSON.stringify(warnings).includes('12345'))
})

test('3554 postgres query timeout instead of hanging', async () => {
    const pool = { query: () => new Promise(() => {}) } // dead connection
    await assert.rejects(
        openPostgresAuthStore({ pool, queryTimeoutMs: 30 }),
        /timed out after 30ms/)
})
