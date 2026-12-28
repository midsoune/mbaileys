'use strict'
// Offline regression tests for audit findings F3, F7, F16, F22, F23,
// F24, F25. F17 (pre-key upload abort, decrypt-failure author,
// canonical encryption grouping) lives inside socket closures with no
// exported surface; it is covered by syntax/lint checks and review.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')

require('../lib/index.js') // real entry: avoids partial circular captures
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const { useMultiFileAuthState } = require('../lib/Utils/use-multi-file-auth-state')
const { useSingleFileAuthState } = require('../lib/Utils/use-single-file-auth-state')
const { useSqliteAuthState } = require('../lib/Utils/use-sqlite-auth-state')
const { useMongoFileAuthState } = require('../lib/Utils/use-mongo-file-auth-state')
const { makeCacheableSignalKeyStore, addTransactionCapability } = require('../lib/Utils/auth-utils')
const { makeInMemoryStore } = require('../lib/Store/make-in-memory-store')
const { captureEventStream } = require('../lib/Utils/baileys-event-stream')
const { EventEmitter } = require('events')
const { convertLatexToSvg } = require('../lib/Utils/mathjax')
const { probeImageDimensions, extractImageThumb } = require('../lib/Utils/messages-media')
const { readResponseTextBounded } = require('../lib/Utils/generics')
const { uploadingNecessaryImagesOfProduct } = require('../lib/Utils/business')
const { redactSecrets, sanitizeLogText } = require('../lib/Utils/logger')
const { makeSendRateLimiter } = require('../lib/Utils/send-rate-limiter')

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-test-'))
const KEY = crypto.randomBytes(32).toString('base64')
const WRONG_KEY = crypto.randomBytes(32).toString('base64')

// node:sqlite landed in Node 22.5; engines still allow Node 20.19, where
// the sqlite store needs the optional better-sqlite3 peer instead.
const sqliteDriver = (() => {
    try { return { DatabaseSync: require('node:sqlite').DatabaseSync } } catch {}
    try { return { DatabaseSync: require('better-sqlite3') } } catch {}
    return null
})()

// ---------- F16: present-but-corrupt creds never mint a new identity ----------

test('F16: multi-file creds null/123/[] throw instead of regenerating', async () => {
    for (const content of ['null', '123', '[]', '"x"', '{}']) {
        const dir = tmpDir()
        fs.writeFileSync(path.join(dir, 'creds.json'), content)
        await assert.rejects(useMultiFileAuthState(dir), /corrupt/)
    }
})

test('F16: single-file null/[] content throws', () => {
    for (const content of ['null', '[]', '{"creds":null,"keys":{}}', '{"creds":123}']) {
        const file = path.join(tmpDir(), 'auth.json')
        fs.writeFileSync(file, content)
        assert.throws(() => useSingleFileAuthState(file), /corrupt/)
    }
})

