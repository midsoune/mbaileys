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
    expect(toNumber({ low, high, unsigned: false })).toBe(ms)
    expect(toNumber({ low: -1, high: 0, unsigned: true })).toBe(4294967295)
    expect(toNumber({ low: 5 })).toBe(5)
    expect(toNumber({ toNumber: () => 42 })).toBe(42)
    expect(toNumber(7)).toBe(7)
    expect(toNumber(undefined)).toBe(0)
    expect(toNumber(null)).toBe(0)
})
