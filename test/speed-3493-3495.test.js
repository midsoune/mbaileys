'use strict'
// Original #3493 (offline events batched, due-events flush) and #3495 (long app-state snapshots in steps),
// adapted to the fork: no WASM app-state batch, one arrival-order queue for live and offline nodes.
const { test } = require('node:test')
const assert = require('node:assert')
const { stat } = require('fs')
require('../lib/index.js')
const { mapYielding, nextTurn } = require('../lib/Utils/map-yielding')
const { makeOfflineNodeProcessor } = require('../lib/Utils/offline-node-processor')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { sendDueEvents } = require('../lib/Utils/due-events')
const chatUtils = require('../lib/Utils/chat-utils')

const logger = { debug() {}, info() {}, warn() {}, trace() {}, error() {} }
const turn = () => new Promise(resolve => setImmediate(resolve))
const spin = (ms) => {
    const until = performance.now() + ms
    while (performance.now() < until);
}

// #3493/#3495: nextTurn and mapYielding

test('#3493: nextTurn lets a timer that is due run, also after a socket read', async () => {
    const hadTurn = await new Promise((resolve, reject) => {
        // a file system call calls back in the same phase of the event loop as a socket
        stat(process.execPath, () => {
            let isDue = false
            setTimeout(() => (isDue = true), 1)
            spin(10)
            nextTurn().then(() => resolve(isDue), reject)
        })
    })
    assert.equal(hadTurn, true)
})

test('#3495: mapYielding keeps order and runs at most `concurrency` workers at once', async () => {
    let running = 0
    let mostRunning = 0
    const items = Array.from({ length: 12 }, (_, i) => i)
    const result = await mapYielding(items, async item => {
        mostRunning = Math.max(mostRunning, ++running)
        for (let i = item; i < items.length; i++) await turn()
        running--
        return item * 2
    }, { concurrency: 4 })
    assert.equal(mostRunning, 4)
    assert.deepEqual(result, items.map(item => item * 2))
})

test('#3495: mapYielding gives the event loop a turn after each slice of work', async () => {
    let done = 0
    const seen = []
    const watch = () => {
        seen.push(done)
        if (done < 20) setImmediate(watch)
    }
    setImmediate(watch)
    await mapYielding(Array.from({ length: 20 }), async () => {
        spin(2)
        done++
    }, { sliceMs: 5 })
    assert.ok(seen.length > 2)
    assert.ok(seen[0] < 20)
})

test('#3495: mapYielding finishes a short list without yielding, and handles edge cases', async () => {
    let yielded = false
    const immediate = setImmediate(() => { yielded = true })
    await mapYielding([1, 2, 3], async item => item, { sliceMs: 1000 })
    clearImmediate(immediate)
    assert.equal(yielded, false)
    assert.deepEqual(await mapYielding([1, 2, 3], async item => item * 2, { sliceMs: 0 }), [2, 4, 6])
    assert.deepEqual(await mapYielding([1, 2, 3], async item => item * 2, { concurrency: 0 }), [2, 4, 6])
    assert.deepEqual(await mapYielding([], async item => item), [])
    await assert.rejects(mapYielding([1, 2, 3], async item => {
        if (item === 2) throw new Error('nope')
        return item
    }), /nope/)
})

// #3493: offline node processor

const makeProcessor = (handlers, deps = {}) => {
    const errors = []
    const processor = makeOfflineNodeProcessor(new Map(Object.entries(handlers)), {
        isWsOpen: () => true,
        onUnexpectedError: (err, msg) => errors.push([err.message, msg]),
        yieldToEventLoop: nextTurn,
        ...deps
    })
    return { processor, errors }
}
const node = (id, attrs = {}) => ({ tag: 'message', attrs: { id, ...attrs } })
const drained = async (processor, isEmpty) => {
    for (let i = 0; i < 200 && !isEmpty(); i++) await turn()
    assert.ok(isEmpty(), 'queue did not drain')
}

