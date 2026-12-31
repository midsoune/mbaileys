'use strict'
// Group voice chat signaling matching baileys-voip/whatsapp-rust (MIT) shapes.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const m = require('../lib')
const GROUP = '120363000000000000@g.us'
const CREATOR = '212600000000@lid'
const CALL_ID = 'ABCDEF0123456789ABCDEF0123456789'

test('phashV1 matches whatsapp-rust vector', () => {
    const lids = Array.from({ length: 50 }, (_, i) => `${i + 1}00000@lid`)
    assert.equal(m.computeVoiceChatPhash(lids), '1:V0c9Bf/r')
    assert.equal(m.computeVoiceChatPhash([...lids].reverse()), '1:V0c9Bf/r')
})
test('start node is lightweight offer with phash group_info', () => {
    const node = m.buildVoiceChatStartNode(CALL_ID, CREATOR, GROUP, { phash: '1:abc' })
    assert.equal(node.tag, 'offer')
    assert.equal(node.attrs.lightweight, '1')
    assert.equal(node.attrs['group-jid'], GROUP)
    assert.deepEqual(node.content.map(c => c.tag), ['audio', 'net', 'group_info'])
    assert.equal(node.content[2].attrs.phash, '1:abc')
})
test('join node is lobby, query only when asked', () => {
    assert.equal(m.buildVoiceChatJoinNode(CALL_ID, CREATOR, GROUP).tag, 'lobby')
    assert.equal(m.buildVoiceChatJoinNode(CALL_ID, CREATOR, GROUP).attrs.query, undefined)
    assert.equal(m.buildVoiceChatJoinNode(CALL_ID, CREATOR, GROUP, { query: true }).attrs.query, '1')
})
test('wave one is invite offer vc_wave, wave all is phash offer vc_wave_all', () => {
    const one = m.buildVoiceChatWaveNode(CALL_ID, CREATOR, { groupJid: GROUP, users: ['1@lid'] })
    assert.deepEqual(one.content.map(c => c.tag), ['audio', 'silence', 'net', 'destination', 'group_info'])
    assert.equal(one.content[1].attrs.reason, 'vc_wave')
    const all = m.buildVoiceChatWaveNode(CALL_ID, CREATOR, { groupJid: GROUP, phash: '1:abc' })
    assert.equal(all.content[1].attrs.reason, 'vc_wave_all')
    assert.equal(all.content.at(-1).attrs.phash, '1:abc')
})
test('inbound lightweight offer parses voice chat + silence reason', () => {
    const offer = { tag: 'offer', attrs: { 'call-id': CALL_ID, 'call-creator': CREATOR, 'group-jid': GROUP, lightweight: '1' },
        content: [{ tag: 'silence', attrs: { reason: 'vc_wave_all' } }] }
    const details = m.parseCallSignalingDetails(offer)
    assert.equal(details.isVoiceChat, true)
    assert.equal(details.silenceReason, 'vc_wave_all')
    assert.equal(details.waveAll, true)
})
test('socket surface and README name voice chat methods', () => {
    const send = fs.readFileSync(path.join(__dirname, '..', 'lib', 'Socket', 'messages-send.js'), 'utf8')
    const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')
    for (const name of ['startVoiceChat', 'joinVoiceChat', 'waveVoiceChat', 'waveAllVoiceChat', 'leaveVoiceChat']) {
        assert.ok(send.includes(name), name)
        assert.ok(readme.includes(name), name)
    }
})
