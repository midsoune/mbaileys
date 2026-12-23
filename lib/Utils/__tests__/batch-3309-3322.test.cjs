"use strict"
// Upstream #3309/#3320/#3311/#3322/#3304/#3321/#3319 (trimmed) ports.
// Run: node --test lib/Utils/__tests__/batch-3309-3322.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')

const { proto } = require('../../../WAProto')
const ME = '15550000001@s.whatsapp.net'
const PEER = '15550000002@s.whatsapp.net'
// Stub the chats socket, then load through lib/index: the fork has a
// pre-existing circular require (messages -> modern-messages ->
// process-message -> messages) that only resolves in entry-point order.
const chatsPath = require.resolve('../../Socket/chats')
let queryImpl = async () => { throw new Error('query not stubbed') }
const ev = new EventEmitter()
ev.createBufferedFunction = fn => fn
require.cache[chatsPath] = {
    id: chatsPath, filename: chatsPath, loaded: true,
    exports: {
        makeChatsSocket: () => ({
            authState: { creds: { me: { id: ME } } },
            ev, ws: new EventEmitter(),
            query: node => queryImpl(node),
            upsertMessage: async () => {},
            cleanDirtyBits: async () => {}
        })
    }
}
require('../../../lib')
const { isGroupHistoryShareableMessage } = require('../group-history')
const { isRealMessage } = require('../process-message')
const {
    getContentType, normalizeMessageContent, generateWAMessageContent,
    generateWAMessageFromContent, generateForwardMessageContent,
    prepareDisappearingMessageSettingContent
} = require('../messages')
const { isGroupStatusAddon } = require('../group-status')
const { encodeWAM } = require('../../WAM/encode')


// ---- #3309 ----
test('getContentType skips fastRatchetKeySenderKeyDistributionMessage', () => {
    assert.equal(getContentType({
        fastRatchetKeySenderKeyDistributionMessage: { groupId: '1@g.us' },
        imageMessage: { mimetype: 'image/jpeg' }
    }), 'imageMessage')
    assert.equal(getContentType({ imageMessage: null, conversation: 'hi' }), 'conversation')
})

test('empty wrapper normalizes to undefined and is not a real/unread message', () => {
    for (const message of [{ viewOnceMessage: {} }, { ephemeralMessage: {} }, { spoilerMessage: {} }]) {
        assert.equal(normalizeMessageContent(message), undefined)
        assert.equal(isRealMessage({ key: { remoteJid: PEER, id: 'A' }, message }), false)
    }
    // payload wrapper without a `message` field stays wrapped
    const scheduled = { conditionalRevealMessage: { revealKeyId: 'rk-1' } }
    assert.deepEqual(normalizeMessageContent(scheduled), scheduled)
})

test('{ limitSharing: bool } is wrapped in limitSharingMessage', async () => {
    for (const enabled of [true, false]) {
        const content = await generateWAMessageContent({ limitSharing: enabled }, {})
        assert.equal(content.protocolMessage ?? undefined, undefined)
        const protocol = content.limitSharingMessage.message.protocolMessage
        assert.equal(protocol.type, proto.Message.ProtocolMessage.Type.LIMIT_SHARING)
        assert.equal(protocol.limitSharing.sharingLimited, enabled)
        assert.equal(protocol.limitSharing.trigger, proto.LimitSharing.TriggerType.CHAT_SETTING)
        assert.equal(normalizeMessageContent(content).protocolMessage.type,
            proto.Message.ProtocolMessage.Type.LIMIT_SHARING)
        assert.equal(isGroupStatusAddon(content), true)
    }
})

test('view-once inside any wrapper is not group-history shareable', () => {
    const image = { imageMessage: { mimetype: 'image/jpeg' } }
    const cases = [
        { spoilerMessage: { message: { viewOnceMessage: { message: image } } } },
        { groupMentionedMessage: { message: { viewOnceMessageV2: { message: image } } } },
        { ephemeralMessage: { message: { spoilerMessage: { message: { viewOnceMessage: { message: image } } } } } },
        { deviceSentMessage: { message: { viewOnceMessage: { message: image } } } },
        { spoilerMessage: { message: { imageMessage: { viewOnce: true } } } }
    ]
    for (const message of cases) {
        assert.equal(isGroupHistoryShareableMessage({ message }), false, JSON.stringify(message))
    }
    assert.equal(isGroupHistoryShareableMessage({ message: { spoilerMessage: { message: image } } }), true)
})

// ---- #3311 forwarding ----
const fwd = (message, fromMe, force) =>
    generateForwardMessageContent({ key: { fromMe, remoteJid: PEER, id: 'F1' }, message }, force)

