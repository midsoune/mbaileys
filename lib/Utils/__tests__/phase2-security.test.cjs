'use strict'
// Phase 2 slice C regression tests: SPR restrict-before-send + membership,
// media SSRF guards, noise fail-closed framing, event-buffer flush
// reentrancy/loss, auth-store cross-tenant clear, log redaction.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const http = require('http')
const Module = require('module')

const { sendPrivateRelay } = require('../../Socket/send-private-relay')
const { makeNoiseHandler } = require('../noise-handler')
const { Curve } = require('../crypto')
const { makeEventBuffer } = require('../event-buffer')
const { getHttpStream, getStream, getFile, extractVideoThumb, toBuffer } = require('../messages-media')
const { useMongoFileAuthState } = require('../use-mongo-file-auth-state')
const { useMultiFileAuthState } = require('../use-multi-file-auth-state')
const logger = require('../logger').default

const silentLogger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {},
  child() { return silentLogger }
}

// ── SPR ──────────────────────────────────────────────────────────────
const GROUP = '120363000000000000@g.us'
const ME = '999@s.whatsapp.net'
const ALICE = '111@s.whatsapp.net'
const BOB = '222@s.whatsapp.net'
const OUTSIDER = '333@s.whatsapp.net'

function makeSock(events, { persistFails = false } = {}) {
  return {
    user: { id: ME },
    authState: {
      creds: { account: undefined },
      keys: {
        get: async () => ({}),
        set: async () => {
          events.push('persist-restriction')
          if (persistFails) throw new Error('store down')
        }
      }
    },
    messageRetryManager: {
      restrictRetry: (to, id, list) => events.push(`restrict:${list === null ? 'null' : list.length}`)
    },
    cachedGroupMetadata: async () => ({
      addressingMode: 'pn',
      participants: [{ id: ME }, { id: ALICE }, { id: BOB }]
    }),
    getUSyncDevices: async (jids) => jids.map(jid => ({
      user: jid.split('@')[0], device: 0, jid, wireJid: jid
    })),
    createParticipantNodes: async (recipients) => ({
      nodes: recipients.map(jid => ({ tag: 'to', attrs: { jid }, content: [] })),
      shouldIncludeDeviceIdentity: false
    }),
    sendNode: async () => { events.push('send') }
  }
}

test('SPR shared path restricts retry audience (persisted) before sending', async () => {
  const events = []
  const shared = { conversation: 'hello' }
  const result = await sendPrivateRelay(makeSock(events), GROUP, [
    { jid: ALICE, message: shared },
    { jid: BOB, message: shared }
  ])
  assert.equal(result.path, 'shared')
  assert.ok(events.indexOf('persist-restriction') > -1, events.join(','))
  assert.ok(events.indexOf('persist-restriction') < events.indexOf('send'), events.join(','))
  assert.ok(events.some(e => e.startsWith('restrict:')), events.join(','))
})

test('SPR personalized path restricts (null audience) before sending', async () => {
  const events = []
  const result = await sendPrivateRelay(makeSock(events), GROUP, [
    { jid: ALICE, message: { conversation: 'for alice' } },
    { jid: BOB, message: { conversation: 'for bob' } }
  ], { batchDelayMs: 0 })
  assert.equal(result.path, 'personalized')
  assert.ok(events.includes('restrict:null'), events.join(','))
  assert.ok(events.indexOf('persist-restriction') < events.indexOf('send'), events.join(','))
})

test('SPR fails closed when restriction cannot be persisted', async () => {
  const events = []
  const shared = { conversation: 'hello' }
  await assert.rejects(
    sendPrivateRelay(makeSock(events, { persistFails: true }), GROUP, [
      { jid: ALICE, message: shared }
    ]),
    /store down/
  )
  assert.ok(!events.includes('send'), events.join(','))
})

test('SPR refuses non-member targets', async () => {
  const events = []
  const shared = { conversation: 'hello' }
  await assert.rejects(
    sendPrivateRelay(makeSock(events), GROUP, [{ jid: OUTSIDER, message: shared }]),
    /fora do grupo/
  )
  assert.ok(!events.includes('send'), events.join(','))
})

