"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const auth_encryption_1 = require("./auth-encryption")
const generics_1 = require("./generics")
// openPostgresAuthStore: auth state in PostgreSQL, same shape as
// useSqliteAuthState ({ state, saveCreds, saveState, close }) but async
// like useMongoFileAuthState, since pg is async. Rows are
// (`${type}:${id}`, JSON text) in one table, exactly like the sqlite store,
// so BufferJSON / encryptionKey handling is identical.
//
//   const { state, saveCreds, close } = await openPostgresAuthStore({ pool })
//   const { state, saveCreds, close } = await openPostgresAuthStore(process.env.DATABASE_URL)
//   const { state, saveCreds, close } = await openPostgresAuthStore({ connectionString, namespace: 'bot1' })
//
// With { pool } the pool stays the caller's: close() does not end it, and
// the optional `pg` package is not needed at all (any object with a
// pg-style query(text, params) -> { rows } works). With a connectionString
// the store creates its own pool from the optional `pg` peer dependency
// and close() ends that pool. Options: tableName (default 'auth_state',
// may be schema-qualified), namespace (prefixes every key so several auth
// states can share one table, like the mongo store), encryptionKey,
// poolOptions (extra pg Pool config, connectionString path only), Pool
// (pg Pool constructor override, e.g. a fork or a test double).
// Key categories this store writes (`${type}:${id}` rows); clear() is
// scoped to these prefixes instead of deleting every row but creds.
const KNOWN_KEY_TYPES = [
    'session', 'pre-key', 'sender-key', 'sender-key-memory',
    'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
    'tctoken', 'message-secret', 'status-audience', 'retry-audience',
    'baileys-message-security', 'device-list', 'identity-key'
]
// Rows per multi-row INSERT / ids per ANY(...) lookup: keeps the parameter
// count far below PostgreSQL's 65535 limit.
const CHUNK = 500

const loadPgPool = () => {
    try {
        return require('pg').Pool
    } catch (err) {
        if (err?.code === 'MODULE_NOT_FOUND' && /'pg'/.test(String(err.message))) {
            throw new Error(
                'openPostgresAuthStore needs the optional "pg" package when no pool is supplied; ' +
                'install it with: npm install pg — or pass your own pool: openPostgresAuthStore({ pool })'
            )
        }
        throw err
    }
}

// Table names cannot be bound parameters, so validate then quote.
const quoteTableName = (tableName) => {
    if (typeof tableName !== 'string' ||
        !/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(tableName)) {
        throw new Error(
            `openPostgresAuthStore tableName must be a plain identifier, optionally schema-qualified ` +
            `(e.g. 'auth_state' or 'whatsapp.auth_state'); got ${JSON.stringify(tableName)}`
        )
    }
    return tableName.split('.').map(part => `"${part}"`).join('.')
}