test('forwarding: content only, contextInfo replaced, score +1', () => {
    const out = fwd({
        senderKeyDistributionMessage: { groupId: '1@g.us' },
        messageContextInfo: { messageSecret: Buffer.alloc(32) },
        extendedTextMessage: {
            text: 'hi',
            contextInfo: { forwardingScore: 2, isForwarded: true, mentionedJid: [PEER], stanzaId: 'X' }
        }
    }, false)
    assert.deepEqual(Object.keys(out), ['extendedTextMessage'])
    assert.deepEqual({ ...out.extendedTextMessage.contextInfo }, { forwardingScore: 3, isForwarded: true })
})

test('forwarding own message: no score without force, numeric force kept', () => {
    const msg = { conversation: 'mine' }
    const own = fwd(msg, true)
    assert.equal(own.extendedTextMessage.text, 'mine')
    assert.equal(own.extendedTextMessage.contextInfo?.forwardingScore || 0, 0)
    assert.equal(fwd(msg, true, true).extendedTextMessage.contextInfo.forwardingScore, 1)
    assert.equal(fwd(msg, true, 5).extendedTextMessage.contextInfo.forwardingScore, 5)
    assert.equal(fwd(msg, false).extendedTextMessage.contextInfo.forwardingScore, 1)
})

test('forwarding re-wraps lottie/audioStickerPack but not spoiler', () => {
    const sticker = { stickerMessage: { mimetype: 'image/webp', isLottie: true } }
    const lottie = fwd({ lottieStickerMessage: { message: sticker } }, false)
    assert.ok(lottie.lottieStickerMessage.message.stickerMessage)
    assert.equal(lottie.lottieStickerMessage.message.stickerMessage.contextInfo.forwardingScore, 1)

    const pack = { stickerPackMessage: { name: 'Pack', publisher: 'Me' } }
    const packed = fwd({ audioStickerPackMessage: { message: pack } }, false)
    assert.ok(packed.audioStickerPackMessage.message.stickerPackMessage)

    const spoiler = fwd({ spoilerMessage: { message: { extendedTextMessage: { text: 'secret' } } } }, false)
    assert.equal(spoiler.spoilerMessage ?? undefined, undefined)
    assert.equal(spoiler.extendedTextMessage.text, 'secret')
})

test('disappearing setting carries disappearingMode', () => {
    const content = prepareDisappearingMessageSettingContent(86400)
    const protocol = content.ephemeralMessage.message.protocolMessage
    assert.equal(Number(protocol.ephemeralExpiration), 86400)
    assert.equal(protocol.disappearingMode.trigger, proto.DisappearingMode.Trigger.CHAT_SETTING)
    assert.equal(protocol.disappearingMode.initiatedByMe, true)
})

test('conversation becomes extended text with a disappearing timer; bad timers dropped', () => {
    const timed = generateWAMessageFromContent(PEER, { conversation: 'hi' },
        { userJid: ME, ephemeralExpiration: '86400' })
    assert.equal(timed.message.extendedTextMessage.text, 'hi')
    assert.equal(Number(timed.message.extendedTextMessage.contextInfo.expiration), 86400)

    const bad = generateWAMessageFromContent(PEER, { conversation: 'hi' },
        { userJid: ME, ephemeralExpiration: 'abc' })
    assert.equal(bad.message.conversation, 'hi')

    const negative = generateWAMessageFromContent(PEER, { extendedTextMessage: { text: 'hi' } },
        { userJid: ME, ephemeralExpiration: -5 })
    assert.equal(Number(negative.message.extendedTextMessage.contextInfo.expiration), 0)
})

// ---- #3322 quoted ----
test('quoted without key throws Boom 400', () => {
    assert.throws(
        () => generateWAMessageFromContent(PEER, { conversation: 'hi' },
            { userJid: ME, quoted: { message: { conversation: 'x' } } }),
        err => err.output?.statusCode === 400)
})

test('quoted without content warns with quotedId and sends without quote', () => {
    const warnings = []
    const out = generateWAMessageFromContent(PEER, { conversation: 'hi' }, {
        userJid: ME,
        logger: { warn: (obj, msg) => warnings.push([obj, msg]) },
        quoted: { key: { remoteJid: PEER, id: 'Q1', fromMe: false } }
    })
    assert.equal(warnings.length, 1)
    assert.deepEqual(warnings[0][0], { quotedId: 'Q1' })
    assert.equal(out.message.extendedTextMessage.contextInfo?.quotedMessage ?? undefined, undefined)
})