test('SPR fails closed when group membership cannot be verified', async () => {
  const events = []
  const sock = makeSock(events)
  sock.cachedGroupMetadata = async () => { throw new Error('no metadata') }
  sock.groupMetadata = async () => { throw new Error('no metadata') }
  const shared = { conversation: 'hello' }
  await assert.rejects(
    sendPrivateRelay(sock, GROUP, [{ jid: ALICE, message: shared }]),
    /verificar os membros/
  )
  assert.ok(!events.includes('send'), events.join(','))
})

// ── noise handler ────────────────────────────────────────────────────
function makeNoise() {
  return makeNoiseHandler({
    keyPair: Curve.generateKeyPair(),
    NOISE_HEADER: Buffer.from('WA\x06\x03', 'latin1'),
    logger: silentLogger
  })
}
const frameOf = (payload) => {
  const header = Buffer.alloc(3)
  header.writeUInt8(payload.length >> 16, 0)
  header.writeUInt16BE(payload.length & 65535, 1)
  return Buffer.concat([header, payload])
}

test('noise: zero-length frame fails closed instead of stalling', async () => {
  const noise = makeNoise()
  const seen = []
  await assert.rejects(
    noise.decodeFrame(Buffer.concat([Buffer.from([0, 0, 0]), frameOf(Buffer.from('x'))]),
      f => seen.push(f)),
    /zero-length/
  )
  // destroyed: later bytes are not parsed as fresh frames
  await noise.decodeFrame(frameOf(Buffer.from('y')), f => seen.push(f))
  assert.equal(seen.length, 0)
})

test('noise: over-cap buffer fails closed instead of clearing and resyncing', async () => {
  const noise = makeNoise()
  await assert.rejects(
    noise.decodeFrame(Buffer.alloc(10 * 1024 * 1024 + 1), () => {}),
    /exceeded max size/
  )
  assert.throws(() => noise.encodeFrame(Buffer.from('x')), /destroyed/)
})

test('noise: oversize encode throws before advancing state', async () => {
  const noise = makeNoise()
  assert.throws(() => noise.encodeFrame(Buffer.alloc(0x1000000)), /exceeds/)
  // intro header still sent on the first successful frame
  const frame = noise.encodeFrame(Buffer.from('hi'))
  assert.equal(frame.subarray(0, 4).toString('latin1'), 'WA\x06\x03')
})

test('noise: throwing frame handler does not strand buffered frames', async () => {
  const noise = makeNoise()
  const seen = []
  await noise.decodeFrame(
    Buffer.concat([frameOf(Buffer.from('a')), frameOf(Buffer.from('b'))]),
    (f) => { seen.push(f.toString()); throw new Error('listener boom') }
  )
  assert.deepEqual(seen, ['a', 'b'])
})

test('noise: concurrent decodeFrame calls are serialized in order', async () => {
  const noise = makeNoise()
  const seen = []
  await Promise.all([
    noise.decodeFrame(frameOf(Buffer.from('1')), f => seen.push(f.toString())),
    noise.decodeFrame(frameOf(Buffer.from('2')), f => seen.push(f.toString()))
  ])
  assert.deepEqual(seen, ['1', '2'])
})

// ── event buffer ─────────────────────────────────────────────────────
const msg = (id) => ({
  key: { remoteJid: ALICE, id, fromMe: false },
  message: { conversation: 'x' },
  messageTimestamp: 1
})

test('event-buffer: reentrant emit during flush keeps order after held events', () => {
  const ev = makeEventBuffer(silentLogger)
  const order = []
  ev.on('messages.upsert', () => {
    order.push('messages')
    ev.emit('connection.update', { connection: 'open' })
  })
  ev.on('chats.clear', () => order.push('clear'))
  ev.on('connection.update', () => order.push('connection'))
  ev.buffer()
  ev.emit('messages.upsert', { type: 'notify', messages: [msg('1')] })
  ev.emit('chats.clear', ['chat'])
  ev.flush()
  assert.deepEqual(order, ['messages', 'clear', 'connection'])
})

