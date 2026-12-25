"use strict"
// Original #3373: don't lose messages when the connection ends.
// Run: node --test lib/Utils/__tests__/connection-end-3373.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { makeEventBuffer } = require('../event-buffer')
const { addTransactionCapability, makeCacheableSignalKeyStore } = require('../auth-utils')
const { WebSocketClient } = require('../../Socket/Client/websocket')

const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, level: 'silent' }
const delay = (ms) => new Promise(r => setTimeout(r, ms))

test('#3373 event buffer hold delays listener removal and flushes on release', async () => {
    const ev = makeEventBuffer(logger)
    const got = []
    ev.on('messages.upsert', (m) => got.push(m))
    ev.buffer()
    const release = ev.hold()
    ev.emit('messages.upsert', { messages: [{ key: { id: '1' } }], type: 'notify' })
    ev.removeAllListeners() // connection ended while decrypting
    assert.equal(ev.listenerCount('messages.upsert'), 1)
    release()
    assert.equal(got.length, 1)
    assert.equal(ev.listenerCount('messages.upsert'), 0)
    release() // idempotent
})

test('#3373 hasFailed: lost connection vs closed from this side', async () => {
    const ws = new WebSocketClient('wss://example.invalid', {})
    assert.equal(ws.hasFailed, false)
    ws.socket = { readyState: 1, _socket: { writable: true } } // OPEN
    assert.equal(ws.hasFailed, false)
    ws.socket._socket.writable = false // failed write, ws not reported yet
    assert.equal(ws.hasFailed, true)
    ws.socket = { readyState: 3, _socket: null } // CLOSED by server
    assert.equal(ws.hasFailed, true)
    // closed from this side while it still worked
    const mine = { readyState: 1, _socket: { writable: true }, close() { this.readyState = 3 }, once() {}, off() {}, removeListener() {} }
    ws.socket = mine
    ws.socketListeners = new Map()
    await ws.close()
    assert.equal(ws.hasFailed, false)
})

test('#3373 two wrappers of one store serialize same-key transactions', async () => {
    const data = {}
    const store = {
        async get(type, ids) { const o = {}; for (const id of ids) if (data[type]?.[id] !== undefined) o[id] = data[type][id]; return o },
        async set(d) { for (const t in d) { data[t] ||= {}; Object.assign(data[t], d[t]) } }
    }
    const a = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger)
    const b = addTransactionCapability(makeCacheableSignalKeyStore(store, logger), logger)
    const order = []
    const slow = a.transaction(async () => { order.push('a-start'); await delay(40); await a.set({ session: { x: 'a' } }); order.push('a-end') }, 'session:x')
    const fast = b.transaction(async () => { order.push('b-start'); await b.set({ session: { x: 'b' } }); order.push('b-end') }, 'session:x')
    await Promise.all([slow, fast])
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end'])
    assert.equal(data.session.x, 'b')
    // shared cache: b reads what a committed, no stale copy
    assert.equal((await b.get('session', ['x'])).x, 'b')
})

test('#3373 nested transaction of another wrapper joins the outer one', async () => {
    const data = {}
    const store = {
        async get(type, ids) { const o = {}; for (const id of ids) if (data[type]?.[id] !== undefined) o[id] = data[type][id]; return o },
        async set(d) { for (const t in d) { data[t] ||= {}; Object.assign(data[t], d[t]) } }
    }
    const a = addTransactionCapability(store, logger)
    const b = addTransactionCapability(store, logger)
    await a.transaction(async () => {
        await b.transaction(async () => { await b.set({ session: { y: 1 } }) }, 'session:y')
        assert.equal(data.session?.y, undefined) // not committed yet
    }, 'session:y')
    assert.equal(data.session.y, 1)
})