test('#3493: offline processor runs nodes in order, yields per batch, and reports empty', async () => {
    const seen = []
    let yields = 0
    let empties = 0
    const { processor } = makeProcessor(
        { message: async n => { seen.push(n.attrs.id) } },
        { yieldToEventLoop: async () => { yields++; await nextTurn() }, onEmpty: () => empties++ }
    )
    for (let i = 0; i < 25; i++) processor.enqueue('message', node(String(i)))
    await drained(processor, () => empties === 1)
    assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => String(i)))
    assert.equal(yields, 2) // after node 10 and 20, not after the last partial batch
})

test('#3493: offline processor yields on time, not only on count', async () => {
    let yields = 0
    let empties = 0
    const { processor } = makeProcessor(
        { message: async () => spin(6) },
        { yieldToEventLoop: async () => { yields++ }, onEmpty: () => empties++ }
    )
    // 4 slow nodes: under the batch size of 10, over the 10 ms turn limit
    for (let i = 0; i < 4; i++) processor.enqueue('message', node(String(i)))
    await drained(processor, () => empties === 1)
    assert.ok(yields >= 1)
})

test('#3493: offline processor clear forgets all but the kept nodes and counts them', async () => {
    const seen = []
    let release
    const gate = new Promise(resolve => { release = resolve })
    let empties = 0
    const { processor } = makeProcessor(
        { message: async n => { if (n.attrs.id === 'first') await gate; seen.push(n.attrs.id) } },
        { onEmpty: () => empties++ }
    )
    processor.enqueue('message', node('first'))
    processor.enqueue('message', node('drop'))
    processor.enqueue('message', node('keep'))
    await turn()
    const removed = processor.clear(n => n.attrs.id === 'keep')
    assert.equal(removed, 1)
    // #3618: the queue ends with its connection, so what was kept goes on
    // without the handler still running for the ended one (that message is
    // left to the server to send again)
    await drained(processor, () => empties === 1)
    assert.deepEqual(seen, ['keep'])
    release()
    await turn()
    assert.deepEqual(seen, ['keep', 'first'])
})

test('#3493: offline processor waits while the socket is closed and start() resumes it', async () => {
    const seen = []
    let isOpen = false
    let empties = 0
    const { processor } = makeProcessor(
        { message: async n => { seen.push(n.attrs.id) } },
        { isWsOpen: () => isOpen, onEmpty: () => empties++ }
    )
    processor.enqueue('message', node('a'))
    await turn()
    await turn()
    assert.deepEqual(seen, [])
    isOpen = true
    processor.start()
    await drained(processor, () => empties === 1)
    assert.deepEqual(seen, ['a'])
})

test('#3493: offline processor survives handler errors and unknown types', async () => {
    const seen = []
    let empties = 0
    const { processor, errors } = makeProcessor(
        { message: async n => { if (n.attrs.id === 'bad') throw new Error('boom'); seen.push(n.attrs.id) } },
        { onEmpty: () => empties++ }
    )
    processor.enqueue('message', node('bad'))
    processor.enqueue('nope', node('x'))
    processor.enqueue('message', node('good'))
    await drained(processor, () => empties === 1)
    assert.deepEqual(seen, ['good'])
    assert.deepEqual(errors, [['boom', 'processing offline message'], ['unknown offline node type: nope', 'processing offline node']])
})

// #3493: event buffer due flush and held buffer

test('#3493: buffered functions batch together and sendDueEvents sends them now', async () => {
    const ev = makeEventBuffer(logger)
    const out = []
    ev.on('chats.update', chats => out.push(...chats.map(c => c.id)))
    const work = ev.createBufferedFunction(async id => {
        ev.emit('chats.update', [{ id }])
    })
    await work('1@s.whatsapp.net')
    await work('2@s.whatsapp.net')
    assert.deepEqual(out, [])
    assert.equal(ev.isBufferHeld(), false)
    sendDueEvents(ev)
    assert.deepEqual(out, ['1@s.whatsapp.net', '2@s.whatsapp.net'])
})

test('#3493: a held buffer keeps buffered-function events until flush', async () => {
    const ev = makeEventBuffer(logger)
    const out = []
    ev.on('chats.update', chats => out.push(...chats.map(c => c.id)))
    ev.buffer()
    assert.equal(ev.isBufferHeld(), true)
    await ev.createBufferedFunction(async () => {
        ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }])
    })()
    await new Promise(resolve => setTimeout(resolve, 130))
    assert.deepEqual(out, [])
    sendDueEvents(ev)
    assert.deepEqual(out, [])
    ev.flush()
    assert.deepEqual(out, ['1@s.whatsapp.net'])
    assert.equal(ev.isBufferHeld(), false)
})

