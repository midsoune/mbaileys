const { test } = require('node:test')
const assert = require('node:assert/strict')
const expect = (actual) => ({
    toBe: (e) => assert.equal(actual, e),
    toEqual: (e) => assert.deepEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e)),
    not: { toContain: (e) => assert.ok(!String(actual).includes(e)) },
    resolves: { toEqual: async (e) => assert.deepEqual(await actual, e) }
})
const { toNumber } = require('../generics')

test('toNumber recombines JSON-round-tripped Long {low,high}', () => {
    const ms = 1798053545000
    const low = ms | 0
    const high = Math.floor(ms / 4294967296)
    assert.strictEqual(toNumber({ low, high, unsigned: false }), ms)
    assert.strictEqual(toNumber({ low: -1, high: 0, unsigned: true }), 4294967295)
    assert.strictEqual(toNumber({ low: 5 }), 5)
    assert.strictEqual(toNumber({ toNumber: () => 42 }), 42)
    assert.strictEqual(toNumber(7), 7)
    assert.strictEqual(toNumber(undefined), 0)
    assert.strictEqual(toNumber(null), 0)
})