// ---- #3321 WAM encode ----
test('WAM encode: FLAG_FIELD on fields, FLAG_EXTENDED only on last, null props skipped', () => {
    const buf = encodeWAM({
        protocolVersion: 5, sequence: 1,
        events: [{
            WebcFingerprint: {
                globals: {},
                props: {
                    webcDocumentWebdriverEvaluate: true,
                    webcCanvasFingerprint: null,
                    webcDocumentSeleniumEvaluate: undefined,
                    webcDocumentDriverEvaluate: false
                }
            }
        }]
    })
    // records after the 8-byte header: [header][key][value?]
    const records = []
    let offset = 8
    while (offset < buf.length) {
        const header = buf.readUInt8(offset++)
        const wide = (header & 8) !== 0
        const key = wide ? buf.readUInt16LE(offset) : buf.readUInt8(offset)
        offset += wide ? 2 : 1
        const valueType = header >> 4
        if (valueType === 3) offset += 1
        else if (valueType === 4) offset += 2
        else if (valueType === 5) offset += 4
        else if (valueType === 7) offset += 8
        records.push({ type: header & 3, extended: (header & 4) !== 0, key })
    }
    // event record (type 1), then two field records (type 2); only last extended
    assert.deepEqual(records.map(r => r.type), [1, 2, 2])
    assert.deepEqual(records.map(r => r.extended), [false, false, true])
})

// ---- #3320 + #3319 groups (chats socket stubbed above) ----
const { makeGroupsSocket, extractGroupMetadata } = require('../../Socket/groups')
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const sock = makeGroupsSocket({ logger: silent })

const fullGroup = (id, subject) => ({
    tag: 'group',
    attrs: { id, subject, creation: '1700000000', s_t: '1700000000' },
    content: [{ tag: 'participant', attrs: { jid: PEER } }]
})
const iqGroups = groups => ({
    tag: 'iq', attrs: { type: 'result' },
    content: [{ tag: 'groups', attrs: {}, content: groups }]
})

test('groupFetchAllParticipating re-requests truncated groups in <=50k batches, skips error/no-id', async () => {
    const calls = []
    const replies = [
        iqGroups([
            fullGroup('120363000000000001', 'Small'),
            { tag: 'group', attrs: { id: '120363000000000002', truncated: 'true', size: '30000' } },
            { tag: 'group', attrs: { id: '120363000000000003', truncated: 'true', size: '30000' } },
            { tag: 'group', attrs: { error: '403' } },
            { tag: 'group', attrs: { subject: 'No id' } }
        ]),
        iqGroups([fullGroup('120363000000000002', 'Large 1')]),
        iqGroups([
            fullGroup('120363000000000003', 'Large 2'),
            { tag: 'group', attrs: { id: '120363000000000004', error: '403' } }
        ])
    ]
    queryImpl = async node => { calls.push(node); return replies.shift() }

    const groups = await sock.groupFetchAllParticipating()
    assert.equal(calls.length, 3)
    const requested = call => call.content[0].content.map(g => g.attrs.jid)
    assert.equal(calls[1].content[0].attrs.context, 'get_participating_groups_paginated')
    assert.deepEqual(requested(calls[1]), ['120363000000000002@g.us'])
    assert.deepEqual(requested(calls[2]), ['120363000000000003@g.us'])
    assert.deepEqual(Object.keys(groups).sort(), [
        '120363000000000001@g.us', '120363000000000002@g.us', '120363000000000003@g.us'
    ])
    assert.equal(groups['120363000000000002@g.us'].participants.length, 1)
})

test('groupAcceptInvite accepts membership_approval_request', async () => {
    queryImpl = async () => ({
        tag: 'iq', attrs: { type: 'result' },
        content: [{ tag: 'membership_approval_request', attrs: { jid: '120363000000000009@g.us' } }]
    })
    assert.equal(await sock.groupAcceptInvite('CODE'), '120363000000000009@g.us')
})

test('groupRevokeInviteV4 returns false on participant error', async () => {
    queryImpl = async () => ({
        tag: 'iq', attrs: { type: 'result' },
        content: [{
            tag: 'revoke', attrs: {},
            content: [{ tag: 'participant', attrs: { jid: PEER, error: '404' } }]
        }]
    })
    assert.equal(await sock.groupRevokeInviteV4('120363000000000001@g.us', PEER), false)
    queryImpl = async () => ({
        tag: 'iq', attrs: { type: 'result' },
        content: [{
            tag: 'revoke', attrs: {},
            content: [{ tag: 'participant', attrs: { jid: PEER } }]
        }]
    })
    assert.equal(await sock.groupRevokeInviteV4('120363000000000001@g.us', PEER), true)
})

test('isCommunityAnnounce from default_sub_community or default_sub_group (#3319)', () => {
    for (const tag of ['default_sub_community', 'default_sub_group']) {
        const meta = extractGroupMetadata({
            tag: 'iq', attrs: { type: 'result' },
            content: [{
                tag: 'group',
                attrs: { id: '120363000000000010', subject: 'Announce' },
                content: [{ tag, attrs: {} }]
            }]
        })
        assert.equal(meta.isCommunityAnnounce, true, tag)
    }
})
