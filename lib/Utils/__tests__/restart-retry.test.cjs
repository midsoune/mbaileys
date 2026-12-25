const { test } = require('node:test')
const assert = require('node:assert/strict')
const expect = (actual) => ({
    toBe: (e) => assert.equal(actual, e),
    toEqual: (e) => assert.deepEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e)),
    not: { toContain: (e) => assert.ok(!String(actual).includes(e)) },
    resolves: { toEqual: async (e) => assert.deepEqual(await actual, e) }
})
const { EventEmitter } = require('events')
const { withRestartRetry } = require('../restart-retry')

const fakeSock = () => ({ ev: new EventEmitter(), ws: { close: (() => { const f = (...a) => { f.calls.push(a) }; f.calls = []; return f })() } })
const close515 = (sock) => sock.ev.emit('connection.update', {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } }
})

test('515 during pairing recreates socket with same createSocket', async () => {
    const socks = []
    const seen = []
    const ctl = withRestartRetry(() => { const s = fakeSock(); socks.push(s); return s },
        { onSocket: s => seen.push(s), delayMs: 1 })
    close515(socks[0])
    await new Promise(r => setTimeout(r, 20))
    assert.strictEqual(socks.length, 2)
    assert.strictEqual(seen.length, 2)
    assert.strictEqual(ctl.sock, socks[1])
    ctl.stop()
})

test('non-515 close does not recreate', async () => {
    const socks = []
    const ctl = withRestartRetry(() => { const s = fakeSock(); socks.push(s); return s }, { delayMs: 1 })
    socks[0].ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: { error: { output: { statusCode: 401 } } }
    })
    await new Promise(r => setTimeout(r, 20))
    assert.strictEqual(socks.length, 1)
    ctl.stop()
})

test('stop prevents pending restart', async () => {
    const socks = []
    const ctl = withRestartRetry(() => { const s = fakeSock(); socks.push(s); return s }, { delayMs: 5 })
    close515(socks[0])
    ctl.stop()
    await new Promise(r => setTimeout(r, 20))
    assert.strictEqual(socks.length, 1)
})
