'use strict'
// Original #3608: encode binary nodes with less work, same bytes.
// Original #3611: decode binary nodes with less work, same nodes/errors.
// Original #3610: sender-key name / base64 / HKDF with less work (Bun paths;
// sender-key naming was already a direct template here, no WASM core).
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { hkdfSync } = require('node:crypto')
const constants = require('../lib/WABinary/constants')
const { TAGS, SINGLE_BYTE_TOKENS, TOKEN_MAP } = constants
const { encodeBinaryNode } = require('../lib/WABinary/encode')
const { decodeBinaryNode, decodeDecompressedBinaryNode } = require('../lib/WABinary/decode')
const { hkdf } = require('../lib/Utils/crypto')
const { SenderKeyName } = require('../lib/Signal/Group/sender-key-name')

const opts = { DOUBLE_BYTE_TOKENS: constants.DOUBLE_BYTE_TOKENS, SINGLE_BYTE_TOKENS, TAGS }
const decode = (bytes, cursor = { index: 0 }) =>
    decodeDecompressedBinaryNode(Buffer.from(bytes), opts, cursor)
const attrNode = (value) => ({ tag: 'iq', attrs: { to: value } })

test('#3608: unusual JID-like attributes round-trip unchanged', async () => {
    for (const value of [
        'user@', 'a:b:1@lid', 'x:1_2@lid', 'x:1.5@lid', 'x:NaN@lid', 'x:-0@lid',
        'x@server:1', 'x@server_name', 'a@b@c', 'john_doe@gmail.com',
        '123_1@s.whatsapp.net', '123:01@lid', '123:256@lid', '123_1:2@lid',
        '123:2@s.whatsapp.net', '123@lid', '123-456@g.us'
    ]) {
        const decoded = await decodeBinaryNode(encodeBinaryNode(attrNode(value)))
        assert.equal(decoded.attrs.to, value, value)
    }
    // device 0 is the phone: AD_JID on the wire, omitted again when read back
    const decoded = await decodeBinaryNode(encodeBinaryNode(attrNode('123:0@lid')))
    assert.equal(decoded.attrs.to, '123@lid')
})

test('#3608: UTF-8 byte lengths around the encoding boundaries', () => {
    for (const length of [127, 128, 129, 255, 256, (1 << 20) - 1, 1 << 20]) {
        for (const content of ['x'.repeat(length), 'x'.repeat(length - 3) + '\ud800']) {
            const node = { tag: 'body', attrs: {}, content }
            const expected = encodeBinaryNode({ ...node, content: Buffer.from(content) })
            assert.equal(encodeBinaryNode(node).equals(expected), true, String(length))
        }
    }
})

test('#3608: packing and padding are preserved', async () => {
    for (const content of ['1-.', 'AB9', 'F'.repeat(127), '12345']) {
        const decoded = await decodeBinaryNode(encodeBinaryNode({ tag: 'iq', attrs: {}, content }))
        assert.equal(decoded.content, content)
    }
    // longer than PACKED_MAX falls back to raw bytes
    for (const content of ['-'.repeat(128), 'A'.repeat(129)]) {
        const decoded = await decodeBinaryNode(encodeBinaryNode({ tag: 'iq', attrs: {}, content }))
        assert.equal(Buffer.from(decoded.content).toString(), content)
    }
})

test('#3608: token table is read when the string is written', () => {
    const node = { tag: 'iq', attrs: {}, content: 'temporary-token' }
    const expected = encodeBinaryNode({ ...node, content: 'message' })
    try {
        TOKEN_MAP['temporary-token'] = TOKEN_MAP.message
        assert.deepEqual(encodeBinaryNode(node), expected)
    } finally {
        delete TOKEN_MAP['temporary-token']
    }
})

test('#3608: a large node does not corrupt the next small one', async () => {
    const big = { tag: 'body', attrs: {}, content: Buffer.alloc(200 * 1024, 7) }
    const first = encodeBinaryNode(big)
    const small = await decodeBinaryNode(encodeBinaryNode(attrNode('123@lid')))
    assert.equal(small.attrs.to, '123@lid')
    assert.equal(encodeBinaryNode(big).equals(first), true)
    const decoded = await decodeBinaryNode(first)
    assert.equal(decoded.content.length, 200 * 1024)
})

test('#3611: caller position is kept when a token lookup throws', () => {
    const tokens = [...SINGLE_BYTE_TOKENS]
    Object.defineProperty(tokens, 1, {
        get() {
            throw new Error('token lookup failed')
        }
    })
    const cursor = { index: 1 }
    const frame = Buffer.from([0, TAGS.LIST_8, 1, 1])
    assert.throws(
        () => decodeDecompressedBinaryNode(frame, { ...opts, SINGLE_BYTE_TOKENS: tokens }, cursor),
        /token lookup failed/
    )
    assert.equal(cursor.index, frame.length)
})

test('#3611: offsets beyond the frame do not wrap', () => {
    const cursor = { index: 2 ** 32 }
    assert.throws(() => decode([TAGS.LIST_8, 1, 1], cursor), /end of stream/)
    assert.equal(cursor.index, 2 ** 32)
})

