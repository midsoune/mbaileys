'use strict'
// #3537: a read reset (unreadCount 0) replaces the buffered count, messages
// after it still count, and the reset is delivered before them.
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('../lib/index.js')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {}, child: () => logger }
const G = '120363000000001@g.us'

const collect = () => {
    const ev = makeEventBuffer(logger)
    const received = { 'chats.update': [], 'chats.upsert': [], 'messaging-history.set': [] }
    ev.on('chats.update', u => received['chats.update'].push(...u))
    ev.on('chats.upsert', c => received['chats.upsert'].push(...c))
    ev.on('messaging-history.set', h => received['messaging-history.set'].push(h))
    ev.buffer()
    return { ev, received }
}

test('read reset clears buffered unread, later messages count after it', () => {
    const { ev, received } = collect()
    for (const n of [2, 0, 1]) ev.emit('chats.update', [{ id: G, unreadCount: n }])
    ev.flush()
    assert.deepEqual(received['chats.update'], [
        { id: G, unreadCount: 0 },
        { id: G, unreadCount: 1 }
    ])
})

test('read reset clears a buffered upsert and a later upsert count', () => {
    const a = collect()
    a.ev.emit('chats.upsert', [{ id: G, name: 'Group', unreadCount: 2 }])
    a.ev.emit('chats.update', [{ id: G, unreadCount: 0 }])
    a.ev.flush()
    assert.deepEqual(a.received['chats.upsert'], [{ id: G, name: 'Group', unreadCount: 0 }])

    const b = collect()
    b.ev.emit('chats.upsert', [{ id: G, unreadCount: 2 }])
    b.ev.emit('chats.upsert', [{ id: G, unreadCount: 0 }])
    b.ev.flush()
    assert.deepEqual(b.received['chats.upsert'], [{ id: G, unreadCount: 0 }])
})

test('read survives history arriving after it', () => {
    const { ev, received } = collect()
    for (const n of [2, 0, 1]) ev.emit('chats.update', [{ id: G, unreadCount: n }])
    ev.emit('messaging-history.set', { chats: [{ id: G, unreadCount: 5 }], contacts: [], messages: [] })
    ev.flush()
    assert.deepEqual(received['messaging-history.set'][0].chats, [{ id: G, unreadCount: 1 }])
})

test('marked-unread (-1) is kept, next message counts from it', () => {
    const { ev, received } = collect()
    ev.emit('chats.update', [{ id: G, unreadCount: 2 }])
    ev.emit('chats.update', [{ id: G, unreadCount: -1 }])
    ev.flush()
    ev.buffer()
    ev.emit('chats.update', [{ id: G, unreadCount: 1 }])
    ev.flush()
    assert.deepEqual(received['chats.update'], [
        { id: G, unreadCount: -1 },
        { id: G, unreadCount: 1 }
    ])
})
