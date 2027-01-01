'use strict'
// Original #3696 (SQLite lock waits must not block the event loop) and
// #3697 (saveCreds in one statement), adapted to this fork's KV schema:
// saveCreds was already a single upsert in both stores, so that half is
// pinned here; the busy-wait half is the new behaviour.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { DatabaseSync } = require('node:sqlite')
const { useSqliteAuthState, openSqliteAuthStore } = require('../lib/Utils/use-sqlite-auth-state')
const { openPostgresAuthStore } = require('../lib/Utils/use-postgres-auth-state')

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-3696-')), 'auth.db')
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))
// Another connection holding the write lock, like a second process.
const lockFile = (file) => {
    const other = new DatabaseSync(file)
    other.exec('BEGIN IMMEDIATE')
    other.prepare("INSERT INTO auth_state (key, value) VALUES ('lock-holder', '1') ON CONFLICT(key) DO UPDATE SET value = '1'").run()
    return () => { try { other.exec('COMMIT') } catch {} try { other.close() } catch {} }
}

test('#3696 locked sqlite file: set/saveCreds wait asynchronously, event loop stays free, order kept', async () => {
    const file = tmpFile()
    const store = openSqliteAuthStore(file, { busyWaitMs: 3000 })
    const a = store.account('bot1')
    const b = store.account('bot2')
    const unlock = lockFile(file)
    let timerFired = false
    setTimeout(() => { timerFired = true }, 30)
    const first = a.state.keys.set({ session: { '111.0': { v: 1 } } })
    assert.equal(typeof first?.then, 'function', 'contended set returns a promise instead of blocking/throwing')
    // Queued behind the waiting write on the same file, in call order:
    // the second write and the read must not overtake the first.
    const second = b.state.keys.set({ session: { '111.0': { v: 2 } } })
    a.state.creds.registered = true
    const saved = a.saveCreds()
    const read = a.state.keys.get('session', ['111.0'])
    await delay(120)
    assert.equal(timerFired, true, 'event loop was not blocked by the lock wait')
    unlock()
    await Promise.all([first, second, saved])
    assert.deepEqual((await read)['111.0'], { v: 1 })
    assert.deepEqual((await b.state.keys.get('session', ['111.0']))['111.0'], { v: 2 })
    await store.close()
    const reopened = openSqliteAuthStore(file)
    assert.equal(reopened.account('bot1').state.creds.registered, true, 'saveCreds landed after the lock cleared')
    await reopened.close()
})

test('#3696 busy wait exhausted: rejects with locked, store usable afterwards; busyWaitMs 0 fails fast', async () => {
    const file = tmpFile()
    const { state, saveCreds, close } = useSqliteAuthState(file, { busyWaitMs: 60 })
    const unlock = lockFile(file)
    await assert.rejects(state.keys.set({ session: { '1.0': { v: 1 } }, 'pre-key': { 1: { v: 2 } } }), /locked/)
    unlock()
    await state.keys.set({ session: { '1.0': { v: 3 } } })
    assert.deepEqual((await state.keys.get('session', ['1.0']))['1.0'], { v: 3 })
    // Uncontended saveCreds stays synchronous (one upsert, #3697).
    assert.equal(typeof saveCreds()?.then, 'undefined')
    await close()

    const fast = useSqliteAuthState(file, { busyWaitMs: 0 })
    const unlock2 = lockFile(file)
    assert.throws(() => fast.state.keys.set({ session: { '2.0': { v: 1 } } }), /locked/)
    unlock2()
    await fast.close()
    assert.throws(() => fast.saveCreds(), /closed/)
})

test('#3697 postgres saveCreds is exactly one statement', async () => {
    const rows = new Map()
    const queries = []
    const pool = {
        async query(text, params = []) {
            queries.push(text)
            if (text.startsWith('CREATE TABLE')) return { rows: [] }
            if (text.includes('DO NOTHING RETURNING')) {
                if (rows.has(params[0])) return { rows: [] }
                rows.set(params[0], params[1])
                return { rows: [{ key: params[0] }] }
            }
            if (text.startsWith('SELECT value FROM')) {
                return { rows: rows.has(params[0]) ? [{ value: rows.get(params[0]) }] : [] }
            }
            if (text.startsWith('INSERT INTO')) {
                for (let i = 0; i < params.length; i += 2) rows.set(params[i], params[i + 1])
                return { rows: [] }
            }
            throw new Error(`unhandled SQL: ${text}`)
        }
    }
    const { state, saveCreds, close } = await openPostgresAuthStore({ pool })
    state.creds.registered = true
    queries.length = 0
    await saveCreds()
    assert.equal(queries.length, 1)
    assert.match(queries[0], /^INSERT INTO "auth_state" \(key, value\) VALUES \(\$1, \$2\) ON CONFLICT \(key\) DO UPDATE/)
    assert.equal(JSON.parse(rows.get('creds')).registered, true)
    await close()
})
