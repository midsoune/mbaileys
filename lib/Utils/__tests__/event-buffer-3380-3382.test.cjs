"use strict"
// Original #3380 (don't look through all held messages for each new one) +
// #3382 (keep messages that a listener adds during a type change), ported
// from the original event-buffer tests; destroy() is removeAllListeners() here.
// Run: node --test --test-force-exit lib/Utils/__tests__/event-buffer-3380-3382.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
require('../index')
const { makeEventBuffer } = require('../event-buffer')
const { WAMessageStatus } = require('../../Types')

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, level: 'silent', child() { return logger } }
const CHAT = '1@s.whatsapp.net'
const keyOf = (id) => ({ remoteJid: CHAT, id, fromMe: false })
const messageOf = (id, text = id) => ({ key: keyOf(id), message: { conversation: text } })
const upsertOf = (id, type) => ({ messages: [messageOf(id)], type })

// #3380: messages held back while more arrive

/** How often adding one message looks at the messages that are held. */
const countVisits = (held, type, afterAdding = false) => {
    const ev = makeEventBuffer(logger)
    ev.buffer()
    if (afterAdding) {
        // a listener adds a message while another one is sent because the type changed
        const other = type === 'notify' ? 'append' : 'notify'
        const add = () => {
            ev.off('messages.upsert', add)
            ev.emit('messages.upsert', upsertOf('ADDED', other))
        }

        ev.on('messages.upsert', add)
        ev.emit('messages.upsert', upsertOf('FIRST', other))
        ev.emit('messages.upsert', upsertOf('SECOND', type))
    }

    for (let i = 0; i < held; i++) ev.emit('messages.upsert', upsertOf(`HELD${i}`, type))

    let visits = 0
    const count = (value, by = 1) => {
        visits += by
        return value
    }

    // the condition of a chat update gets the data of the buffer itself
    const watchHeldMessages = (data) => {
        assert.equal(Object.keys(data.messageUpserts).length, held + (afterAdding ? 1 : 0))
        data.messageUpserts = new Proxy(data.messageUpserts, {
            get: (target, key) => count(Reflect.get(target, key)),
            has: (target, key) => count(Reflect.has(target, key)),
            set: (target, key, value) => count(Reflect.set(target, key, value)),
            getOwnPropertyDescriptor: (target, key) => count(Reflect.getOwnPropertyDescriptor(target, key)),
            ownKeys: target => {
                const keys = Reflect.ownKeys(target)
                return count(keys, keys.length)
            }
        })
        return true
    }

    ev.emit('chats.update', [{ id: CHAT, conditional: watchHeldMessages }])
    ev.emit('messages.upsert', upsertOf('NEW', type))
    const counted = visits
    const received = []
    ev.on('messages.upsert', data => received.push(data))
    ev.flush()
    assert.equal(received.length, 1)
    assert.equal(received[0].messages.length, held + (afterAdding ? 2 : 1))
    ev.removeAllListeners()
    return counted
}

for (const type of ['notify', 'append']) {
    test(`#3380 does not look at all held messages for each new ${type} message`, () => {
        const visits = countVisits(1, type)
        assert.ok(visits > 0)
        assert.equal(countVisits(1000, type), visits)
    })

    test(`#3380 does not look at all ${type} messages after a listener added one`, () => {
        assert.equal(countVisits(1000, type, true), countVisits(1, type))
    })
}

test('#3380 sends each message once, with its own type and in order, when the type changes', () => {
    const ev = makeEventBuffer(logger)
    const received = []
    ev.on('messages.upsert', ({ messages, type }) => received.push(`${type}:${messages.map(m => m.key.id)}`))

    ev.buffer()
    ev.emit('messages.upsert', upsertOf('A', 'append'))
    // nothing of the old type is left to send first
    ev.emit('messages.delete', { keys: upsertOf('A', 'append').messages.map(m => m.key) })
    ev.emit('messages.upsert', upsertOf('B', 'notify'))
    ev.emit('messages.upsert', upsertOf('C', 'notify'))
    assert.deepEqual(received, [])
    ev.emit('messages.upsert', upsertOf('D', 'append'))
    assert.deepEqual(received, ['notify:B,C'])
    ev.flush()
    assert.deepEqual(received, ['notify:B,C', 'append:D'])

    ev.buffer()
    ev.emit('messages.upsert', upsertOf('E', 'notify'))
    ev.emit('messages.upsert', upsertOf('F', 'append'))
    ev.emit('messages.upsert', upsertOf('G', 'notify'))
    ev.flush()
    assert.deepEqual(received.slice(2), ['notify:E', 'append:F', 'notify:G'])
    ev.removeAllListeners()
})