test('#3493: buffer() sends due events first and a throwing listener does not stop it', async () => {
    const errors = []
    const ev = makeEventBuffer({ ...logger, error: (o, m) => errors.push(m) })
    const out = []
    ev.on('chats.update', chats => {
        out.push(...chats.map(c => c.id))
        throw new Error('listener boom')
    })
    await ev.createBufferedFunction(async () => {
        ev.emit('chats.update', [{ id: '1@s.whatsapp.net' }])
    })()
    ev.buffer() // must not throw, and the due batch goes out before the hold
    assert.deepEqual(out, ['1@s.whatsapp.net'])
    assert.equal(errors.length, 1)
    assert.equal(ev.isBufferHeld(), true)
    ev.flush()
})

// #3495: long app-state snapshot

const snapshotFixture = async (records) => {
    const keyId = Buffer.alloc(4, 9).toString('base64')
    const getKey = async () => ({ keyData: Buffer.alloc(32, 7) })
    const { patch, state } = await chatUtils.encodeSyncdPatch({
        type: 'regular_low',
        index: ['pin_v1', '15550000001@s.whatsapp.net'],
        syncAction: { pinAction: { pinned: true } },
        apiVersion: 5,
        operation: 0 // SET
    }, keyId, chatUtils.newLTHashState(), getKey)
    return {
        getKey,
        snapshot: {
            version: { version: state.version },
            keyId: patch.keyId,
            mac: patch.snapshotMac,
            records: Array.from({ length: records }, () => patch.mutations[0].record)
        }
    }
}

test('#3495: a long snapshot whose connection ended is not read at all', async () => {
    const { getKey, snapshot } = await snapshotFixture(1000)
    let keyCalls = 0
    const countingGetKey = async (...args) => { keyCalls++; return getKey(...args) }
    await assert.rejects(
        chatUtils.decodeSyncdSnapshot('regular_low', snapshot, countingGetKey, undefined, false, logger, () => false),
        err => err.output?.statusCode === 428
    )
    assert.equal(keyCalls, 0)
})

test('#3495: a shorter snapshot reads in one go, without the isActive check', async () => {
    const { getKey, snapshot } = await snapshotFixture(999)
    const decoded = await chatUtils.decodeSyncdSnapshot(
        'regular_low', snapshot, getKey, undefined, false, logger, () => false)
    assert.equal(Object.keys(decoded.mutationMap).length, 1)
})

test('#3495: long snapshots of accounts that log in together read one after another', async () => {
    const a = await snapshotFixture(1000)
    const b = await snapshotFixture(1000)
    const events = []
    const tagged = (tag, getKey) => async (...args) => { events.push(`${tag} key`); return getKey(...args) }
    const first = chatUtils.decodeSyncdSnapshot('regular_low', a.snapshot, tagged('a', a.getKey), undefined, false, logger)
        .then(decoded => { events.push('a done'); return decoded })
    const second = chatUtils.decodeSyncdSnapshot('regular_low', b.snapshot, tagged('b', b.getKey), undefined, false, logger)
        .then(decoded => { events.push('b done'); return decoded })
    const [decodedA, decodedB] = await Promise.all([first, second])
    assert.equal(Object.keys(decodedA.mutationMap).length, 1)
    assert.equal(Object.keys(decodedB.mutationMap).length, 1)
    assert.ok(events.indexOf('b key') > events.indexOf('a done'), events.join(', '))
    assert.equal(events[events.length - 1], 'b done')
})

test('#3495: the next long snapshot goes on when one can not be read', async () => {
    const bad = await snapshotFixture(1000)
    const good = await snapshotFixture(1000)
    await assert.rejects(
        chatUtils.decodeSyncdSnapshot('regular_low', bad.snapshot, bad.getKey, undefined, false, logger, () => false),
        err => err.output?.statusCode === 428
    )
    const decoded = await chatUtils.decodeSyncdSnapshot('regular_low', good.snapshot, good.getKey, undefined, false, logger)
    assert.equal(Object.keys(decoded.mutationMap).length, 1)
})
