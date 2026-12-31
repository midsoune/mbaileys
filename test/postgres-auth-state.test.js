'use strict'
// openPostgresAuthStore against a fake pg Pool: no PostgreSQL server and
// no `pg` package needed. The fake understands exactly the SQL shapes the
// store emits and records every query, so batching / transaction behaviour
// is asserted, not just round-trips.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { openPostgresAuthStore } = require('../lib/Utils/use-postgres-auth-state')

const makeFakePool = () => {
    const rows = new Map() // key -> value text
    const queries = []
    const pool = {
        rows,
        queries,
        createdTables: [],
        ended: false,
        failOn: null, // substring: matching query throws
        async query(text, params = []) {
            queries.push({ text, params })
            if (pool.failOn && text.includes(pool.failOn)) throw new Error('injected failure')
            const sql = text.replace(/\s+/g, ' ').trim()
            if (sql.startsWith('CREATE TABLE IF NOT EXISTS')) {
                pool.createdTables.push(sql)
                return { rows: [] }
            }
            if (sql.startsWith('INSERT INTO') && sql.includes('DO NOTHING RETURNING')) {
                if (rows.has(params[0])) return { rows: [] }
                rows.set(params[0], params[1])
                return { rows: [{ key: params[0] }] }
            }
            if (sql.startsWith('INSERT INTO') && sql.includes('DO UPDATE')) {
                for (let i = 0; i < params.length; i += 2) rows.set(params[i], params[i + 1])
                return { rows: [] }
            }
            if (sql.startsWith('SELECT value FROM')) {
                return { rows: rows.has(params[0]) ? [{ value: rows.get(params[0]) }] : [] }
            }
            if (sql.startsWith('SELECT key, value FROM')) {
                return {
                    rows: params[0]
                        .filter(key => rows.has(key))
                        .map(key => ({ key, value: rows.get(key) }))
                }
            }
            if (sql.startsWith('SELECT key FROM')) {
                const [len, prefix] = params
                return { rows: [...rows.keys()].filter(k => k.slice(0, len) === prefix).map(key => ({ key })) }
            }
            if (sql.startsWith('DELETE FROM') && sql.includes('ANY($1::text[])')) {
                for (const key of params[0]) rows.delete(key)
                return { rows: [] }
            }
            if (sql.startsWith('DELETE FROM') && sql.includes('substr(key')) {
                for (const key of [...rows.keys()]) {
                    for (let i = 0; i < params.length; i += 2) {
                        if (key.slice(0, params[i]) === params[i + 1]) rows.delete(key)
                    }
                }
                return { rows: [] }
            }
            throw new Error(`fake pool: unhandled SQL: ${sql}`)
        },
        async connect() {
            let snapshot = null
            const client = {
                releasedWith: undefined,
                async query(text, params) {
                    if (text === 'BEGIN') { snapshot = new Map(rows); queries.push({ text }); return { rows: [] } }
                    if (text === 'COMMIT') { snapshot = null; queries.push({ text }); return { rows: [] } }
                    if (text === 'ROLLBACK') {
                        if (snapshot) { rows.clear(); for (const [k, v] of snapshot) rows.set(k, v) }
                        snapshot = null
                        queries.push({ text })
                        return { rows: [] }
                    }
                    return pool.query(text, params)
                },
                release(err) { client.releasedWith = err ?? null }
            }
            pool.lastClient = client
            return client
        },
        async end() { pool.ended = true }
    }
    return pool
}

test('fresh open creates the table, persists creds, reopening returns the same identity', async () => {
    const pool = makeFakePool()
    const first = await openPostgresAuthStore({ pool })
    assert.equal(pool.createdTables.length, 1)
    assert.match(pool.createdTables[0], /"auth_state" \(key TEXT PRIMARY KEY, value TEXT NOT NULL\)/)
    assert.ok(first.state.creds.noiseKey.private)
    assert.ok(pool.rows.has('creds'))

    first.state.creds.registered = true
    await first.saveCreds()

    const second = await openPostgresAuthStore({ pool })
    assert.deepEqual(second.state.creds.noiseKey, first.state.creds.noiseKey)
    assert.equal(second.state.creds.registered, true)
    assert.equal(typeof second.saveState, 'function')
    // A caller-supplied pool is not ended by close().
    await second.close()
    assert.equal(pool.ended, false)
})