test('event-buffer: listener throw during flush still delivers held events', () => {
  const ev = makeEventBuffer(silentLogger)
  const seen = []
  ev.on('messages.upsert', () => { throw new Error('listener boom') })
  ev.on('chats.clear', () => seen.push('clear'))
  ev.buffer()
  ev.emit('messages.upsert', { type: 'notify', messages: [msg('1')] })
  ev.emit('chats.clear', ['chat'])
  assert.throws(() => ev.flush(), /listener boom/)
  assert.deepEqual(seen, ['clear'])
  // nothing is redelivered by a later flush
  ev.buffer()
  assert.equal(ev.flush(), true)
  assert.deepEqual(seen, ['clear'])
})

test('event-buffer: removeAllListeners(name) keeps buffered state and dispatcher', () => {
  const ev = makeEventBuffer(silentLogger)
  const seen = []
  ev.buffer()
  ev.emit('messages.upsert', { type: 'notify', messages: [msg('1')] })
  ev.removeAllListeners('messages.upsert')
  ev.on('messages.upsert', ({ messages }) => seen.push(messages[0].key.id))
  ev.flush()
  assert.deepEqual(seen, ['1'])
})

test('event-buffer: messages.delete purges history/reactions/receipts', () => {
  const ev = makeEventBuffer(silentLogger)
  const seen = {}
  ev.on('messaging-history.set', (data) => { seen.history = data.messages.length })
  ev.on('messages.delete', (data) => { seen.deleted = data.keys.length })
  ev.buffer()
  ev.emit('messaging-history.set', {
    chats: [], contacts: [], messages: [msg('1')], isLatest: false
  })
  ev.emit('messages.delete', { keys: [msg('1').key] })
  ev.flush()
  assert.equal(seen.history, 0)
  assert.equal(seen.deleted, 1)
})