// #3382: listeners that act while held messages are sent because the type changed

/** A buffer that is on, and what its `messages.upsert` listeners got, as `type:texts`. */
const setup = () => {
    const ev = makeEventBuffer(logger)
    const received = []
    const upsert = (type, ...ids) =>
        ev.emit('messages.upsert', { messages: ids.map(id => messageOf(id)), type })
    /** Runs `work` once, while the event with message `id` is sent. */
    const during = (id, work) => {
        let isDone = false
        ev.on('messages.upsert', ({ messages }) => {
            if (isDone || !messages.some(({ key }) => key.id === id)) return
            isDone = true
            work()
        })
    }

    ev.on('messages.upsert', ({ messages, type }) =>
        received.push(`${type}:${messages.map(({ message }) => message?.conversation)}`)
    )
    ev.buffer()
    return { ev, received, upsert, during }
}

const old = 'append'
const next = 'notify'
const fail = () => {
    throw new Error('listener failed')
}

for (const [label, types, added] of [
    ['the old', [old], ['append:X0']],
    ['the new', [next], ['notify:X0']],
    ['the old, then the new', [old, next], ['append:X0', 'notify:X1']],
    ['the new, then the old', [next, old], ['notify:X0', 'append:X1']]
]) {
    test(`#3382 sends a message of ${label} type that a listener adds at once`, () => {
        for (const then of [[old, next], [next, old]]) {
            const { ev, received, upsert, during } = setup()
            during('A', () => types.forEach((type, i) => upsert(type, `X${i}`)))
            upsert(old, 'A')
            upsert(next, 'B')
            assert.deepEqual(received, ['append:A', ...added])
            then.forEach((type, i) => upsert(type, `C${i}`))
            ev.flush()
            assert.deepEqual(received.slice(1 + added.length),
                then[0] === old ? ['notify:B', 'append:C0', 'notify:C1'] : ['notify:B,C0', 'append:C1'])
            ev.removeAllListeners()
        }
    })
}

test('#3382 ends when a listener answers a limited number of messages', () => {
    const { ev, received, upsert } = setup()
    let added = 0
    ev.on('messages.upsert', ({ type }) => {
        if (type === old && added < 50) upsert(old, `X${added++}`)
    })
    upsert(old, 'A')
    upsert(next, 'B')
    ev.flush()
    assert.equal(received.length, 52)
    assert.equal(new Set(received).size, 52)
    ev.removeAllListeners()
})

test('#3382 sends many messages of both types that a listener adds', () => {
    const { ev, received, upsert, during } = setup()
    const count = 10_000
    during('A', () => {
        for (let i = 0; i < count; i++) upsert(i % 2 ? next : old, `X${i}`)
    })
    upsert(old, 'A')
    upsert(next, 'B')
    ev.flush()
    assert.equal(received.length, count + 2)
    assert.equal(received.at(-2), `notify:X${count - 1}`)
    assert.equal(received.at(-1), 'notify:B')
    ev.removeAllListeners()
})

test('#3382 keeps the other held events when a listener throws at a message that was added', () => {
    const { ev, received, upsert, during } = setup()
    const cleared = []
    ev.on('chats.clear', data => cleared.push(data))
    during('A', () => upsert(old, 'X'))
    during('X', fail)
    upsert(old, 'A')
    const clear = { id: CHAT, keepStarred: false, messageRange: {} }
    ev.emit('chats.clear', clear)
    assert.throws(() => upsert(next, 'B'), /listener failed/)
    ev.flush()
    assert.deepEqual(received, ['append:A', 'append:X', 'append:A'])
    assert.deepEqual(cleared, [clear])
    ev.removeAllListeners()
})

test('#3382 sends another content for the message that is being sent with its own type', () => {
    const { ev, received, upsert, during } = setup()
    during('A', () => ev.emit('messages.upsert', { messages: [messageOf('A', 'changed')], type: next }))
    upsert(old, 'A')
    upsert(next, 'B')
    ev.flush()
    assert.deepEqual(received, ['append:A', 'notify:changed', 'notify:B'])
    ev.removeAllListeners()
})

