"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const generics_1 = require("./generics")
/** useSqliteAuthState (upstream 7.2.4 #3179): auth state in SQLite via
 * node:sqlite (built-in, works on Termux) or better-sqlite3 if installed.
 * database: filename or an open DatabaseSync/better-sqlite3 instance. */
const useSqliteAuthState = (database, options = {}) => {
    let db = database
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
    const getStmt = db.prepare('SELECT value FROM auth_state WHERE key = ?')
    const setStmt = db.prepare('INSERT INTO auth_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    const delStmt = db.prepare('DELETE FROM auth_state WHERE key = ?')
    const read = (key) => { const row = getStmt.get(key); return row ? JSON.parse(row.value, generics_1.BufferJSON.reviver) : undefined }
    const write = (key, value) => value === null || value === undefined ? delStmt.run(key) : setStmt.run(key, JSON.stringify(value, generics_1.BufferJSON.replacer))
    let creds = read('creds')
    if (!creds) { creds = auth_utils_1.initAuthCreds(); write('creds', creds) }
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
                    const rows = db.prepare("SELECT key FROM auth_state WHERE key LIKE ?").all(`${type}:%`)
                    for (const r of rows) yield r.key.slice(type.length + 1)
                },
                clear: () => db.exec("DELETE FROM auth_state WHERE key != 'creds'")
            }
        },
        saveCreds,
        saveState: saveCreds,
        close: () => { try { db.close() } catch {} }
    }
}
exports.useSqliteAuthState = useSqliteAuthState