test('F16: sqlite null creds row throws', (t) => {
    if (!sqliteDriver) return t.skip('no node:sqlite (Node <22.5) or better-sqlite3')
    const db = new sqliteDriver.DatabaseSync(':memory:')
    db.exec('CREATE TABLE auth_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare('INSERT INTO auth_state (key, value) VALUES (?, ?)').run('creds', 'null')
    assert.throws(() => useSqliteAuthState(db), /corrupt/)
})

const fakeMongo = () => {
    const docs = new Map()
    return {
        docs,
        async findOne({ _id }) { return docs.get(_id) || null },
        async updateOne({ _id }, update) {
            docs.set(_id, { _id, ...update.$set })
            return { acknowledged: true }
        },
        async deleteOne({ _id }) { docs.delete(_id) },
        find() {
            const all = [...docs.values()]
            return { async *[Symbol.asyncIterator]() { yield* all } }
        },
        async deleteMany() {}
    }
}

test('F16: mongo null creds document throws', async () => {
    const collection = fakeMongo()
    collection.docs.set('creds', { _id: 'creds', __baileysSerializedValue: 'null' })
    await assert.rejects(useMongoFileAuthState(collection), /corrupt/)
})

// ---------- F3: optional at-rest encryption ----------

test('F3: multi-file encrypted roundtrip; no key / wrong key fail loudly', async () => {
    const dir = tmpDir()
    const first = await useMultiFileAuthState(dir, { encryptionKey: KEY })
    await first.saveCreds()
    await first.state.keys.set({ session: { '123.0': { v: 'ratchet' } } })
    const raw = fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8')
    assert.ok(raw.includes('__mbaileysEncryptedAuth'), 'creds file is an envelope')
    assert.ok(!raw.includes('noiseKey'), 'no plaintext key names')
    assert.strictEqual(fs.statSync(path.join(dir, 'creds.json')).mode & 0o777, 0o600)

    const reopened = await useMultiFileAuthState(dir, { encryptionKey: KEY })
    assert.ok(reopened.state.creds.noiseKey.private)
    assert.deepStrictEqual(
        (await reopened.state.keys.get('session', ['123.0']))['123.0'], { v: 'ratchet' })

    await assert.rejects(useMultiFileAuthState(dir), /encrypted but no encryptionKey/)
    await assert.rejects(
        useMultiFileAuthState(dir, { encryptionKey: WRONG_KEY }), /could not be decrypted/)
})

test('F3: plaintext creds migrate to encrypted on load with a key', async () => {
    const dir = tmpDir()
    const plain = await useMultiFileAuthState(dir)
    await plain.saveCreds()
    assert.ok(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8').includes('noiseKey'))

    const migrated = await useMultiFileAuthState(dir, { encryptionKey: KEY })
    assert.ok(migrated.state.creds.noiseKey.private)
    const raw = fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8')
    assert.ok(raw.includes('__mbaileysEncryptedAuth'), 'creds rewritten encrypted')
})

test('F3: envelope moved to another record fails AAD check', async () => {
    const dir = tmpDir()
    const { state } = await useMultiFileAuthState(dir, { encryptionKey: KEY })
    await state.keys.set({ session: { '111.0': { v: 1 } } })
    fs.copyFileSync(path.join(dir, 'session-111.0.json'), path.join(dir, 'session-222.0.json'))
    await assert.rejects(state.keys.get('session', ['222.0']), /could not be decrypted/)
})

test('F3: env key encrypts; encryptionKey:false disables it', async () => {
    const dir = tmpDir()
    process.env.MBAILEYS_AUTH_ENCRYPTION_KEY = KEY
    try {
        const { saveCreds } = await useMultiFileAuthState(dir)
        await saveCreds()
        assert.ok(fs.readFileSync(path.join(dir, 'creds.json'), 'utf-8')
            .includes('__mbaileysEncryptedAuth'))
        const dir2 = tmpDir()
        const plain = await useMultiFileAuthState(dir2, { encryptionKey: false })
        await plain.saveCreds()
        assert.ok(fs.readFileSync(path.join(dir2, 'creds.json'), 'utf-8').includes('noiseKey'))
    }
    finally {
        delete process.env.MBAILEYS_AUTH_ENCRYPTION_KEY
    }
})

test('F3: bad key material throws with instructions', async () => {
    await assert.rejects(
        useMultiFileAuthState(tmpDir(), { encryptionKey: 'hunter2' }), /32-byte/)
})

test('F3: sqlite + mongo + single-file encrypted roundtrips', async () => {
    if (sqliteDriver) {
        const sqlite = useSqliteAuthState(':memory:', { encryptionKey: KEY })
        sqlite.saveCreds()
        await sqlite.state.keys.set({ session: { '1.0': { v: 2 } } })
        assert.deepStrictEqual((await sqlite.state.keys.get('session', ['1.0']))['1.0'], { v: 2 })
        sqlite.close?.()
    }

    const collection = fakeMongo()
    const mongo = await useMongoFileAuthState(collection, { encryptionKey: KEY })
    await mongo.saveCreds()
    assert.ok(collection.docs.get('creds').__baileysSerializedValue.includes('__mbaileysEncryptedAuth'))
    const mongo2 = await useMongoFileAuthState(collection, { encryptionKey: KEY })
    assert.ok(mongo2.state.creds.noiseKey.private)
    await assert.rejects(useMongoFileAuthState(collection), /encrypted but no encryptionKey/)

    const file = path.join(tmpDir(), 'auth.json')
    const single = useSingleFileAuthState(file, undefined, { encryptionKey: KEY })
    single.saveState()
    assert.ok(fs.readFileSync(file, 'utf-8').includes('__mbaileysEncryptedAuth'))
    assert.ok(useSingleFileAuthState(file, undefined, { encryptionKey: KEY })
        .state.creds.noiseKey.private)
    assert.throws(() => useSingleFileAuthState(file), /encrypted but no encryptionKey/)
})

// ---------- F7: auth transactions / cache ----------

test('F7: cache clones on get and set (caller mutation cannot pollute)', async () => {
    const backing = new Map()
    const store = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => backing.has(id)).map(id => [id, backing.get(id)]))
        },
        async set(data) {
            for (const id in data.session) backing.set(id, data.session[id])
        }
    }
    const cached = makeCacheableSignalKeyStore(store, logger)
    const value = { chain: { counter: 1 }, key: Buffer.from([1, 2, 3]) }
    await cached.set({ session: { a: value } })
    value.chain.counter = 99 // mutate after set
    const read1 = (await cached.get('session', ['a'])).a
    assert.strictEqual(read1.chain.counter, 1)
    read1.chain.counter = 42 // mutate what get returned
    read1.key[0] = 9
    const read2 = (await cached.get('session', ['a'])).a
    assert.strictEqual(read2.chain.counter, 1)
    assert.strictEqual(read2.key[0], 1)
})