test('#3382 undoes the unread count when a listener reads the message it gets', () => {
    const { ev, upsert, during } = setup()
    const chats = []
    ev.on('chats.update', data => chats.push(data))
    during('A', () => ev.emit('messages.update', [{ key: keyOf('A'), update: { status: WAMessageStatus.READ } }]))
    upsert(old, 'A')
    ev.emit('chats.update', [{ id: CHAT, unreadCount: 2 }])
    upsert(next, 'B')
    ev.flush()
    assert.deepEqual(chats, [[{ id: CHAT, unreadCount: 1 }]])
    ev.removeAllListeners()
})

test('#3382 reports a later update and delete of a message that a listener added', () => {
    const { ev, upsert, during } = setup()
    const events = []
    during('A', () => upsert(old, 'X', 'Y'))
    upsert(old, 'A')
    upsert(next, 'B')
    ev.process(event => void events.push(event))
    ev.emit('messages.update', [{ key: keyOf('X'), update: { status: WAMessageStatus.READ } }])
    ev.emit('messages.delete', { keys: [keyOf('Y')] })
    ev.flush()
    assert.deepEqual(events, [
        {
            'messages.upsert': { messages: [messageOf('B')], type: next },
            'messages.update': [{ key: keyOf('X'), update: { status: WAMessageStatus.READ } }],
            'messages.delete': { keys: [keyOf('Y')] }
        }
    ])
    ev.removeAllListeners()
})

test('#3382 puts a message that a listener adds into the held history if it is in there', () => {
    const { ev, received, upsert, during } = setup()
    const history = []
    ev.on('messaging-history.set', ({ messages }) =>
        history.push(...messages.map(({ message }) => message.conversation))
    )
    ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [messageOf('H')] })
    during('A', () => ev.emit('messages.upsert', { messages: [messageOf('H', 'changed'), messageOf('X')], type: next }))
    upsert(old, 'A')
    upsert(next, 'B')
    ev.flush()
    assert.deepEqual(received, ['append:A', 'notify:X', 'notify:B'])
    assert.deepEqual(history, ['changed'])
    ev.removeAllListeners()
})

test('#3382 sends the held messages once when a listener also flushes', () => {
    for (const isBufferedAgain of [false, true]) {
        const { ev, received, upsert, during } = setup()
        during('A', () => {
            upsert(old, 'X')
            ev.flush()
            if (isBufferedAgain) ev.buffer()
            upsert(old, 'Y')
        })
        upsert(old, 'A')
        upsert(next, 'B')
        ev.flush()
        assert.deepEqual(received, ['append:A', 'append:X', 'append:Y', 'notify:B'])
        ev.removeAllListeners()
    }
})

test('#3382 keeps the held messages when a listener throws', () => {
    const { ev, received, upsert, during } = setup()
    during('A', () => {
        upsert(next, 'X')
        fail()
    })
    upsert(old, 'A')
    assert.throws(() => upsert(next, 'B'), /listener failed/)
    upsert(old, 'C')
    ev.flush()
    assert.deepEqual(received, ['append:A', 'notify:X', 'append:A,C'])
    ev.removeAllListeners()
})

test('#3382 puts nothing back when a listener flushes and then throws', () => {
    const { ev, received, upsert, during } = setup()
    during('A', () => {
        ev.flush()
        fail()
    })
    upsert(old, 'A')
    assert.throws(() => upsert(next, 'B'), /listener failed/)
    ev.buffer()
    upsert(next, 'C')
    ev.flush()
    assert.deepEqual(received, ['append:A', 'notify:C'])
    ev.removeAllListeners()
})

test('#3382 leaves nothing behind when a listener destroys the buffer', () => {
    for (const isFailing of [false, true]) {
        const { ev, upsert, during } = setup()
        during('A', () => {
            ev.removeAllListeners()
            if (isFailing) fail()
        })
        upsert(old, 'A')
        if (isFailing) assert.throws(() => upsert(next, 'B'), /listener failed/)
        else upsert(next, 'B')

        const received = []
        ev.process(event => void received.push(event))
        ev.buffer()
        ev.flush()
        assert.deepEqual(received, [])
        ev.removeAllListeners()
    }
})