test('keys get/set/delete: Buffers, strings, falsy values, missing omitted, app-state-sync-key converted', async () => {
    const pool = makeFakePool()
    const { state } = await openPostgresAuthStore({ pool })
    await state.keys.set({
        session: { '123.1': { record: Buffer.from([1, 2, 3]) }, zero: 0, no: false },
        'lid-mapping': { 123: '456' },
        'app-state-sync-key': { abc: { keyData: Buffer.from([9, 9]), timestamp: 7 } }
    })
    const sessions = await state.keys.get('session', ['123.1', 'zero', 'no', 'missing'])
    assert.deepEqual(sessions['123.1'].record, Buffer.from([1, 2, 3]))
    assert.equal(sessions.zero, 0)
    assert.equal(sessions.no, false)
    assert.equal('missing' in sessions, false)
    assert.deepEqual(await state.keys.get('lid-mapping', ['123']), { 123: '456' })

    const syncKeys = await state.keys.get('app-state-sync-key', ['abc'])
    assert.deepEqual(Buffer.from(syncKeys.abc.keyData), Buffer.from([9, 9]))
    assert.equal(typeof syncKeys.abc.toJSON, 'function') // proto object, like sqlite/mongo

    await state.keys.set({ session: { '123.1': null, zero: undefined } })
    assert.deepEqual(await state.keys.get('session', ['123.1', 'zero', 'no']), { no: false })
})

test('set is one transaction with batched statements; failure rolls back', async () => {
    const pool = makeFakePool()
    const { state } = await openPostgresAuthStore({ pool })
    pool.queries.length = 0
    const data = { session: {} }
    for (let i = 0; i < 50; i++) data.session[`id${i}`] = { n: i }
    data['lid-mapping'] = { a: 'b' }
    await state.keys.set(data)
    const texts = pool.queries.map(q => q.text)
    assert.deepEqual(texts.map(t => t.split(' ')[0]), ['BEGIN', 'INSERT', 'COMMIT'])
    assert.equal(pool.lastClient.releasedWith, null)

    pool.queries.length = 0
    const got = await state.keys.get('session', Object.keys(data.session))
    assert.equal(Object.keys(got).length, 50)
    assert.equal(pool.queries.length, 1) // one ANY(...) lookup, not 50 selects

    pool.failOn = 'INSERT INTO'
    await assert.rejects(state.keys.set({ session: { boom: { n: 1 } }, 'lid-mapping': { x: null } }), /injected failure/)
    pool.failOn = null
    assert.equal(pool.queries.at(-1).text, 'ROLLBACK')
    assert.equal(pool.rows.has('session:boom'), false)
    assert.equal(pool.rows.get('lid-mapping:a'), '"b"') // delete rolled back too
})

test('listIds and clear: known key rows only, creds and foreign rows survive', async () => {
    const pool = makeFakePool()
    const { state } = await openPostgresAuthStore({ pool })
    await state.keys.set({
        session: { a: 1, b: 2 },
        'sender-key': { g: 1 },
        'sender-key-memory': { g: 1 }
    })
    pool.rows.set('other-app:thing', '"keep"')
    const ids = []
    for await (const id of state.keys.listIds('session')) ids.push(id)
    assert.deepEqual(ids.sort(), ['a', 'b'])
    // 'sender-key:' must not swallow 'sender-key-memory:' rows
    const senderIds = []
    for await (const id of state.keys.listIds('sender-key')) senderIds.push(id)
    assert.deepEqual(senderIds, ['g'])

    await state.keys.clear()
    assert.equal(pool.rows.has('session:a'), false)
    assert.equal(pool.rows.has('sender-key-memory:g'), false)
    assert.equal(pool.rows.has('creds'), true)
    assert.equal(pool.rows.get('other-app:thing'), '"keep"')
})

test('namespace isolates auth states sharing one table', async () => {
    const pool = makeFakePool()
    const one = await openPostgresAuthStore({ pool, namespace: 'bot1' })
    const two = await openPostgresAuthStore({ pool, namespace: 'bot2' })
    assert.notDeepEqual(one.state.creds.noiseKey, two.state.creds.noiseKey)
    await one.state.keys.set({ session: { a: 1 } })
    assert.deepEqual(await two.state.keys.get('session', ['a']), {})
    await one.state.keys.clear()
    assert.equal(pool.rows.has('bot1:creds'), true)
    assert.equal(pool.rows.has('bot2:creds'), true)
    assert.equal(pool.rows.has('bot1:session:a'), false)
})

