"use strict"
const { test } = require('node:test')
const assert = require('node:assert')
const { makeNonAdminMessageCheck } = require('../lib/Utils/admin-only-groups')
const { proto } = require('../WAProto')
const Type = proto.Message.ProtocolMessage.Type

const GROUP = '120363000000000001@g.us'
const ADMIN = { id: '200000000000001@lid', phoneNumber: '15550000001@s.whatsapp.net', admin: 'admin' }
const MEMBER = { id: '200000000000002@lid', phoneNumber: '15550000002@s.whatsapp.net', admin: null }
const group = (extra = {}) => ({ id: GROUP, announce: true, participants: [ADMIN, MEMBER], ...extra })
const message = (key = {}, content = { conversation: 'hi' }) => ({
    key: { remoteJid: GROUP, fromMe: false, id: 'A1', participant: MEMBER.id, ...key },
    message: content
})
const setup = (metadata, enabled = true) => {
    let cacheCalls = 0
    const check = makeNonAdminMessageCheck(
        { dropNonAdminMessages: enabled, cachedGroupMetadata: async () => { cacheCalls++; return metadata } },
        { getLIDForPN: async () => null, getPNForLID: async () => null },
        { warn: () => {} }
    )
    return { check, calls: () => cacheCalls }
}

test('#3259 off by default: cache never read, message kept', async () => {
    const { check, calls } = setup(group(), false)
    assert.strictEqual(await check(message()), false)
    assert.strictEqual(calls(), 0)
})

test('#3259 blocks member text (LID, PN, unknown sender, wrapped)', async () => {
    const { check } = setup(group())
    assert.strictEqual(await check(message()), true)
    assert.strictEqual(await check(message({ participant: MEMBER.phoneNumber })), true)
    assert.strictEqual(await check(message({ participant: '200000000000009@lid' })), true)
    assert.strictEqual(await check(message({}, { ephemeralMessage: { message: { conversation: 'hi' } } })), true)
})

test('#3259 keeps admin (LID/device/PN), own, direct', async () => {
    const { check } = setup(group())
    assert.strictEqual(await check(message({ participant: ADMIN.id })), false)
    assert.strictEqual(await check(message({ participant: '200000000000001:7@lid' })), false)
    assert.strictEqual(await check(message({ participant: ADMIN.phoneNumber })), false)
    assert.strictEqual(await check(message({ fromMe: true })), false)
    assert.strictEqual(await check(message({ remoteJid: MEMBER.phoneNumber, participant: undefined })), false)
})

test('#3259 keeps when not cached / not announce / no admins / cache throws', async () => {
    assert.strictEqual(await setup(undefined).check(message()), false)
    assert.strictEqual(await setup(group({ announce: false })).check(message()), false)
    assert.strictEqual(await setup(group({ participants: [MEMBER] })).check(message()), false)
    const check = makeNonAdminMessageCheck(
        { dropNonAdminMessages: true, cachedGroupMetadata: async () => { throw new Error('cache down') } },
        { getLIDForPN: async () => null, getPNForLID: async () => null },
        { warn: () => {} }
    )
    assert.strictEqual(await check(message()), false)
})

test('#3259 keeps member reactions/votes/event/deletion/unschedule/label/sender-key', async () => {
    const { check } = setup(group())
    for (const content of [
        { reactionMessage: { text: 'x' } },
        { pollUpdateMessage: { pollCreationMessageKey: {} } },
        { encEventResponseMessage: { eventCreationMessageKey: {} } },
        { protocolMessage: { type: Type.REVOKE } },
        { protocolMessage: { type: Type.MESSAGE_UNSCHEDULE } },
        { protocolMessage: { type: Type.GROUP_MEMBER_LABEL_CHANGE } },
        { ephemeralMessage: { message: { reactionMessage: { text: 'x' } } } },
        { senderKeyDistributionMessage: { groupId: GROUP }, messageContextInfo: {} }
    ]) {
        assert.strictEqual(await check(message({}, content)), false, JSON.stringify(content))
    }
})

test('#3259 blocks member edits and settings, allowed field cannot smuggle text', async () => {
    const { check } = setup(group())
    assert.strictEqual(await check(message({}, { protocolMessage: { type: Type.MESSAGE_EDIT, editedMessage: { conversation: 'new' } } })), true)
    assert.strictEqual(await check(message({}, { protocolMessage: { type: Type.EPHEMERAL_SETTING } })), true)
    assert.strictEqual(await check(message({}, { reactionMessage: { text: 'x' }, conversation: 'smuggled' })), true)
})

test('#3259 comments kept only in community announce groups', async () => {
    const content = { commentMessage: { message: { conversation: 'c' } } }
    assert.strictEqual(await setup(group({ isCommunityAnnounce: true })).check(message({}, content)), false)
    assert.strictEqual(await setup(group()).check(message({}, content)), true)
})

test('#3259 LID/PN mapping resolves admin when namespaces differ', async () => {
    const metadata = group({ participants: [{ id: ADMIN.phoneNumber, admin: 'admin' }, MEMBER] })
    const check = makeNonAdminMessageCheck(
        { dropNonAdminMessages: true, cachedGroupMetadata: async () => metadata },
        { getLIDForPN: async () => null, getPNForLID: async () => ADMIN.phoneNumber },
        { warn: () => {} }
    )
    assert.strictEqual(await check(message({ participant: ADMIN.id })), false)
    // incomparable sender (mapping unknown) is kept, never dropped on a guess
    const check2 = makeNonAdminMessageCheck(
        { dropNonAdminMessages: true, cachedGroupMetadata: async () => metadata },
        { getLIDForPN: async () => null, getPNForLID: async () => null },
        { warn: () => {} }
    )
    assert.strictEqual(await check2(message({ participant: ADMIN.id })), false)
})
