"use strict"
// Original #3403: write binary nodes into a Buffer instead of an array.
// The new writer must produce byte-identical output to the array encoder
// it replaced (adapted here with the fork's #3341 non-string-attr rule and
// lossless-JID fallback), including on errors and re-entrant calls.
// Run: node --test lib/WABinary/__tests__/encode-writer-3403.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')

const { encodeBinaryNode } = require('../encode')
const { decodeBinaryNode } = require('../decode')
const constants = require('../constants')
const { TAGS, TOKEN_MAP } = constants
const { jidDecode } = require('../jid-utils')

// ---- the array encoder this replaced (reference) ----
const AD_JID_SERVERS = new Set(['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid'])
const getLosslessJid = (str) => {
    const decoded = jidDecode(str)
    if (!decoded) return undefined
    const { user, server, device } = decoded
    const sepIdx = str.indexOf('@')
    if (!server || str.indexOf('@', sepIdx + 1) !== -1) return undefined
    if (device === undefined) return `${user}@${server}` === str ? decoded : undefined
    if (!AD_JID_SERVERS.has(server)) return undefined
    const parts = str.slice(0, sepIdx).split(':')
    if (parts.length !== 2 || parts[0].includes('_') || !/^(?:0|[1-9]\d{0,2})$/.test(parts[1]) || device > 255) return undefined
    return decoded
}