test('encryptionKey: encrypted at rest, wrong/no key fails loudly, plaintext creds migrate', async () => {
    const pool = makeFakePool()
    const encryptionKey = crypto.randomBytes(32)
    const plain = await openPostgresAuthStore({ pool })
    assert.equal(pool.rows.get('creds').includes('__mbaileysEncryptedAuth'), false)

    const encrypted = await openPostgresAuthStore({ pool, encryptionKey })
    assert.deepEqual(encrypted.state.creds.noiseKey, plain.state.creds.noiseKey)
    assert.equal(pool.rows.get('creds').includes('__mbaileysEncryptedAuth'), true) // migrated
    await encrypted.state.keys.set({ session: { s: { secret: 'marker-plaintext' } } })
    assert.equal(pool.rows.get('session:s').includes('marker-plaintext'), false)

    const reopened = await openPostgresAuthStore({ pool, encryptionKey })
    assert.deepEqual(await reopened.state.keys.get('session', ['s']), { s: { secret: 'marker-plaintext' } })
    await assert.rejects(openPostgresAuthStore({ pool }), /encrypted but no encryptionKey/)
    await assert.rejects(
        openPostgresAuthStore({ pool, encryptionKey: crypto.randomBytes(32) }),
        /could not be decrypted/)
})

test('corrupt stored creds fail loudly instead of minting a new identity', async () => {
    const pool = makeFakePool()
    pool.rows.set('creds', '123')
    await assert.rejects(openPostgresAuthStore({ pool }), /corrupt/)
})

test('connectionString builds its own pool via the Pool constructor; close ends only that pool', async () => {
    const fake = makeFakePool()
    const seen = []
    class FakePool {
        constructor(config) { seen.push(config); return fake }
    }
    const store = await openPostgresAuthStore('postgres://user:pass@localhost:5432/wa', { Pool: FakePool })
    assert.equal(seen[0].connectionString, 'postgres://user:pass@localhost:5432/wa')
    assert.ok(store.state.creds.noiseKey)
    await store.close()
    assert.equal(fake.ended, true)

    // { connectionString } object form, poolOptions passed through
    const store2 = await openPostgresAuthStore({
        connectionString: 'postgres://localhost/wa',
        Pool: FakePool,
        poolOptions: { max: 3 }
    })
    assert.equal(seen[1].max, 3)
    await store2.close()
})

test('missing pg package gives a clear install error (connectionString path only)', async (t) => {
    let pgInstalled = true
    try { require.resolve('pg') } catch { pgInstalled = false }
    if (pgInstalled) return t.skip('pg is installed in this environment')
    await assert.rejects(
        openPostgresAuthStore('postgres://localhost/wa'),
        /npm install pg/)
})

test('argument validation', async () => {
    const pool = makeFakePool()
    await assert.rejects(openPostgresAuthStore(), /expects a connectionString/)
    await assert.rejects(openPostgresAuthStore({}), /expects a connectionString/)
    await assert.rejects(
        openPostgresAuthStore({ pool, connectionString: 'postgres://localhost/wa' }),
        /not both/)
    await assert.rejects(openPostgresAuthStore({ pool: {} }), /query\(text, params\)/)
    await assert.rejects(
        openPostgresAuthStore({ pool, tableName: 'auth_state; DROP TABLE users' }),
        /tableName must be a plain identifier/)
    await assert.rejects(openPostgresAuthStore({ pool, namespace: '' }), /namespace must be a non-empty string/)

    const custom = await openPostgresAuthStore({ pool, tableName: 'whatsapp.auth_state' })
    assert.match(pool.createdTables.at(-1), /"whatsapp"\."auth_state"/)
    assert.ok(custom.state.creds.noiseKey)
})

test('exported from the package root', () => {
    // Fresh process: deep-requiring an auth module first trips a pre-existing
    // circular __exportStar quirk that also hides useSqliteAuthState.
    const { execFileSync } = require('child_process')
    const out = execFileSync(process.execPath, [
        '-e', "console.log(typeof require('./lib').openPostgresAuthStore)"
    ], { cwd: require('path').join(__dirname, '..'), encoding: 'utf8' })
    assert.equal(out.trim(), 'function')
})