// ── media SSRF guards ────────────────────────────────────────────────
test('media: URL fetch refuses loopback, explicit opt-out and local files still work', async (t) => {
  const server = http.createServer((req, res) => { res.end('hello-media') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/x.bin`

  await assert.rejects(getHttpStream(url), /public address/)
  await assert.rejects(getFile(url), /public address/)
  await assert.rejects(getStream({ url }), /public address/)

  const stream = await getHttpStream(url, { allowNonPublicUrl: true })
  assert.equal((await toBuffer(stream)).toString(), 'hello-media')

  // legitimate local file API is preserved
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2-media-'))
  const file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, 'local-data')
  const { stream: fileStream, type } = await getStream({ url: file })
  assert.equal(type, 'file')
  assert.equal((await toBuffer(fileStream)).toString(), 'local-data')
  assert.equal((await getFile(file)).data.toString(), 'local-data')
  assert.equal((await getFile(`file://${file}`)).data.toString(), 'local-data')
})

test('media: ffmpeg thumbnail input refuses non-http schemes and private URLs', async () => {
  await assert.rejects(extractVideoThumb('file:///etc/passwd'), /file path or an http/)
  await assert.rejects(extractVideoThumb('concat:/etc/passwd'), /file path or an http/)
  await assert.rejects(extractVideoThumb('http://169.254.169.254/latest/meta-data'), /public address/)
})

// ── auth stores ──────────────────────────────────────────────────────
function fakeMongo(docs) {
  const match = (id, cond) => {
    if (cond.$regex) return new RegExp(cond.$regex).test(id)
    if (cond.$in) return cond.$in.includes(id)
    if (cond.$ne) return id !== cond.$ne
    return id === cond
  }
  const matches = (id, query) => {
    if (query.$and) return query.$and.every(q => matches(id, q))
    if (query.$or) return query.$or.some(q => matches(id, q))
    return match(id, query._id)
  }
  return {
    docs,
    findOne: async ({ _id }) => docs.get(_id) || null,
    updateOne: async ({ _id }, update) => { docs.set(_id, { _id, ...update.$set }) },
    deleteOne: async ({ _id }) => { docs.delete(_id) },
    deleteMany: async (query) => {
      for (const id of [...docs.keys()]) if (matches(id, query)) docs.delete(id)
    },
    find: (query) => (async function* () {
      for (const id of [...docs.keys()]) if (matches(id, query)) yield { _id: id }
    })()
  }
}
const credsDoc = (id) => [id, {
  _id: id,
  __baileysSerializedValue: JSON.stringify({ noiseKey: {}, signedIdentityKey: {} })
}]

test('mongo auth: clear() of tenant a does not delete tenant a:b', async () => {
  const docs = new Map([
    credsDoc('a:creds'),
    ['a:session-1', { _id: 'a:session-1' }],
    ['a:retry-audience-g:m', { _id: 'a:retry-audience-g:m' }],
    credsDoc('a:b:creds'),
    ['a:b:session-2', { _id: 'a:b:session-2' }]
  ])
  const { state } = await useMongoFileAuthState(fakeMongo(docs), { namespace: 'a' })
  await state.keys.clear()
  assert.ok(docs.has('a:creds'), 'own creds kept')
  assert.ok(!docs.has('a:session-1'))
  assert.ok(!docs.has('a:retry-audience-g:m'))
  assert.ok(docs.has('a:b:creds'), 'sub-tenant creds untouched')
  assert.ok(docs.has('a:b:session-2'), 'sub-tenant keys untouched')
})

test('cache-manager auth: clear/listIds/clearState stay within the tenant', async () => {
  const store = new Map([
    ['a:creds', JSON.stringify({ noiseKey: {}, signedIdentityKey: {} })],
    ['a:session-1', JSON.stringify({ v: 1 })],
    ['a:b:creds', JSON.stringify({ noiseKey: {}, signedIdentityKey: {} })],
    ['a:b:session-2', JSON.stringify({ v: 2 })]
  ])
  const fakeCacheManager = {
    caching: async () => ({
      get: async (k) => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v) },
      del: async (k) => { store.delete(k) },
      // pattern-ignoring store: returns every key, filtering is on us
      store: { keys: async () => [...store.keys()] }
    })
  }
  const originalLoad = Module._load
  Module._load = function (request, ...rest) {
    if (request === 'cache-manager') return fakeCacheManager
    return originalLoad.call(this, request, ...rest)
  }
  try {
    delete require.cache[require.resolve('../../Store/make-cache-manager-store')]
    const { makeCacheManagerAuthState } = require('../../Store/make-cache-manager-store')
    const auth = await makeCacheManagerAuthState({}, 'a')
    const ids = []
    for await (const id of auth.state.keys.listIds('session')) ids.push(id)
    assert.deepEqual(ids, ['1'])
    await auth.state.keys.clear()
    assert.ok(store.has('a:creds'), 'own creds kept by keys.clear')
    assert.ok(!store.has('a:session-1'))
    assert.ok(store.has('a:b:creds') && store.has('a:b:session-2'), 'sub-tenant untouched')
    await auth.clearState()
    assert.ok(!store.has('a:creds'), 'clearState removes own creds')
    assert.ok(store.has('a:b:creds') && store.has('a:b:session-2'), 'sub-tenant still untouched')
  } finally {
    Module._load = originalLoad
  }
})

test('multi-file auth: creds written 0600, clear keeps creds', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase2-auth-'))
  const { state, saveCreds } = await useMultiFileAuthState(dir)
  await saveCreds()
  await state.keys.set({ session: { abc: { v: 1 } } })
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(dir, 'creds.json')).mode & 0o777, 0o600)
  }
  await state.keys.clear()
  assert.ok(fs.existsSync(path.join(dir, 'creds.json')))
  assert.ok(!fs.existsSync(path.join(dir, 'session-abc.json')))
})

// ── log redaction ────────────────────────────────────────────────────
test('logger redacts secret-bearing keys', () => {
  const lines = []
  const originalLog = console.log
  const originalLevel = logger.level
  console.log = (...args) => lines.push(args.join(' '))
  logger.level = 'info'
  try {
    logger.info({
      histNotification: { mediaKey: 'MEDIA-KEY-VALUE', syncType: 1 },
      creds: { noiseKey: { private: 'PRIVATE-VALUE' }, advSecretKey: 'ADV-VALUE' }
    }, 'got history notification')
  } finally {
    console.log = originalLog
    logger.level = originalLevel
  }
  const out = lines.join('\n')
  assert.ok(!out.includes('MEDIA-KEY-VALUE'), out)
  assert.ok(!out.includes('PRIVATE-VALUE'), out)
  assert.ok(!out.includes('ADV-VALUE'), out)
  assert.ok(out.includes('[redacted]'), out)
})
