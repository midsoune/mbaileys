'use strict'
// Offline identity fixtures (F18/F27/F28): PN/LID/hosted namespaces must
// never be conflated, corrupt JIDs must not validate, and the decryption
// author is the participant for group/status, the sender for chat.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const m = require('../lib')

test('JID validators accept real forms incl. hosted', () => {
    assert.equal(m.isPnUser('212600000000@s.whatsapp.net'), true)
    assert.equal(m.isPnUser('212600000000:5@s.whatsapp.net'), true)
    assert.equal(m.isLidUser('123456789012345@lid'), true)
    assert.equal(m.isHostedPnUser('212600000000@hosted'), true)
    assert.equal(m.isHostedLidUser('123456789012345@hosted.lid'), true)
    assert.equal(m.isJidGroup('120363000000000000@g.us'), true)
    assert.equal(m.isJidGroup('212600000000-1600000000@g.us'), true)
    assert.equal(m.isJidNewsletter('120363000000000000@newsletter'), true)
    assert.equal(m.isJidStatusBroadcast('status@broadcast'), true)
    assert.equal(m.isValidJid('0@c.us'), true)
})

test('JID validators reject corrupt forms', () => {
    for (const bad of ['abc@s.whatsapp.net', '@lid', '123@x@lid', '123:abc@lid',
        'abc@g.us', 'abc@newsletter', '123@unknown.example', '', undefined, null, 123]) {
        assert.equal(m.isValidJid(bad), false, String(bad))
        assert.equal(m.isPnUser(bad), false, String(bad))
    }
    assert.equal(m.jidDecode('123:abc@s.whatsapp.net'), undefined)
    assert.equal(m.jidDecode('a@b@c.us'), undefined)
    assert.equal(m.jidDecode('@lid'), undefined)
    // bare server-address forms are real protocol iq targets
    assert.equal(m.jidDecode('@s.whatsapp.net')?.server, 's.whatsapp.net')
    assert.equal(m.jidDecode('@g.us')?.server, 'g.us')
})

test('same digits in different namespaces are not the same account', () => {
    assert.equal(m.areJidsSameAccount('212600000000@s.whatsapp.net', '212600000000@lid'), false)
    assert.equal(m.areJidsSameAccount('212600000000@s.whatsapp.net', '212600000000:5@s.whatsapp.net'), true)
    assert.equal(m.areJidsSameAccount('123@lid', '123@hosted.lid'), true)
    assert.equal(m.jidNormalizedUser('212600000000:5@s.whatsapp.net'), '212600000000@s.whatsapp.net')
    assert.equal(m.jidNormalizedUser('212600000000@c.us'), '212600000000@s.whatsapp.net')
})

test('decodeMessageNode author/sender per chat kind', () => {
    const me = '212600000001@s.whatsapp.net'
    const cases = [
        [{ id: '1', from: '212600000000@s.whatsapp.net' }, '212600000000@s.whatsapp.net', 'chat'],
        [{ id: '2', from: '123456789012345@lid' }, '123456789012345@lid', 'chat'],
        [{ id: '3', from: '212600000000@hosted' }, '212600000000@hosted', 'chat'],
        [{ id: '4', from: '123456789012345@hosted.lid' }, '123456789012345@hosted.lid', 'chat'],
        [{ id: '5', from: '120363000000000000@g.us', participant: '123456789012345@lid' }, '123456789012345@lid', 'group'],
        [{ id: '6', from: 'status@broadcast', participant: '212600000000@s.whatsapp.net' }, '212600000000@s.whatsapp.net', 'other_status'],
        [{ id: '7', from: '120363000000000000@newsletter' }, '120363000000000000@newsletter', 'newsletter']
    ]
    for (const [attrs, author, msgType] of cases) {
        const out = m.decodeMessageNode({ tag: 'message', attrs, content: [] }, me, undefined)
        assert.equal(out.author, author, attrs.id)
        assert.equal(out.msgType, msgType, attrs.id)
        // sender is the chat for non-chat kinds, the author for chat
        assert.equal(out.sender, msgType === 'chat' ? author : attrs.from, attrs.id)
    }
})

test('Browsers.android argument is isBusiness, not a version', () => {
    assert.deepEqual(m.Browsers.android(false), ['Android', 'Android', ''])
    assert.deepEqual(m.Browsers.android(true), ['Android', 'SMBA', ''])
    assert.deepEqual(m.Browsers.android('14'), ['Android', 'SMBA', '']) // legacy
    assert.deepEqual(m.Browsers.android('13'), ['Android', 'Android', '']) // legacy
})