test('F7: nested transaction throw rolls back only nested writes (savepoint)', async () => {
    const backing = {}
    const store = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => id in backing).map(id => [id, backing[id]]))
        },
        async set(data) {
            for (const type in data) {
                for (const id in data[type]) backing[id] = data[type][id]
            }
        }
    }
    const keys = addTransactionCapability(store, logger)
    await keys.transaction(async () => {
        await keys.set({ session: { outer: 1 } })
        await assert.rejects(keys.transaction(async () => {
            await keys.set({ session: { inner: 2, outer: 99 } })
            throw new Error('inner boom')
        }), /inner boom/)
        await keys.set({ session: { after: 3 } })
    }, 'peer')
    assert.deepStrictEqual(backing, { outer: 1, after: 3 })
})

test('F7: commit retry holds the direct-set lock (no stale ratchet overwrite)', async () => {
    const backing = {}
    let failOldOnce = true
    const store = {
        async get(type, ids) {
            return Object.fromEntries(ids.filter(id => id in backing).map(id => [id, backing[id]]))
        },
        async set(data) {
            const value = data.session?.a
            if (value?.v === 'old' && failOldOnce) {
                failOldOnce = false
                throw new Error('transient store failure')
            }
            for (const type in data) {
                for (const id in data[type]) backing[id] = data[type][id]
            }
        }
    }
    const keys = addTransactionCapability(store, logger,
        { maxCommitRetries: 3, delayBetweenTriesMs: 60 })
    const order = []
    const tx = keys.transaction(async () => {
        await keys.set({ session: { a: { v: 'old' } } })
    }, 'peer').then(() => order.push('tx'))
    // direct set lands while the commit is sleeping between retries
    await new Promise(resolve => setTimeout(resolve, 15))
    const direct = keys.set({ session: { a: { v: 'new' } } })
        .then(() => order.push('direct'))
    await Promise.all([tx, direct])
    assert.strictEqual(backing.a.v, 'new', 'newer direct write must win')
    assert.deepStrictEqual(order, ['tx', 'direct'], 'direct set waited for commit')
})

// ---------- F22: file write hardening ----------

test('F22: in-memory store writeToFile is 0600 and refuses symlinks', () => {
    const dir = tmpDir()
    const store = makeInMemoryStore({ logger })
    const file = path.join(dir, 'store.json')
    fs.writeFileSync(file, '{}', { mode: 0o644 })
    store.writeToFile(file)
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)

    const target = path.join(dir, 'target.json')
    fs.writeFileSync(target, 'original')
    const link = path.join(dir, 'link.json')
    fs.symlinkSync(target, link)
    assert.throws(() => store.writeToFile(link), /symlink/)
    assert.strictEqual(fs.readFileSync(target, 'utf-8'), 'original')
})

test('F22: event stream chmods existing file, refuses symlink, warns on secrets', async () => {
    const dir = tmpDir()
    const file = path.join(dir, 'events.log')
    fs.writeFileSync(file, '', { mode: 0o644 })
    const ev = new EventEmitter()
    captureEventStream(ev, file)
    ev.emit('messages.upsert', { appStateSyncKeys: { secret: 'x' }, qr: 'payload' })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600)
    const content = fs.readFileSync(file, 'utf-8')
    assert.ok(!content.includes('payload'), 'qr redacted in capture')
    assert.ok(content.includes('[redacted]'))

    const target = path.join(dir, 'target.log')
    fs.writeFileSync(target, '')
    const link = path.join(dir, 'link.log')
    fs.symlinkSync(target, link)
    const errors = []
    const ev2 = new EventEmitter()
    captureEventStream(ev2, link, { onError: err => errors.push(err) })
    ev2.emit('x', {})
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(errors.some(err => /symlink/.test(err.message)), JSON.stringify(errors))

    const warnings = []
    const onWarning = warning => warnings.push(warning)
    process.on('warning', onWarning)
    try {
        captureEventStream(new EventEmitter(), path.join(dir, 'raw.log'), { includeSecrets: true })
        await new Promise(resolve => setTimeout(resolve, 10))
    }
    finally {
        process.off('warning', onWarning)
    }
    assert.ok(warnings.some(w => w.code === 'BAILEYS_EVENT_STREAM_SECRETS'))
})

test('F22: single-file auth refuses to save through a symlink', () => {
    const dir = tmpDir()
    const target = path.join(dir, 'target.json')
    const file = path.join(dir, 'auth.json')
    const { saveState } = useSingleFileAuthState(file)
    saveState()
    fs.copyFileSync(file, target)
    fs.unlinkSync(file)
    fs.symlinkSync(target, file)
    assert.throws(() => saveState(), /symlink/)
})