const encodeWithArray = (node, opts = constants, buffer = [0]) => {
    const { TAGS, TOKEN_MAP } = opts
    const inner = ({ tag, attrs, content }) => {
        const pushByte = (v) => buffer.push(v & 0xff)
        const pushBytes = (bytes) => { for (const b of bytes) buffer.push(b) }
        const writeByteLength = (length) => {
            if (length >= 4294967296) throw new Error('string too large to encode: ' + length)
            if (length >= 1 << 20) { pushByte(TAGS.BINARY_32); for (let i = 3; i >= 0; i--) pushByte(length >> (i * 8)) }
            else if (length >= 256) { pushByte(TAGS.BINARY_20); pushBytes([(length >> 16) & 0x0f, (length >> 8) & 0xff, length & 0xff]) }
            else { pushByte(TAGS.BINARY_8); pushByte(length) }
        }
        const writeStringRaw = (str) => { const bytes = Buffer.from(str, 'utf-8'); writeByteLength(bytes.length); pushBytes(bytes) }
        const writeJid = ({ domainType, device, user, server }) => {
            if (typeof device !== 'undefined') {
                pushByte(TAGS.AD_JID); pushByte(domainType || 0); pushByte(device || 0); writeString(user)
            } else {
                pushByte(TAGS.JID_PAIR)
                if (user.length) writeString(user); else pushByte(TAGS.LIST_EMPTY)
                writeString(server)
            }
        }
        const packNibble = (c) => c === '-' ? 10 : c === '.' ? 11 : c === '\0' ? 15
            : (c >= '0' && c <= '9') ? c.charCodeAt(0) - 48 : (() => { throw new Error(`invalid byte for nibble "${c}"`) })()
        const packHex = (c) => (c >= '0' && c <= '9') ? c.charCodeAt(0) - 48
            : (c >= 'A' && c <= 'F') ? 10 + c.charCodeAt(0) - 65
            : (c >= 'a' && c <= 'f') ? 10 + c.charCodeAt(0) - 97
            : c === '\0' ? 15 : (() => { throw new Error(`Invalid hex char "${c}"`) })()
        const writePacked = (str, type) => {
            pushByte(type === 'nibble' ? TAGS.NIBBLE_8 : TAGS.HEX_8)
            let rounded = Math.ceil(str.length / 2)
            if (str.length % 2) rounded |= 128
            pushByte(rounded)
            const pack = type === 'nibble' ? packNibble : packHex
            for (let i = 0; i < Math.floor(str.length / 2); i++) pushByte((pack(str[2 * i]) << 4) | pack(str[2 * i + 1]))
            if (str.length % 2) pushByte((pack(str[str.length - 1]) << 4) | pack('\x00'))
        }
        const isNibble = (str) => !!str && str.length <= TAGS.PACKED_MAX && [...str].every(c => (c >= '0' && c <= '9') || c === '-' || c === '.')
        const isHex = (str) => !!str && str.length <= TAGS.PACKED_MAX && [...str].every(c => (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F'))
        const writeString = (str) => {
            if (str === undefined || str === null) { pushByte(TAGS.LIST_EMPTY); return }
            if (str === '') { writeStringRaw(str); return }
            const tokenIndex = Object.prototype.hasOwnProperty.call(TOKEN_MAP, str) ? TOKEN_MAP[str] : undefined
            if (tokenIndex) {
                if (typeof tokenIndex.dict === 'number') pushByte(TAGS.DICTIONARY_0 + tokenIndex.dict)
                pushByte(tokenIndex.index)
            } else if (typeof str !== 'string') {
                throw new TypeError('Invalid node: tag must be a string')
            } else if (isNibble(str)) writePacked(str, 'nibble')
            else if (isHex(str)) writePacked(str, 'hex')
            else {
                const jid = getLosslessJid(str)
                if (jid) writeJid(jid); else writeStringRaw(str)
            }
        }
        const writeListStart = (n) => {
            if (n === 0) pushByte(TAGS.LIST_EMPTY)
            else if (n < 256) pushBytes([TAGS.LIST_8, n])
            else { pushByte(TAGS.LIST_16); pushBytes([(n >> 8) & 0xff, n & 0xff]) }
        }
        if (!tag) throw new Error('Invalid node: tag cannot be undefined')
        const validAttributes = Object.keys(attrs || {}).filter(k => typeof attrs[k] === 'string')
        writeListStart(2 * validAttributes.length + 1 + (typeof content !== 'undefined' ? 1 : 0))
        writeString(tag)
        for (const key of validAttributes) { writeString(key); writeString(attrs[key]) }
        if (typeof content === 'string') writeString(content)
        else if (Buffer.isBuffer(content) || content instanceof Uint8Array) { writeByteLength(content.length); pushBytes(content) }
        else if (Array.isArray(content)) {
            const valid = content.filter(item => item && (item.tag || Buffer.isBuffer(item) || item instanceof Uint8Array || typeof item === 'string'))
            writeListStart(valid.length)
            for (const item of valid) inner(item)
        } else if (typeof content !== 'undefined') {
            throw new Error(`invalid children for header "${tag}": ${content} (${typeof content})`)
        }
    }
    inner(node)
    return Buffer.from(buffer)
}

// ---- random corpus ----
const TOKENS = Object.keys(TOKEN_MAP)
const makeRandom = () => {
    let state = 42
    return (limit) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % limit }
}
const makeNodes = (count) => {
    const random = makeRandom()
    const pick = (values) => values[random(values.length)]
    const chars = (alphabet, length) => Array.from({ length }, () => pick([...alphabet])).join('')
    const string = () => pick([
        () => '',
        () => pick(TOKENS),
        () => 'toString',
        () => chars('0123456789-.', 1 + random(140)),
        () => chars('0123456789ABCDEF', 1 + random(140)),
        () => chars('abcdef0123456789', 1 + random(20)),
        () => chars('aZ é€😀@:_ ', 1 + random(300)),
        () => `${chars('0123456789', 5 + random(12))}@${pick(['s.whatsapp.net', 'lid', 'g.us', 'hosted', 'hosted.lid', 'c.us', 'newsletter'])}`,
        () => `${chars('0123456789', 12)}:${random(300)}@${pick(['s.whatsapp.net', 'lid', 'g.us', 'hosted.lid'])}`,
        () => `user${random(100)}@example.com`
    ])()
    const bytes = () => Uint8Array.from({ length: pick([0, 1, 33, 255, 256, 5000]) }, () => random(256))
    const node = (depth) => ({
        tag: string() || 'iq',
        attrs: Object.fromEntries(Array.from({ length: random(5) }, () => [string(), pick([string, () => 5, () => null, () => undefined])()])),
        content: pick([() => undefined, string, bytes, () => (depth ? Array.from({ length: pick([0, 1, 3, 8]) }, () => node(depth - 1)) : [])])()
    })
    return Array.from({ length: count }, () => node(3))
}

const bytesNode = (length) => ({ tag: 'enc', attrs: { v: '2' }, content: new Uint8Array(length).fill(7) })
const BAD_NODE = { tag: 'message', attrs: {}, content: [bytesNode(50), { tag: 'to', attrs: {}, content: 5 }] }

test('#3403 writes the same bytes as the array encoder', () => {
    const different = makeNodes(2000).filter(node => !encodeBinaryNode(node).equals(encodeWithArray(node)))
    assert.deepEqual(different, [])
})

test('#3403 fails with the same error and leaves the same bytes in the caller array', () => {
    const buffer = [9]
    const before = [9]
    assert.throws(() => encodeBinaryNode(BAD_NODE, undefined, buffer), /invalid children for header "to"/)
    assert.throws(() => encodeWithArray(BAD_NODE, undefined, before), /invalid children for header "to"/)
    assert.ok(buffer.length > 50)
    assert.deepEqual(buffer, before)
})

test('#3403 writes content at every length boundary', async () => {
    for (const length of [0, 1, 255, 256, 4080, 4096, 65536, (1 << 20) - 1, 1 << 20]) {
        const node = bytesNode(length)
        const decoded = await decodeBinaryNode(encodeBinaryNode(node))
        assert.deepEqual(decoded.attrs, node.attrs)
        assert.equal(Buffer.compare(Buffer.from(decoded.content), Buffer.from(node.content)), 0, `length ${length}`)
    }
})

test('#3403 writes lists of more than 255 nodes', async () => {
    const node = { tag: 'list', attrs: {}, content: Array.from({ length: 300 }, (_, i) => bytesNode(i)) }
    const { content } = await decodeBinaryNode(encodeBinaryNode(node))
    assert.deepEqual(content.map(child => child.content.length), node.content.map((_, i) => i))
})

test('#3403 does not change bytes it returned before (scratch reuse)', () => {
    const nodes = [bytesNode(40), bytesNode(3000), bytesNode(100000)]
    const results = nodes.map(node => encodeBinaryNode(node))
    const copies = results.map(result => Buffer.from(result))
    for (let i = 0; i < 50; i++) encodeBinaryNode({ tag: 'iq', attrs: {}, content: new Uint8Array(i * 200).fill(255) })
    assert.deepEqual(results.map((result, i) => result.equals(copies[i])), [true, true, true])
})

test('#3403 writes in front of and into the caller array', () => {
    const node = bytesNode(5000)
    const buffer = [1, 2, 3]
    const encoded = encodeBinaryNode(node, undefined, buffer)
    assert.deepEqual([...encoded], [1, 2, 3, ...encodeBinaryNode(node).subarray(1)])
    assert.deepEqual(buffer, [...encoded])
})

test('#3403 can be called while another node is written', () => {
    const inner = bytesNode(6000)
    const expected = encodeBinaryNode(inner)
    let encodedInside
    const outer = {
        tag: 'message',
        attrs: { to: '123@lid' },
        get content() {
            encodedInside = encodeBinaryNode(inner)
            return [bytesNode(20)]
        }
    }
    assert.deepEqual(encodeBinaryNode(outer), encodeBinaryNode({ tag: 'message', attrs: { to: '123@lid' }, content: [bytesNode(20)] }))
    assert.deepEqual(encodedInside, expected)
})

test('#3403 writes the real bytes if the length property lies', () => {
    for (const length of [6, 1]) {
        const bytes = () => Object.defineProperty(new Uint8Array([1, 2]), 'length', { value: length })
        const node = (content) => ({ tag: 'enc', attrs: {}, content })
        const expected = encodeBinaryNode(node(new Uint8Array([1, 2])))
        encodeBinaryNode(bytesNode(200)) // what must not show up in the next node
        assert.deepEqual(encodeBinaryNode(node(bytes())), expected)
        assert.deepEqual(encodeBinaryNode(node(bytes()), undefined, [0]), expected)
    }
})

test('#3403 adds nothing to the caller array for a byte that cannot be stored', () => {
    const notANumber = { valueOf: () => { throw new TypeError('not a number') } }
    const tables = { TOKEN_MAP, TAGS: { ...TAGS, BINARY_8: notANumber } }
    const buffer = []
    const before = []
    encodeBinaryNode({ tag: 'enc', attrs: {}, content: new Uint8Array(200).fill(255) })
    assert.throws(() => encodeBinaryNode(bytesNode(5), tables, buffer), /not a number/)
    assert.throws(() => encodeWithArray(bytesNode(5), tables, before), /not a number/)
    assert.deepEqual(buffer, before)
})

test('#3403 rejects a non-string tag and a non-array caller buffer', () => {
    for (const tag of [123456789, {}, () => {}]) {
        assert.throws(() => encodeBinaryNode({ tag, attrs: {} }), TypeError)
        assert.throws(() => encodeWithArray({ tag, attrs: {} }), TypeError)
    }
    for (const buffer of [null, false, 0, '']) {
        assert.throws(() => encodeBinaryNode(bytesNode(5), undefined, buffer), TypeError)
    }
})

test('#3403 works after a node that could not be written', () => {
    const good = bytesNode(100)
    const expected = encodeBinaryNode(good)
    assert.throws(() => encodeBinaryNode(BAD_NODE), /invalid children for header "to"/)
    assert.deepEqual(encodeBinaryNode(good), expected)
    assert.throws(() => encodeBinaryNode(BAD_NODE, undefined, []))
    assert.deepEqual(encodeBinaryNode(good), expected)
})
