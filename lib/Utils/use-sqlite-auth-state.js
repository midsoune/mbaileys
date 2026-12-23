"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const generics_1 = require("./generics")
/** useSqliteAuthState (upstream 7.2.4 #3179): auth state in SQLite via
 * node:sqlite (built-in, works on Termux) or better-sqlite3 if installed.
 * database: filename or an open DatabaseSync/better-sqlite3 instance. */
// Key categories this store writes (`${type}:${id}` rows); clear() is
// scoped to these prefixes instead of deleting every row but creds.
const KNOWN_KEY_TYPES = [
    'session', 'pre-key', 'sender-key', 'sender-key-memory',
    'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
    'tctoken', 'message-secret', 'status-audience', 'retry-audience',
    'baileys-message-security', 'device-list', 'identity-key'
]
const useSqliteAuthState = (database, options = {}) => {
    let db = database
    // The database file holds private keys: create it 0600 (not the
    // umask default 0644) and tighten an existing file plus any
    // journal/WAL sidecars. Best effort (no-op on Windows / :memory:).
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
    db.exec('CREATE TABLE IF NOT EXISTS auth_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    chmodDbFiles()
    const getStmt = db.prepare('SELECT value FROM auth_state WHERE key = ?')
    const setStmt = db.prepare('INSERT INTO auth_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    const delStmt = db.prepare('DELETE FROM auth_state WHERE key = ?')
    const read = (key) => { const row = getStmt.get(key); return row ? JSON.parse(row.value, generics_1.BufferJSON.reviver) : undefined }
    const write = (key, value) => value === null || value === undefined ? delStmt.run(key) : setStmt.run(key, JSON.stringify(value, generics_1.BufferJSON.replacer))
    let creds = read('creds')
    if (creds && (!creds.noiseKey || !creds.signedIdentityKey)) {
        throw new Error('Stored sqlite creds are corrupt (missing noiseKey/signedIdentityKey); refusing to silently generate a new identity over them')
    }
    if (!creds) { creds = auth_utils_1.initAuthCreds(); write('creds', creds) }
    chmodDbFiles()
    const saveCreds = () => write('creds', creds)
    return {
        state: {
            creds,
            keys: {
                get: (type, ids) => ids.reduce((dict, id) => {
                    let value = read(`${type}:${id}`)
                    if (value !== null && value !== undefined) {
                        if (type === 'app-state-sync-key') value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
                        dict[id] = value
                    }
                    return dict
                }, {}),
                set: (data) => { for (const type in data) for (const id in data[type]) write(`${type}:${id}`, data[type][id]) },
                listIds: async function* (type) {
                    const rows = db.prepare("SELECT key FROM auth_state WHERE substr(key, 1, ?) = ?").all(type.length + 1, `${type}:`)
                    for (const r of rows) yield r.key.slice(type.length + 1)
                },
                clear: () => {
                    const stmt = db.prepare("DELETE FROM auth_state WHERE substr(key, 1, ?) = ?")
                    for (const type of KNOWN_KEY_TYPES) stmt.run(type.length + 1, `${type}:`)
                }
            }
        },
        saveCreds,
        saveState: saveCreds,
        close: () => { try { db.close() } catch {} }
    }
}
exports.useSqliteAuthState = useSqliteAuthState
