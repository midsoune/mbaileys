'use strict'
// Offline: binary node round-trip, event buffer flush, multi-file auth
// round-trip in a temp dir. No network, no WhatsApp session.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const m = require('../lib')

test('binary node encode/decode round-trip', async () => {
    const node = {
        tag: 'message',
        attrs: { id: 'ABC123', from: '212600000000@s.whatsapp.net', type: 'text' },
        content: [{ tag: 'body', attrs: {}, content: Buffer.from('hello') }]
    }
    const decoded = await m.decodeBinaryNode(m.encodeBinaryNode(node))
    assert.equal(decoded.tag, 'message')
    assert.equal(decoded.attrs.id, 'ABC123')
    assert.equal(decoded.attrs.from, '212600000000@s.whatsapp.net')
    assert.equal(Buffer.from(decoded.content[0].content).toString(), 'hello')
})

test('event buffer holds then flushes in order', () => {
    const eb = m.makeEventBuffer(m.logger.child({ class: 'test' }))
    const got = []
    eb.on('chats.upsert', chats => got.push(...chats.map(c => c.id)))
    eb.buffer()
    eb.emit('chats.upsert', [{ id: '1@g.us' }])
    eb.emit('chats.upsert', [{ id: '2@g.us' }])
    assert.deepEqual(got, [])
    eb.flush()
    assert.deepEqual(got, ['1@g.us', '2@g.us'])
})

test('multi-file auth state round-trip with 0600 creds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-auth-'))
    try {
        const { state, saveCreds } = await m.useMultiFileAuthState(dir)
        assert.ok(state.creds.noiseKey)
        await saveCreds()
        const credsPath = path.join(dir, 'creds.json')
        assert.ok(fs.existsSync(credsPath))
        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(credsPath).mode & 0o777, 0o600)
        }
        await state.keys.set({ 'pre-key': { 1: { public: Buffer.from([1, 2, 3]) } } })
        const got = await state.keys.get('pre-key', ['1', 'missing'])
        assert.ok(got['1'])
        assert.equal(got.missing, undefined)
        // Reopening reads the same identity back, it does not mint a new one.
        const again = await m.useMultiFileAuthState(dir)
        assert.deepEqual(
            Buffer.from(again.state.creds.noiseKey.public),
            Buffer.from(state.creds.noiseKey.public))
    } finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
})