const openPostgresAuthStore = async (input, options = {}) => {
    if (typeof input === 'string') options = { ...options, connectionString: input }
    else if (input && typeof input.query === 'function') options = { ...options, pool: input }
    else if (input && typeof input === 'object') options = { ...input, ...options }
    else if (input !== undefined) {
        throw new Error('openPostgresAuthStore expects a connectionString, { pool }, { connectionString } or a pg Pool')
    }
    const { pool: givenPool, connectionString, namespace } = options
    if (givenPool && connectionString) {
        throw new Error('openPostgresAuthStore: pass either { pool } or a connectionString, not both')
    }
    if (!givenPool && !connectionString) {
        throw new Error(
            'openPostgresAuthStore expects a connectionString, { pool } or { connectionString }; ' +
            'e.g. openPostgresAuthStore(process.env.DATABASE_URL) or openPostgresAuthStore({ pool })'
        )
    }
    if (givenPool && typeof givenPool.query !== 'function') {
        throw new Error('openPostgresAuthStore pool must be a pg Pool (an object with a query(text, params) method)')
    }
    if (connectionString !== undefined && (typeof connectionString !== 'string' || !connectionString)) {
        throw new Error('openPostgresAuthStore connectionString must be a non-empty string')
    }
    if (namespace !== undefined && (typeof namespace !== 'string' || !namespace)) {
        throw new Error('openPostgresAuthStore namespace must be a non-empty string')
    }
    const table = quoteTableName(options.tableName ?? 'auth_state')
    // #3554/#3639: bound every query/connect so a dead connection cannot
    // hang the store forever (default 60s; queryTimeoutMs: 0 disables).
    const queryTimeoutMs = options.queryTimeoutMs ?? 60000
    const withTimeout = (promise, what) => {
        if (!queryTimeoutMs) return promise
        let timer
        return Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(
                new Error(`openPostgresAuthStore ${what} timed out after ${queryTimeoutMs}ms`),
                { code: 'MBAILEYS_PG_TIMEOUT' })), queryTimeoutMs)
            timer.unref?.()
        })]).finally(() => clearTimeout(timer))
    }
    const query = (exec, text, params) => withTimeout(
        Promise.resolve().then(() => exec.query(text, params)), 'query')
    const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(options)
    const prefix = namespace ? `${namespace}:` : ''
    const docId = (id) => `${prefix}${id}`

    let pool = givenPool
    let ownPool = false
    if (!pool) {
        const Pool = options.Pool ?? loadPgPool()
        if (typeof Pool !== 'function') {
            throw new Error('openPostgresAuthStore Pool option must be the pg Pool constructor')
        }
        pool = new Pool({ ...(options.poolOptions || {}), connectionString })
        ownPool = true
    }
    const close = async () => {
        // A caller-supplied pool is the caller's to end; only a pool this
        // store created from a connectionString is ended here.
        if (ownPool && typeof pool.end === 'function') await pool.end()
    }

    const serialize = (key, value) => JSON.stringify(
        encryptionKey ? auth_encryption_1.encryptAuthValue(value, key, encryptionKey, generics_1.BufferJSON.replacer) : value,
        generics_1.BufferJSON.replacer)
    const deserialize = (key, text, meta) => {
        const parsed = JSON.parse(text, generics_1.BufferJSON.reviver)
        if (meta) meta.encrypted = auth_encryption_1.isEncryptedAuthValue(parsed)
        return auth_encryption_1.decryptAuthValue(parsed, key, encryptionKey, generics_1.BufferJSON.reviver)
    }
    const read = async (key, meta) => {
        const { rows } = await query(pool, `SELECT value FROM ${table} WHERE key = $1`, [key])
        if (!rows.length) return undefined
        if (meta) meta.exists = true
        return deserialize(key, rows[0].value, meta)
    }
    const upsertMany = async (exec, entries) => {
        for (let i = 0; i < entries.length; i += CHUNK) {
            const chunk = entries.slice(i, i + CHUNK)
            const values = chunk.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(', ')
            await query(exec, 
                `INSERT INTO ${table} (key, value) VALUES ${values} ` +
                'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
                chunk.flat())
        }
    }
    const deleteMany = async (exec, keys) => {
        for (let i = 0; i < keys.length; i += CHUNK) {
            await query(exec, `DELETE FROM ${table} WHERE key = ANY($1::text[])`, [keys.slice(i, i + CHUNK)])
        }
    }
    const write = (key, value) => value === null || value === undefined
        ? deleteMany(pool, [key])
        : upsertMany(pool, [[key, serialize(key, value)]])

    let creds
    try {
        await query(pool, `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
        const credsKey = docId('creds')
        const credsMeta = {}
        creds = await read(credsKey, credsMeta)
        if (credsMeta.exists) {
            // F16: present-but-null/primitive creds are corruption, not absence
            creds = auth_encryption_1.assertValidCreds(creds, 'PostgreSQL auth table')
            if (encryptionKey && !credsMeta.encrypted) await write(credsKey, creds) // F3 migration
        } else {
            creds = auth_utils_1.initAuthCreds()
            // Two processes opening a fresh table at once must not each mint
            // an identity: first insert wins, the loser re-reads the winner.
            const { rows } = await query(pool, 
                `INSERT INTO ${table} (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING key`,
                [credsKey, serialize(credsKey, creds)])
            if (!rows.length) {
                creds = auth_encryption_1.assertValidCreds(await read(credsKey), 'PostgreSQL auth table')
            }
        }
    } catch (err) {
        // Do not leak a pool we created when the open itself fails.
        try { await close() } catch {}
        throw err
    }

    const saveCreds = () => write(docId('creds'), creds)
    return {
        state: {
            creds,
            keys: {
                // get contract (all stores): missing ids are OMITTED,
                // never present-with-null
                get: async (type, ids) => {
                    const dict = {}
                    for (let i = 0; i < ids.length; i += CHUNK) {
                        const chunk = ids.slice(i, i + CHUNK)
                        const { rows } = await query(pool, 
                            `SELECT key, value FROM ${table} WHERE key = ANY($1::text[])`,
                            [chunk.map(id => docId(`${type}:${id}`))])
                        for (const row of rows) {
                            let value = deserialize(row.key, row.value)
                            if (value !== null && value !== undefined) {
                                if (type === 'app-state-sync-key') value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
                                dict[row.key.slice(prefix.length + type.length + 1)] = value
                            }
                        }
                    }
                    return dict
                },
                set: async (data) => {
                    const upserts = []
                    const deletes = []
                    for (const type in data) {
                        for (const id in data[type]) {
                            const key = docId(`${type}:${id}`)
                            const value = data[type][id]
                            // only null/undefined deletes; falsy values are values
                            if (value === null || value === undefined) deletes.push(key)
                            else upserts.push([key, serialize(key, value)])
                        }
                    }
                    if (!upserts.length && !deletes.length) return
                    const run = async (exec) => {
                        if (upserts.length) await upsertMany(exec, upserts)
                        if (deletes.length) await deleteMany(exec, deletes)
                    }
                    // One transaction per set() when the pool can hand out a
                    // client (real pg Pool); a query-only wrapper still works,
                    // just without atomicity.
                    if (typeof pool.connect !== 'function') return run(pool)
                    const client = await withTimeout(Promise.resolve().then(() => pool.connect()), 'connect')
                    // #3639: a client error while checked out must not crash
                    // the process as an unhandled 'error' event.
                    const onClientError = (err) => { releaseError = releaseError || err }
                    client.on?.('error', onClientError)
                    let releaseError
                    try {
                        await query(client, 'BEGIN')
                        await run(client)
                        await query(client, 'COMMIT')
                    } catch (err) {
                        try {
                            await query(client, 'ROLLBACK')
                        } catch (rb) {
                            // Connection state unknown: destroy it instead of
                            // returning it to the pool.
                            releaseError = rb
                        }
                        throw err
                    } finally {
                        client.removeListener?.('error', onClientError)
                        client.release?.(releaseError)
                    }
                },
                listIds: async function* (type) {
                    const typePrefix = docId(`${type}:`)
                    const { rows } = await query(pool, 
                        `SELECT key FROM ${table} WHERE substr(key, 1, $1) = $2`,
                        [typePrefix.length, typePrefix])
                    for (const row of rows) yield row.key.slice(typePrefix.length)
                },
                // Clear this auth state's known key rows only; creds (the
                // identity), other namespaces and foreign rows survive.
                clear: async () => {
                    const conditions = KNOWN_KEY_TYPES.map((_, i) => `substr(key, 1, $${i * 2 + 1}) = $${i * 2 + 2}`)
                    const params = KNOWN_KEY_TYPES.flatMap(type => {
                        const typePrefix = docId(`${type}:`)
                        return [typePrefix.length, typePrefix]
                    })
                    await query(pool, `DELETE FROM ${table} WHERE ${conditions.join(' OR ')}`, params)
                }
            }
        },
        saveCreds,
        saveState: saveCreds,
        close
    }
}
// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.openPostgresAuthStore = openPostgresAuthStore