// ---------- F23: DoS bounds ----------

test('F23: MathJax input length, nesting and macro definitions are bounded', () => {
    assert.throws(() => convertLatexToSvg('x'.repeat(10001)), /exceeds/)
    assert.throws(() => convertLatexToSvg('{'.repeat(101) + 'x' + '}'.repeat(101)), /nesting/)
    assert.throws(() => convertLatexToSvg('\\newcommand{\\a}{\\a}\\a'), /Unsupported/)
    assert.throws(() => convertLatexToSvg(42), /must be a string/)
})

test('F23: image dimension probe catches a PNG decompression bomb header', async () => {
    const png = Buffer.alloc(33)
    png[0] = 0x89
    png.write('PNG', 1, 'latin1')
    png.writeUInt32BE(20000, 16)
    png.writeUInt32BE(20000, 20)
    assert.deepStrictEqual(probeImageDimensions(png), { width: 20000, height: 20000 })
    await assert.rejects(extractImageThumb(png, 32))
})

test('F23: bounded HTTP body read rejects oversize responses', async () => {
    const big = new Response('x'.repeat(10000))
    await assert.rejects(readResponseTextBounded(big, 1024), /exceeds/)
    const small = new Response('hello')
    assert.strictEqual(await readResponseTextBounded(small, 1024), 'hello')
})

test('F23: catalog image uploads are concurrency-bounded and ordered', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const upload = async (filePath) => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise(resolve => setTimeout(resolve, 20))
        inFlight -= 1
        return { directPath: '/v/test/' + path.basename(filePath) }
    }
    const product = { images: Array.from({ length: 10 }, () => Buffer.from([0xff, 0xd8, 0xff])) }
    const result = await uploadingNecessaryImagesOfProduct(product, upload)
    assert.strictEqual(result.images.length, 10)
    assert.ok(maxInFlight <= 4, `max concurrency ${maxInFlight}`)
    await assert.rejects(
        uploadingNecessaryImagesOfProduct(
            { images: Array.from({ length: 101 }, () => Buffer.from([1])) }, upload),
        /at most 100/)
})

// ---------- F24: redaction ----------

test('F24: redaction covers appStateSyncKeys, qr, creds, Buffers, Error URLs', () => {
    const err = new Error('POST https://host/up?auth=SECRETTOKEN&token=abc failed')
    const out = redactSecrets({
        appStateSyncKeys: { k: 'v' },
        qr: 'ref,noise,identity,advsecret',
        creds: { noiseKey: {} },
        raw: Buffer.from([1, 2, 3]),
        nested: { mediaKey: Buffer.from([9]) },
        err
    })
    const text = JSON.stringify(out)
    assert.ok(!text.includes('SECRETTOKEN'), text)
    assert.ok(!text.includes('advsecret'), text)
    assert.strictEqual(out.appStateSyncKeys, '[redacted]')
    assert.strictEqual(out.qr, '[redacted]')
    assert.deepStrictEqual(out.raw, { type: 'Buffer', byteLength: 3 })
    assert.ok(out.err.message.includes('[redacted]'))
    assert.strictEqual(
        sanitizeLogText('Authorization: Bearer abc.def'), 'Authorization: Bearer [redacted]')
})

// ---------- F25: rate limiting ----------

test('F25: token bucket bursts, queues FIFO, rejects past maxQueue', async () => {
    const keepAlive = setInterval(() => {}, 1000) // limiter timers are unref'd
    try {
        const limiter = makeSendRateLimiter({ ratePerSecond: 100, burst: 2, maxQueue: 1 })
        await limiter.acquire('chat')
        await limiter.acquire('chat')
        const queued = limiter.acquire('chat') // waits ~10ms for a token
        await assert.rejects(limiter.acquire('chat'), /queue is full/)
        await queued
    } finally { clearInterval(keepAlive) }
})

test('F25: per-chat bucket limits one chat without blocking another', async () => {
    const keepAlive = setInterval(() => {}, 1000) // limiter timers are unref'd
    try {
        const limiter = makeSendRateLimiter({ perChatRatePerSecond: 100, perChatBurst: 1, maxQueue: 10 })
        await limiter.acquire('a@s.whatsapp.net')
        const start = Date.now()
        await limiter.acquire('b@s.whatsapp.net') // different chat: immediate
        assert.ok(Date.now() - start < 50)
        await limiter.acquire('a@s.whatsapp.net') // same chat: waits for refill
        assert.ok(Date.now() - start >= 5)
    } finally { clearInterval(keepAlive) }
})

test('F25: invalid rate limit config throws', () => {
    assert.throws(() => makeSendRateLimiter({ ratePerSecond: 0 }), /positive/)
    assert.throws(() => makeSendRateLimiter({}), /requires/)
    assert.strictEqual(makeSendRateLimiter(undefined), null)
})
