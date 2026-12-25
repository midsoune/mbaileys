const { test } = require('node:test')
const assert = require('node:assert/strict')
const expect = (actual) => ({
    toBe: (e) => assert.equal(actual, e),
    toEqual: (e) => assert.deepEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e)),
    not: { toContain: (e) => assert.ok(!String(actual).includes(e)) },
    resolves: { toEqual: async (e) => assert.deepEqual(await actual, e) }
})
// Baileys 7.3.1 security fixes ported to the fork.
const { areJidsSameAccount } = require('../../WABinary')
const { isGroupHistoryReceiver } = require('../group-history')
const { processSyncAction } = require('../chat-utils')

test('a phone number and a LID with the same digits are not the same account', () => {
    expect(areJidsSameAccount('212637350161@s.whatsapp.net', '212637350161@lid')).toBe(false)
    expect(areJidsSameAccount('212637350161:3@s.whatsapp.net', '212637350161@c.us')).toBe(true)
    expect(areJidsSameAccount('212637350161@lid', '212637350161@hosted.lid')).toBe(true)
    expect(areJidsSameAccount('212637350161@g.us', '212637350161@s.whatsapp.net')).toBe(false)
    expect(areJidsSameAccount(undefined, '212637350161@lid')).toBe(false)
})

test('group history receiver check tells PN and LID apart', () => {
    const metadata = { historyReceivers: ['212637350161@lid'] }
    expect(isGroupHistoryReceiver(metadata, ['212637350161@s.whatsapp.net'])).toBe(false)
    expect(isGroupHistoryReceiver(metadata, ['212637350161@lid'])).toBe(true)
})

test('secret-bearing sync actions are redacted in logs and events', () => {
    const secret = Buffer.from([0xde, 0xad, 0xbe, 0xef])
    const logged = []
    const logger = { trace: (o) => logged.push(JSON.stringify(o)), debug: (o) => logged.push(JSON.stringify(o)) }
    const emitted = []
    const ev = { emit: (name, data) => emitted.push([name, JSON.stringify(data)]) }
    const syncAction = {
        syncAction: { value: { sharedDeviceSecretAction: { secret, ttlMs: 60000 } }, version: 1 },
        index: ['shared_device_secret', '', '', ''],
        operation: 0
    }
    processSyncAction(syncAction, ev, { id: '212637350161@s.whatsapp.net' }, undefined, logger)
    expect(logged.join('')).not.toContain('222,173,190,239')
    expect(emitted.map(([, d]) => d).join('')).not.toContain('222,173,190,239')
    expect(logged.join('')).toContain('[redacted]')
})

test('chat lock secret code is redacted, hideLockedChats still emitted', () => {
    const secret = Buffer.from([0xde, 0xad, 0xbe, 0xef])
    const logged = []
    const logger = { trace: (o) => logged.push(JSON.stringify(o)), debug: (o) => logged.push(JSON.stringify(o)) }
    const emitted = []
    const ev = { emit: (name, data) => emitted.push([name, data]) }
    const syncAction = {
        syncAction: { value: { chatLockSettings: { hideLockedChats: true, secretCode: { transformedData: secret } } }, version: 1 },
        index: ['setting_chatLock', '', '', ''],
        operation: 0
    }
    processSyncAction(syncAction, ev, { id: '212637350161@s.whatsapp.net' }, undefined, logger)
    expect(logged.join('')).not.toContain('222,173,190,239')
    expect(emitted.some(([n, d]) => n === 'chats.lock-settings' && d.hideLockedChats === true && d.hasSecretCode)).toBe(true)
})