test('#3611: first invalid nibble is reported before a later missing byte', () => {
    const cursor = { index: 0 }
    const bytes = [TAGS.LIST_8, 2, 1, TAGS.NIBBLE_8, 0x82, 0x1e]
    assert.throws(() => decode(bytes, cursor), /invalid nibble: 14/)
    assert.equal(cursor.index, bytes.length)
})

test('#3611: binary content stays a view of the original frame', () => {
    const frame = Buffer.from([0, TAGS.LIST_8, 2, 1, TAGS.BINARY_8, 2, 7, 8])
    const { content } = decodeDecompressedBinaryNode(frame, opts, { index: 1 })
    frame[6] = 9
    assert.deepEqual(content, Buffer.from([9, 8]))
})

test('#3611: packed string survives a reentrant cursor setter', () => {
    let pos = 0
    const cursor = {
        get index() {
            return pos
        },
        set index(value) {
            pos = value
            if (pos === 7) {
                decode([TAGS.LIST_8, 2, 1, TAGS.HEX_8, 2, 0xab, 0xcd])
            }
        }
    }
    const bytes = [TAGS.LIST_8, 2, 1, TAGS.NIBBLE_8, 2, 0x12, 0x34]
    assert.equal(decode(bytes, cursor).content, '1234')
    assert.equal(pos, bytes.length)
})

test('#3611: uncompressed frame parsing is deferred past the current call', async () => {
    const frame = Buffer.from([0, TAGS.LIST_8, 1, 1])
    const pending = decodeBinaryNode(frame)
    frame[3] = 2
    assert.equal((await pending).tag, SINGLE_BYTE_TOKENS[2])
})

test('#3611: FB and interop JIDs decode, nested JID tags still refused', () => {
    const head = [TAGS.LIST_8, 3, 1, TAGS.BINARY_8, 2, 0x74, 0x6f] // tag token, attr "to"
    const fb = decode([...head, TAGS.FB_JID, TAGS.BINARY_8, 3, 0x31, 0x32, 0x33, 0, 2, TAGS.BINARY_8, 2, 0x66, 0x62])
    assert.equal(fb.attrs.to, '123:2@fb')
    const interop = decode([
        ...head, TAGS.INTEROP_JID, TAGS.BINARY_8, 3, 0x31, 0x32, 0x33, 0, 2, 0, 7,
        TAGS.BINARY_8, 7, ...Buffer.from('interop')
    ])
    assert.equal(interop.attrs.to, '7-123:2@interop')
    const interopNoServer = decode([...head, TAGS.INTEROP_JID, TAGS.BINARY_8, 3, 0x31, 0x32, 0x33, 0, 2, 0, 7])
    assert.equal(interopNoServer.attrs.to, '7-123:2@interop')
    assert.throws(
        () => decode([...head, TAGS.JID_PAIR, TAGS.JID_PAIR, TAGS.LIST_EMPTY, TAGS.BINARY_8, 3, 0x6c, 0x69, 0x64]),
        /unexpected nested jid tag/
    )
})

test('#3611: nesting depth limit still applies', async () => {
    let node = { tag: 'leaf', attrs: {} }
    for (let i = 0; i < 70; i++) {
        node = { tag: 'list', attrs: {}, content: [node] }
    }
    await assert.rejects(() => decodeBinaryNode(encodeBinaryNode(node)), /nesting exceeds/)
})

test('#3610: hkdf matches the reference derivation', async () => {
    const pool = Uint8Array.from({ length: 96 }, (_, i) => i * 7)
    const key = pool.subarray(13, 45)
    const cases = [
        [key, 112, { info: 'WhatsApp Image Keys' }],
        [key, 64, { salt: pool.subarray(50, 82), info: '' }],
        [key, 32, { info: 'é😀' }],
        [key, 32, {}],
        [key, 8160, {}]
    ]
    for (const [buffer, length, info] of cases) {
        const expected = Buffer.from(
            hkdfSync('sha256', buffer, info.salt ?? '', info.info ?? '', length)
        )
        assert.deepEqual(await hkdf(buffer, length, info), expected)
    }
    // info over 1024 bytes was already refused before #3610; still refused
    await assert.rejects(() => hkdf(key, 32, { info: 'x'.repeat(2000) }))
})

test('#3610: sender-key record name is the direct template, Bun fast paths present', () => {
    const name = new SenderKeyName('123-456@g.us', { id: 'alice', deviceId: 1 })
    assert.equal(name.toString(), '123-456@g.us::alice::1')
    const cryptoSource = fs.readFileSync(path.join(__dirname, '..', 'lib/Utils/crypto.js'), 'utf8')
    assert.match(cryptoSource, /process\.versions\?\.bun/)
    assert.match(cryptoSource, /hkdfSync/)
    const signalSource = fs.readFileSync(path.join(__dirname, '..', 'lib/Signal/libsignal.js'), 'utf8')
    assert.match(signalSource, /Uint8Array\.prototype\.toBase64/)
})
