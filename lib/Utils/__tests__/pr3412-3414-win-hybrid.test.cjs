const { test } = require('node:test')
const assert = require('node:assert/strict')
const { LiveMap } = require('../live-map')
const { makeKeyedMutex } = require('../make-mutex')
const { makeEventBuffer } = require('../event-buffer')
const { getWebInfo } = require('../validate-connection')
const { proto } = require('../../../WAProto')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }

test('#3412 LiveMap: empty map is let go, entries iterate', () => {
    const m = new LiveMap()
    assert.equal(m.size, 0)
    m.set('a', 1); m.set('b', 2)
    assert.deepEqual([...m], [['a', 1], ['b', 2]])
    assert.equal(m.delete('a'), true)
    assert.equal(m.delete('b'), true)
    assert.equal(m.size, 0)
    assert.equal(m.get('a'), undefined)
    assert.deepEqual([...m.keys()], [])
})

test('#3412 keyed mutex still serializes per key', async () => {
    const km = makeKeyedMutex()
    const order = []
    await Promise.all([
        km.mutex('x', async () => { await new Promise(r => setTimeout(r, 10)); order.push(1) }),
        km.mutex('x', async () => { order.push(2) })
    ])
    assert.deepEqual(order, [1, 2])
})

test('#3414 waitForHeldEvents: waits for release, caps at timeout', async () => {
    const ev = makeEventBuffer(silent)
    assert.equal(await ev.waitForHeldEvents(10), true)
    const release = ev.hold()
    const waiting = ev.waitForHeldEvents(1000)
    setTimeout(release, 20)
    assert.equal(await waiting, true)
    const release2 = ev.hold()
    assert.equal(await ev.waitForHeldEvents(20), false)
    release2()
})

test('WIN_HYBRID for Windows Desktop', () => {
    const info = getWebInfo({ syncFullHistory: true }, ['Windows', 'Desktop', '10'])
    assert.equal(info.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID)
    assert.equal(info.webSubPlatform, 5)
})
