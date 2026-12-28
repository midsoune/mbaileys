'use strict'
// Audit fixes: timer-driven event-buffer flush must not crash the process on a
// throwing listener, and rich code-block keyword coloring must actually apply.
const { test } = require('node:test')
const assert = require('node:assert')

require('../lib/index.js') // real entry: avoids partial circular captures
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const { tokenizeCode } = require('../lib/Utils/rich-message-utils')
const { CodeHighlightType } = require('../lib/Types/RichType')

test('timer flush: throwing listener is logged, process survives, later events delivered', async () => {
    const errors = []
    const logger = { debug() {}, info() {}, warn() {}, trace() {}, error: (obj, msg) => errors.push(msg) }
    const ev = makeEventBuffer(logger)
    const seen = []
    let shouldThrow = true
    ev.on('chats.update', () => { seen.push('chats'); if (shouldThrow) throw new Error('boom') })
    ev.on('messages.upsert', () => seen.push('messages'))

    // createBufferedFunction schedules the flush on a timer (no caller to throw to)
    const work = ev.createBufferedFunction(async () => {
        ev.emit('chats.update', [{ id: '123@s.whatsapp.net', unreadCount: 1 }])
        ev.emit('messages.upsert', {
            type: 'notify',
            messages: [{ key: { id: 'm1', remoteJid: '123@s.whatsapp.net' }, message: { conversation: 'hi' } }]
        })
    })
    await work()
    await new Promise(resolve => setTimeout(resolve, 300))

    assert.ok(seen.includes('chats'), JSON.stringify(seen))
    assert.ok(seen.includes('messages'), JSON.stringify(seen))
    assert.ok(errors.some(m => /timer/.test(m)), JSON.stringify(errors))

    // subsequent events still delivered after the listener error
    shouldThrow = false
    ev.buffer()
    ev.emit('chats.update', [{ id: '456@s.whatsapp.net', unreadCount: 2 }])
    ev.flush()
    assert.strictEqual(seen.filter(s => s === 'chats').length, 2)
})

test('direct flush still throws to its caller', () => {
    const logger = { debug() {}, info() {}, warn() {}, trace() {}, error() {} }
    const ev = makeEventBuffer(logger)
    ev.on('chats.update', () => { throw new Error('boom') })
    ev.buffer()
    ev.emit('chats.update', [{ id: '123@s.whatsapp.net', unreadCount: 1 }])
    assert.throws(() => ev.flush(), /boom/)
})

test('tokenizeCode colors keywords for known languages', () => {
    const js = tokenizeCode('const x = 1', 'javascript')
    assert.ok(js.some(b => b.codeContent === 'const' && b.highlightType === CodeHighlightType.KEYWORD), JSON.stringify(js))
    const py = tokenizeCode('def f(): pass', 'python')
    assert.ok(py.some(b => b.codeContent === 'def' && b.highlightType === CodeHighlightType.KEYWORD), JSON.stringify(py))
    assert.ok(py.some(b => b.codeContent === 'pass' && b.highlightType === CodeHighlightType.KEYWORD), JSON.stringify(py))
})
