"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const auth_encryption_1 = require("./auth-encryption")
const generics_1 = require("./generics")
const { withMemberInsert } = require("./member-pairs")
// useSqliteAuthState (upstream 7.2.4 #3179): auth state in SQLite via node:sqlite (built-in, works on Termux) or
// better-sqlite3 if installed.
// Key categories this store writes (`${type}:${id}` rows); clear() is
// scoped to these prefixes instead of deleting every row but creds.
const KNOWN_KEY_TYPES = [
    'session', 'pre-key', 'sender-key', 'sender-key-memory',
    'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
    'tctoken', 'message-secret', 'status-audience', 'retry-audience',
    'baileys-message-security', 'device-list', 'identity-key'
]
// #3444: at most 257 parameters, below even SQLite's old default limit of 999.
const PAIRS_PER_INSERT = 128
// Below this, writing the rows one by one is as fast.
const MIN_PAIRS_FOR_INSERT_MANY = 16

// rows are [key, jsonValue, key, jsonValue, ...] for lid-mapping records
const putMappings = (db, single, rows) => {
    if (rows.length < MIN_PAIRS_FOR_INSERT_MANY * 2) {
        for (let i = 0; i < rows.length; i += 2) single.run(rows[i], rows[i + 1])
        return
    }
    const size = Math.min(PAIRS_PER_INSERT, rows.length / 2)
    const upsert = db.prepare(`WITH pairs(key, value) AS (VALUES ${Array(size).fill('(?, ?)').join(',')})
        INSERT INTO auth_state (key, value) SELECT key, value FROM pairs WHERE key IS NOT NULL
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    for (let i = 0; i < rows.length; i += size * 2) {
        const args = rows.slice(i, i + size * 2)
        while (args.length < size * 2) args.push(null)
        upsert.run(...args)
    }
}

// #3444: insert a whole member list in one step. JSON carries strings,
// including leading zeroes and IDs wider than a JS number. Existing pairs
// must agree both ways; a session row under the number (companion, legacy
// _128 and status rows included, by range) means the session still has to
// move first. Either way nothing is written and the caller uses get/set.
// Returns the PNs that were already stored, or undefined for that fallback.
const insertMembers = (db, members) => {
    const byPn = Object.create(null)
    for (const { pnUser, lidUser } of members) byPn[pnUser] = lidUser
    const json = JSON.stringify(byPn)
    let check
    try {
        check = db.prepare(`SELECT m.key AS pn,
            f.value = json_quote(m.value) AND r.value = json_quote(m.key) AS matched
            FROM json_each(?) m
            LEFT JOIN auth_state f ON f.key = 'lid-mapping:' || m.key
            LEFT JOIN auth_state r ON r.key = 'lid-mapping:' || m.value || '_reverse'
            WHERE f.key IS NOT NULL OR r.key IS NOT NULL OR
            EXISTS(SELECT 1 FROM auth_state WHERE key >= 'session:' || m.key || '.' AND key < 'session:' || m.key || '/') OR
            EXISTS(SELECT 1 FROM auth_state WHERE key >= 'session:' || m.key || '_128.' AND key < 'session:' || m.key || '_128/')`)
    } catch (err) {
        // Some builds of SQLite omit JSON support.
        if (/no such (table|function): json_(each|quote)/i.test(String(err?.message || err))) return undefined
        throw err
    }
    const unchanged = new Set()
    for (const row of check.all(json)) {
        // A session to move, a remap or a partial save needs normal conflict handling.
        if (!row.matched) return undefined
        unchanged.add(row.pn)
        delete byPn[row.pn]
    }
    if (unchanged.size === members.length) return unchanged
    const fresh = unchanged.size ? JSON.stringify(byPn) : json
    db.prepare(
        `WITH members AS (SELECT key AS pn, value AS lid FROM json_each(?))
        INSERT INTO auth_state (key, value)
        SELECT 'lid-mapping:' || pn, json_quote(lid) FROM members
        UNION ALL SELECT 'lid-mapping:' || lid || '_reverse', json_quote(pn) FROM members
        UNION ALL SELECT 'lid-mapping:' || pn || '_meta',
            json_quote(json_object('lid', lid, 'ts', ?, 'source', 'member-insert') || '') FROM members`
    ).run(fresh, Date.now())
    return unchanged
}

const useSqliteAuthState = (database, options = {}) => {
    // #3353: namespace prefixes every key so several accounts can share
    // one SQLite file (see openSqliteAuthStore).
    const nsPrefix = options.namespace ? `${options.namespace}:` : ''
    const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(options)
    let db = database
    // The database file holds private keys: create it 0600 (not the umask default 0644) and tighten an existing file plus
    // any journal/WAL sidecars. Best effort (no-op on Windows / :memory:).
    const fs = require('fs')
    const dbPath = typeof database === 'string' ? database : database?.name
    const chmodDbFiles = () => {
        if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file:')) return
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
            try { fs.chmodSync(`${dbPath}${suffix}`, 0o600) } catch {}
        }
    }
    if (typeof database === 'string' && database !== ':memory:' && !database.startsWith('file:')) {
        try {
            const fd = fs.openSync(database, 'a', 0o600)
            fs.closeSync(fd)
        } catch {}
        chmodDbFiles()
    }
    if (typeof database === 'string') {
        const driver = options.driver
        if (driver === 'bun:sqlite' || (!driver && process.versions?.bun)) {
            // #3193: Bun has no node:sqlite; use its built-in Database
            try {
                db = new (require('bun:sqlite').Database)(database)
            } catch {
                throw new Error("driver 'bun:sqlite' requires the Bun runtime; use 'node:sqlite' or 'better-sqlite3' on Node")
            }
        } else if (driver === 'better-sqlite3' || (!driver && (() => { try { require.resolve('better-sqlite3'); return true } catch { return false } })())) {
            db = new (require('better-sqlite3'))(database)
        } else {
            db = new (require('node:sqlite').DatabaseSync)(database)
        }
    }
    // #3427: another process may be creating the same file (WAL sidecars);
    // wait/retry on busy instead of failing the open.
    const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }
    for (let attempt = 0; ; attempt++) {
        try {
            try { db.exec('PRAGMA busy_timeout = 5000') } catch {}
            try { db.exec('PRAGMA journal_mode = WAL') } catch {}
            // #3498: cap page cache at 1 MB per file we opened ourselves
            // (never an app-owned instance), preserving cache_spill.
            if (typeof database === 'string') {
                try {
                    const spill = db.prepare('PRAGMA cache_spill').get()
                    const spillValue = spill ? Object.values(spill)[0] : undefined
                    db.exec('PRAGMA cache_size = -1000')
                    if (spillValue !== undefined) db.exec(`PRAGMA cache_spill = ${Number(spillValue) ? 1 : 0}`)
                } catch {}
            }
            db.exec('CREATE TABLE IF NOT EXISTS auth_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
            break
        } catch (e) {
            if (attempt >= 10 || !/busy|locked/i.test(String(e?.message || e))) throw e
            sleepSync(100 * (attempt + 1))
        }
    }
    chmodDbFiles()
    const getStmt = db.prepare('SELECT value FROM auth_state WHERE key = ?')
    const setStmt = db.prepare('INSERT INTO auth_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    const delStmt = db.prepare('DELETE FROM auth_state WHERE key = ?')
    // #3428: once a rollback fails the file state is unknown; stop using it.
    let broken = null
    const assertUsable = () => { if (broken) throw broken }
    const read = (key, meta) => {
        assertUsable()
        const row = getStmt.get(nsPrefix + key)
        if (!row) return undefined
        const parsed = JSON.parse(row.value, generics_1.BufferJSON.reviver)
        if (meta) { meta.exists = true; meta.encrypted = auth_encryption_1.isEncryptedAuthValue(parsed) }
        return auth_encryption_1.decryptAuthValue(parsed, key, encryptionKey, generics_1.BufferJSON.reviver)
    }
    const write = (key, value) => value === null || value === undefined ? delStmt.run(nsPrefix + key) : setStmt.run(nsPrefix + key, JSON.stringify(
        encryptionKey ? auth_encryption_1.encryptAuthValue(value, key, encryptionKey, generics_1.BufferJSON.replacer) : value,
        generics_1.BufferJSON.replacer))
    const credsMeta = {}
    let creds = read('creds', credsMeta)
    if (credsMeta.exists) {
        // F16: present-but-null/primitive creds are corruption, not absence
        creds = auth_encryption_1.assertValidCreds(creds, 'sqlite auth_state')
        if (encryptionKey && !credsMeta.encrypted) write('creds', creds) // F3 migration
    } else { creds = auth_utils_1.initAuthCreds(); write('creds', creds) }
    chmodDbFiles()
    const saveCreds = () => write('creds', creds)
    const makeKeys = () => ({
        // #3426: read many keys with one statement per chunk.
        get: (type, ids) => {
            assertUsable()
            const dict = {}
            for (let i = 0; i < ids.length; i += 500) {
                const chunk = ids.slice(i, i + 500)
                const rows = db.prepare(`SELECT key, value FROM auth_state WHERE key IN (${chunk.map(() => '?').join(',')})`)
                    .all(...chunk.map(id => `${nsPrefix}${type}:${id}`))
                for (const row of rows) {
                    let value = auth_encryption_1.decryptAuthValue(
                        JSON.parse(row.value, generics_1.BufferJSON.reviver), row.key.slice(nsPrefix.length), encryptionKey, generics_1.BufferJSON.reviver)
                    if (value !== null && value !== undefined) {
                        if (type === 'app-state-sync-key') value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
                        dict[row.key.slice(nsPrefix.length + type.length + 1)] = value
                    }
                }
            }
            return dict
        },
        set: (data) => {
            assertUsable()
            // #3472: a single record is its own transaction; skip
            // BEGIN/COMMIT unless app-owned db or triggers exist.
            const entries = []
            for (const type in data) for (const id in data[type]) entries.push([`${type}:${id}`, data[type][id]])
            if (entries.length <= 1 && typeof database === 'string') {
                let hasTriggers = false
                try { hasTriggers = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name='auth_state' LIMIT 1").get() } catch {}
                if (!hasTriggers) { for (const [k, v] of entries) write(k, v); return }
            }
            db.exec('BEGIN IMMEDIATE')
            try {
                let rows
                for (const [k, v] of entries) {
                    if (!encryptionKey && !nsPrefix && typeof v === 'string' && k.startsWith('lid-mapping:')) {
                        (rows ??= []).push(k, JSON.stringify(v))
                    } else {
                        write(k, v)
                    }
                }
                if (rows?.length) putMappings(db, setStmt, rows)
                db.exec('COMMIT')
            } catch (e) {
                try { db.exec('ROLLBACK') } catch (rb) {
                    broken = new Error(`sqlite rollback failed, refusing further use: ${rb?.message || rb}`)
                }
                throw e
            }
        },
        listIds: async function* (type) {
            const rows = db.prepare("SELECT key FROM auth_state WHERE substr(key, 1, ?) = ?").all(nsPrefix.length + type.length + 1, `${nsPrefix}${type}:`)
            for (const r of rows) yield r.key.slice(nsPrefix.length + type.length + 1)
        },
        clear: () => {
            const stmt = db.prepare("DELETE FROM auth_state WHERE substr(key, 1, ?) = ?")
            for (const type of KNOWN_KEY_TYPES) stmt.run(nsPrefix.length + type.length + 1, `${nsPrefix}${type}:`)
        }
    })
    return {
        state: {
            creds,
            // #3444: encrypted rows can't be checked or written by SQL, so
            // an encrypted store keeps the normal get/set path
            keys: (encryptionKey || nsPrefix) ? makeKeys() : withMemberInsert(makeKeys(), async (members) => {
                assertUsable()
                try {
                    db.exec('BEGIN IMMEDIATE')
                } catch (e) {
                    // a transaction the caller opened is the caller's to end:
                    // fall back to the normal get/set path inside it
                    if (/cannot start a transaction/i.test(String(e?.message || e))) return undefined
                    throw e
                }
                try {
                    const known = insertMembers(db, members)
                    db.exec('COMMIT')
                    return known
                } catch (e) {
                    try { db.exec('ROLLBACK') } catch (rb) {
                        broken = new Error(`sqlite rollback failed, refusing further use: ${rb?.message || rb}`)
                    }
                    throw e
                }
            })
        },
        saveCreds,
        saveState: saveCreds,
        // #3353: remove this namespace entirely (creds + known keys)
        deleteState: () => {
            const stmt = db.prepare("DELETE FROM auth_state WHERE substr(key, 1, ?) = ?")
            for (const type of KNOWN_KEY_TYPES) stmt.run(nsPrefix.length + type.length + 1, `${nsPrefix}${type}:`)
            delStmt.run(nsPrefix + 'creds')
        },
        close: () => { try { db.close() } catch {} }
    }
}
exports.useSqliteAuthState = useSqliteAuthState
// #3353: many accounts in one SQLite file. Each account is an isolated
// namespace (`acct:<id>:`); account(id) returns the usual
// { state, saveCreds, saveState, close } for that account.
const openSqliteAuthStore = (database, options = {}) => {
    const accounts = new Map()
    let closed = false
    const account = (id) => {
        if (closed) throw new Error('openSqliteAuthStore is closed')
        if (typeof id !== 'string' || !id || id.includes(':')) {
            throw new Error('openSqliteAuthStore account id must be a non-empty string without ":"')
        }
        if (!accounts.has(id)) {
            accounts.set(id, useSqliteAuthState(database, { ...options, namespace: `acct:${id}` }))
        }
        return accounts.get(id)
    }
    const listAccounts = () => {
        const ids = new Set(accounts.keys())
        if (typeof database === 'string') {
            // scan existing namespaces without minting creds
            let db
            try {
                const driver = options.driver
                if (driver === 'better-sqlite3') db = new (require('better-sqlite3'))(database, { readonly: true })
                else if (driver === 'bun:sqlite' || (!driver && process.versions?.bun)) db = new (require('bun:sqlite').Database)(database, { readonly: true })
                else db = new (require('node:sqlite').DatabaseSync)(database, { readOnly: true })
                const rows = db.prepare("SELECT key FROM auth_state WHERE key LIKE 'acct:%:creds'").all()
                for (const r of rows) ids.add(r.key.slice(5, -6))
            } catch {} finally { try { db?.close() } catch {} }
        }
        return [...ids]
    }
    const deleteAccount = (id) => {
        const acc = account(id)
        acc.deleteState()
        acc.close()
        accounts.delete(id)
    }
    const close = () => {
        closed = true
        for (const acc of accounts.values()) acc.close()
        accounts.clear()
    }
    return { account, listAccounts, deleteAccount, close }
}
exports.openSqliteAuthStore = openSqliteAuthStore
