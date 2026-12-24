"use strict"
// Original #3370: NIBBLE_8 value 12 decodes as ':' (packed ids with a colon
// previously threw 'invalid nibble: 12' and dropped the connection).
// Run: node --test lib/Utils/__tests__/nibble-colon-3370.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const constants = require('../../WABinary/constants')
const { decodeDecompressedBinaryNode } = require('../../WABinary/decode')
const { TAGS } = constants
const binary8 = (s) => [TAGS.BINARY_8, s.length, ...Buffer.from(s)]
const decode = (bytes) => decodeDecompressedBinaryNode(Buffer.from(bytes), constants)
const attrNode = (value) => [TAGS.LIST_8, 3, ...binary8('a'), ...binary8('id'), ...value]
// packed nibbles: start byte = byte count, high bit set when odd length
const nibble = (bytes, odd) => [TAGS.NIBBLE_8, bytes.length | (odd ? 0x80 : 0), ...bytes]

test('#3370 nibble 12 decodes as colon, even and odd length', () => {
    // 1 2 12 3 -> "12:3"
    assert.equal(decode(attrNode(nibble([0x12, 0xc3], false))).attrs.id, '12:3')
    // 1 2 12 3 4 (pad 15) -> "12:34"
    assert.equal(decode(attrNode(nibble([0x12, 0xc3, 0x4f], true))).attrs.id, '12:34')
    // digits, dash, dot unchanged: 1 10 2 11 -> "1-2."
    assert.equal(decode(attrNode(nibble([0x1a, 0x2b], false))).attrs.id, '1-2.')
})

test('#3370 nibble 13 still rejected', () => {
    assert.throws(() => decode(attrNode(nibble([0x1d], false))), /invalid nibble: 13/)
})
