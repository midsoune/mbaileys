"use strict"
// Original #3395 (group membership parity) + status part of #3394
// (history statuses, resolveStatusAudience, status mute name),
// adapted to the fork. Communities part of #3394 skipped on purpose.
// Run: node --test --test-force-exit lib/Utils/__tests__/group-status-3395-3394.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { Boom } = require('@hapi/boom')

const ME = '15550000001@s.whatsapp.net'
const PEER = '15550000002@s.whatsapp.net'
const PEER_LID = '100000000000002@lid'
const GROUP = '120363000000000001@g.us'
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// Stub the chats socket, then load through lib/index (circular require
// in the fork only resolves in entry-point order, see batch-3309 test).
const chatsPath = require.resolve('../../Socket/chats')
let queryImpl = async () => { throw new Error('query not stubbed') }
let upserts = []
const ev = new EventEmitter()
ev.createBufferedFunction = fn => fn
require.cache[chatsPath] = {
    id: chatsPath, filename: chatsPath, loaded: true,
    exports: {
        makeChatsSocket: () => ({
            authState: { creds: { me: { id: ME } } },
            ev, ws: new EventEmitter(),
            query: node => queryImpl(node),
            generateMessageTag: () => 'tag1',
            upsertMessage: async (msg) => { upserts.push(msg) },
            cleanDirtyBits: async () => {}
        })
    }
}
require('../../../lib')
const { makeGroupsSocket, extractGroupMetadata } = require('../../Socket/groups')
const { processHistoryMessage } = require('../history')
const { makeEventBuffer } = require('../event-buffer')
const { resolveStatusAudience } = require('../status-audience')
const { proto } = require('../../../WAProto')

const sock = makeGroupsSocket({ logger: silent })
const iq = (content, attrs = {}) => ({ tag: 'iq', attrs: { type: 'result', ...attrs }, content })
const groupNode = (id, extra = [], attrs = {}) => ({
    tag: 'group',
    attrs: { id, subject: 'G' + id, creation: '1700000000', s_t: '1700000000', ...attrs },
    content: [{ tag: 'participant', attrs: { jid: PEER } }, ...extra]
})

// ---- #3395 groupMetadataBatch ----

test('groupMetadataBatch separates groups/errors/truncated/missing, dedupes, ignores unrequested', async () => {
    const calls = []
    queryImpl = async (node) => {
        calls.push(node)
        return iq([{ tag: 'groups', attrs: {}, content: [
            groupNode('120363000000000001'),
            { tag: 'group', attrs: { id: '120363000000000002@g.us', error: '403' } },
            { tag: 'group', attrs: { id: '120363000000000003@g.us', truncated: 'true', size: '80' } },
            groupNode('120363000000000009')
        ] }])
    }
    const jids = [GROUP, '120363000000000002@g.us', '120363000000000003@g.us', '120363000000000004@g.us']
    const result = await sock.groupMetadataBatch([...jids, GROUP])
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].content[0].content.map(c => c.attrs.jid), jids)
    assert.equal(result.groups[GROUP].subject, 'G120363000000000001')
    assert.deepEqual(result.errors, [{ jid: '120363000000000002@g.us', status: '403' }])
    assert.deepEqual(result.truncated, [{ jid: '120363000000000003@g.us', size: 80 }])
    assert.deepEqual(result.missing, ['120363000000000004@g.us'])
    assert.deepEqual(await sock.groupMetadataBatch([]), { groups: {}, errors: [], truncated: [], missing: [] })
    assert.equal(calls.length, 1)
    await assert.rejects(sock.groupMetadataBatch(['not-a-group@s.whatsapp.net']), err => err.output.statusCode === 400)
    await assert.rejects(
        sock.groupMetadataBatch(Array.from({ length: 10001 }, (_, i) => `120363${String(i).padStart(12, '0')}@g.us`)),
        err => err.output.statusCode === 400)
})

// ---- #3395 membership requests ----

test('groupMembershipRequests maps applicant/requestor; bad request_time is 502', async () => {
    const attrs = {
        jid: PEER_LID, phone_number: PEER, username: 'applicant',
        requestor: '15550000003@s.whatsapp.net', requestor_pn: '15550000003@s.whatsapp.net',
        requestor_username: 'suggester', parent_group_jid: '120363000000000099@g.us',
        request_time: '1700000100', request_method: 'non_admin_add'
    }
    queryImpl = async () => iq([{ tag: 'membership_approval_requests', attrs: {}, content: [
        { tag: 'membership_approval_request', attrs }
    ] }])
    const [req] = await sock.groupMembershipRequests(GROUP)
    assert.equal(req.jid, PEER_LID)
    assert.equal(req.phoneNumber, PEER)
    assert.equal(req.username, 'applicant')
    assert.equal(req.addedBy, '15550000003@s.whatsapp.net')
    assert.equal(req.addedByUsername, 'suggester')
    assert.equal(req.parentGroupJid, '120363000000000099@g.us')
    assert.equal(req.requestTime, 1700000100)
    assert.equal(req.method, 'non_admin_add')
    queryImpl = async () => iq([{ tag: 'membership_approval_requests', attrs: {}, content: [
        { tag: 'membership_approval_request', attrs: { ...attrs, request_time: 'invalid' } }
    ] }])
    await assert.rejects(sock.groupMembershipRequests(GROUP), err => err.output.statusCode === 502)
})

test('groupCancelMembershipRequests withdraws with per-person status', async () => {
    await assert.rejects(sock.groupCancelMembershipRequests(GROUP, []), err => err.output.statusCode === 400)
    const calls = []
    queryImpl = async (node) => {
        calls.push(node)
        return iq([{ tag: 'cancel_membership_requests', attrs: {}, content: [
            { tag: 'participant', attrs: { jid: PEER_LID, phone_number: PEER, username: 'applicant' } },
            { tag: 'participant', attrs: { jid: '100000000000003@lid', error: '404' } }
        ] }])
    }
    const results = await sock.groupCancelMembershipRequests(GROUP, [PEER_LID, '100000000000003@lid'])
    assert.equal(calls[0].content[0].tag, 'cancel_membership_requests')
    assert.deepEqual(results.map(r => [r.jid, r.status]), [[PEER_LID, '200'], ['100000000000003@lid', '404']])
    assert.equal(results[0].phoneNumber, PEER)
    queryImpl = async () => iq([])
    await assert.rejects(sock.groupCancelMembershipRequests(GROUP, [PEER]), err => err.output.statusCode === 502)
})

// ---- #3395 add outcomes ----

test('groupParticipantsUpdate add reports invite_required / pending / requestError', async () => {
    queryImpl = async () => iq([{ tag: 'add', attrs: {}, content: [
        { tag: 'participant', attrs: { jid: '1@lid', error: '403' }, content: [{ tag: 'add_request', attrs: { code: 'x' } }] },
        { tag: 'participant', attrs: { jid: '2@lid', error: '421' }, content: [{ tag: 'membership_approval_request', attrs: {} }] },
        { tag: 'participant', attrs: { jid: '3@lid', error: '421' }, content: [{ tag: 'membership_approval_request', attrs: { error: '419' } }] },
        { tag: 'participant', attrs: { jid: '4@lid' } }
    ] }])
    const results = await sock.groupParticipantsUpdate(GROUP, ['1@lid', '2@lid', '3@lid', '4@lid'], 'add')
    assert.equal(results[0].addOutcome, 'invite_required')
    assert.equal(results[1].addOutcome, 'pending')
    assert.equal(results[2].requestError, '419')
    assert.equal(results[2].addOutcome, undefined)
    assert.equal(results[3].addOutcome, undefined)
})

// ---- #3395 join outcomes + invite preview ----

test('groupJoinByCode distinguishes joined/pending; groupAcceptInvite still returns the jid', async () => {
    queryImpl = async () => iq([{ tag: 'group', attrs: { jid: GROUP } }])
    assert.deepEqual(await sock.groupJoinByCode('code'), { jid: GROUP, outcome: 'joined' })
    queryImpl = async () => iq([{ tag: 'membership_approval_request', attrs: { jid: GROUP } }])
    assert.deepEqual(await sock.groupJoinByCode('code'), { jid: GROUP, outcome: 'pending' })
    assert.equal(await sock.groupAcceptInvite('code'), GROUP)
    queryImpl = async () => iq([])
    await assert.rejects(sock.groupJoinByCode('code'), err => err.output.statusCode === 502)
})

const invite = { groupJid: GROUP, inviteCode: 'invcode', inviteExpiration: 1893456000 }
const admin = '15550000009@s.whatsapp.net'

test('groupJoinByInvite: pending emits no add stub, joined does; legacy V4 always does', async () => {
    upserts = []
    queryImpl = async () => iq([{ tag: 'membership_approval_request', attrs: {} }], { from: GROUP })
    assert.deepEqual(await sock.groupJoinByInvite(invite, { remoteJid: admin, id: 'i1' }), { jid: GROUP, outcome: 'pending' })
    assert.equal(upserts.length, 0)
    queryImpl = async () => iq([], { from: GROUP })
    assert.deepEqual(await sock.groupJoinByInvite(invite, admin), { jid: GROUP, outcome: 'joined' })
    assert.equal(upserts.length, 1)
    upserts = []
    queryImpl = async () => iq([{ tag: 'membership_approval_request', attrs: {} }], { from: GROUP })
    assert.equal(await sock.groupAcceptInviteV4(admin, invite), GROUP)
    assert.equal(upserts.length, 1)
    assert.equal(JSON.parse(upserts[0].messageStubParameters[0]).joinRequestPending, true)
    // unexpected answering group is refused, no stub
    upserts = []
    queryImpl = async () => iq([], { from: '120363000000000077@g.us' })
    await assert.rejects(sock.groupJoinByInvite(invite, admin), err => err.output.statusCode === 502)
    assert.equal(upserts.length, 0)
    // expired invite: Boom.data code becomes statusCode
    queryImpl = async () => { throw new Boom('gone', { data: 410 }) }
    await assert.rejects(sock.groupJoinByInvite(invite, admin), err => err.output.statusCode === 410)
    await assert.rejects(sock.groupGetInviteInfoV4(invite, admin), err => err.output.statusCode === 410)
    await assert.rejects(sock.groupJoinByInvite({ groupJid: GROUP, inviteCode: 'x' }, admin),
        err => err.output.statusCode === 400)
})

test('groupGetInviteInfoV4 previews metadata; groupInvitePicture covers link and private invite', async () => {
    const calls = []
    queryImpl = async (node) => {
        calls.push(node)
        return iq([groupNode('120363000000000001', [
            { tag: 'linked_parent', attrs: { jid: '120363000000000099@g.us', subject: 'Parent' } },
            { tag: 'membership_approval_request', attrs: {} }
        ])])
    }
    const info = await sock.groupGetInviteInfoV4(invite, admin)
    assert.equal(info.linkedParentSubject, 'Parent')
    assert.equal(info.joinRequestPending, true)
    assert.equal(calls[0].content[0].content[0].tag, 'add_request')
    assert.deepEqual(calls[0].content[0].content[0].attrs,
        { code: 'invcode', expiration: '1893456000', admin })

    const url = 'https://example.invalid/pic'
    queryImpl = async (node) => { calls.push(node); return iq([{ tag: 'picture', attrs: { url } }]) }
    assert.equal(await sock.groupInvitePicture({ invite, inviter: admin }), url)
    let last = calls[calls.length - 1]
    assert.equal(last.attrs.xmlns, 'w:profile:picture')
    assert.equal(last.attrs.target, GROUP)
    assert.equal(last.content[0].content[0].tag, 'add_request')
    assert.equal(await sock.groupInvitePicture({ jid: GROUP, code: 'code' }, 'image'), url)
    last = calls[calls.length - 1]
    assert.equal(last.attrs.xmlns, 'w:g2')
    assert.deepEqual(last.content[0].attrs, { type: 'image', query: 'url', invite: 'code' })
    await assert.rejects(sock.groupInvitePicture({ jid: GROUP, code: 'c' }, 'huge'),
        err => err.output.statusCode === 400)
})

// ---- #3395 member link mode / restrict forwarded / create options ----

test('groupMemberLinkMode sends the MEX group-property mutation; non-ACTIVE fails', async () => {
    const calls = []
    const mexReply = (state) => iq([{
        tag: 'result', attrs: {},
        content: Buffer.from(JSON.stringify({ data: { xwa2_group_update_property: { state } } }))
    }])
    queryImpl = async (node) => { calls.push(node); return mexReply('ACTIVE') }
    await sock.groupMemberLinkMode(GROUP, 'admin_link')
    assert.equal(calls[0].attrs.xmlns, 'w:mex')
    assert.equal(calls[0].content[0].attrs.query_id, '9418211574894172')
    assert.deepEqual(JSON.parse(calls[0].content[0].content.toString()).variables,
        { group_id: GROUP, update: { member_link_mode: 'ADMIN_LINK' } })
    queryImpl = async () => mexReply('SUSPENDED')
    await assert.rejects(sock.groupMemberLinkMode(GROUP, 'all_member_link'), err => err.output.statusCode === 405)
    await assert.rejects(sock.groupMemberLinkMode(GROUP, 'nobody'), err => err.output.statusCode === 400)
})

test('groupRestrictForwarded toggles the w:g2 tag', async () => {
    const calls = []
    queryImpl = async (node) => { calls.push(node); return iq([]) }
    await sock.groupRestrictForwarded(GROUP, true)
    await sock.groupRestrictForwarded(GROUP, false)
    assert.deepEqual(calls.map(c => c.content[0].tag), ['no_frequently_forwarded', 'frequently_forwarded_ok'])
    await assert.rejects(sock.groupRestrictForwarded(GROUP, 'yes'), err => err.output.statusCode === 400)
})

test('groupCreate sends initial settings in the create stanza; participant error surfaces', async () => {
    const calls = []
    queryImpl = async (node) => {
        calls.push(node)
        return iq([{ tag: 'group', attrs: { id: '120363000000000001', subject: 'New' }, content: [
            { tag: 'participant', attrs: { jid: PEER, error: '403' } },
            { tag: 'member_link_mode', attrs: {}, content: Buffer.from('admin_link') },
            { tag: 'no_frequently_forwarded', attrs: {} }
        ] }])
    }
    const metadata = await sock.groupCreate('New', [PEER], {
        restrict: true, announce: true, joinApprovalMode: true,
        memberAddMode: 'admin_add', memberLinkMode: 'admin_link'
    })
    const tags = calls[0].content[0].content.map(c => c.tag)
    assert.deepEqual(tags, ['participant', 'locked', 'announcement', 'membership_approval_mode', 'member_add_mode', 'member_link_mode'])
    assert.equal(metadata.participants[0].error, '403')
    assert.equal(metadata.memberLinkMode, 'admin_link')
    assert.equal(metadata.noFrequentlyForwarded, true)
    await assert.rejects(sock.groupCreate('New', [], { memberLinkMode: 'x' }), err => err.output.statusCode === 400)
})

test('extractGroupMetadata carries the #3395 fields', () => {
    const metadata = extractGroupMetadata(iq([groupNode('120363000000000001', [
        { tag: 'member_link_mode', attrs: {}, content: Buffer.from('all_member_link') },
        { tag: 'allow_non_admin_sub_group_creation', attrs: {} },
        { tag: 'hidden_group', attrs: {} },
        { tag: 'general_chat', attrs: {} },
        { tag: 'auto_add_disabled', attrs: {} },
        { tag: 'group_safety_check', attrs: {} },
        { tag: 'growth_locked', attrs: { type: 'invite', expiration: '1893456000' } },
        { tag: 'parent', attrs: { num_sub_groups: '3', default_membership_approval_mode: 'request_required' } }
    ])]))
    assert.equal(metadata.memberLinkMode, 'all_member_link')
    assert.equal(metadata.allowNonAdminSubGroupCreation, true)
    assert.equal(metadata.hiddenGroup, true)
    assert.equal(metadata.isGeneralChat, true)
    assert.equal(metadata.autoAddDisabled, true)
    assert.equal(metadata.groupSafetyCheck, true)
    assert.deepEqual(metadata.growthLock, { type: 'invite', expiration: 1893456000 })
    assert.equal(metadata.subgroupCount, 3)
    assert.equal(metadata.defaultJoinApproval, true)
})

// ---- #3394 history statuses ----

const now = Math.floor(Date.now() / 1000)
const statusPost = (id, participant, ts, extra = {}) => ({
    key: { id, fromMe: false, remoteJid: 'status@broadcast', participant },
    participant,
    messageTimestamp: ts,
    message: { conversation: 'hi ' + id },
    ...extra
})

test('INITIAL_STATUS_V3 statuses survive history processing, filtered and sorted', () => {
    const data = processHistoryMessage({
        syncType: proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
        statusV3Messages: [
            statusPost('B', PEER, now - 60),
            statusPost('A', PEER, now - 120),
            statusPost('A', PEER, now - 120),
            statusPost('OLD', PEER, now - 25 * 3600),
            statusPost('IGN', PEER, now - 30, { ignore: true }),
            { ...statusPost('GRP', PEER, now - 30), message: { groupStatusMessageV2: { message: { conversation: 'g' } } } },
            { ...statusPost('ADDON', PEER, now - 30), message: { reactionMessage: { text: 'x' } } },
            { key: { id: 'MINE', fromMe: true }, messageTimestamp: now - 10,
              message: { conversation: 'mine' },
              userReceipt: [{ userJid: PEER, readTimestamp: now - 5 }, { userJid: PEER, readTimestamp: 0 }] }
        ]
    }, silent)
    assert.deepEqual(data.statuses.map(s => s.key.id), ['A', 'B', 'IGN', 'MINE'])
    assert.equal(data.statuses[0].key.remoteJid, 'status@broadcast')
    assert.equal(data.statuses[0].key.participant, PEER)
    assert.equal(data.statuses[0].statusKind, 'personal')
    assert.equal(data.statuses[2].status, proto.WebMessageInfo.Status.READ)
    assert.equal(data.statuses[3].userReceipt.length, 1)
})

test('buffered messaging-history.set keeps statuses once and drops expired on flush', async () => {
    const buffer = makeEventBuffer(silent)
    const seen = []
    buffer.on('messaging-history.set', (data) => seen.push(data))
    buffer.buffer()
    const chunk = {
        chats: [], contacts: [], messages: [],
        statuses: [statusPost('S1', PEER, now - 60), statusPost('SOLD', PEER, now - 25 * 3600)]
    }
    buffer.emit('messaging-history.set', chunk)
    buffer.emit('messaging-history.set', chunk)
    buffer.flush()
    assert.equal(seen.length, 1)
    assert.deepEqual(seen[0].statuses.map(s => s.key.id), ['S1'])
})

// ---- #3394 resolveStatusAudience ----

const P2 = '15550000004@s.whatsapp.net'
const P2_LID = '100000000000004@lid'
const mappings = [{ pn: PEER, lid: PEER_LID }, { pn: P2, lid: P2_LID }]
const base = { isCurrent: true, contacts: [PEER, P2], contactsComplete: true, mappings }

test('resolveStatusAudience covers contacts/deny/allow/custom/close-friends', () => {
    assert.deepEqual(
        resolveStatusAudience({ mode: 'CONTACTS', userJid: [], customLists: [] }, base).sort(),
        [PEER_LID, P2_LID].sort())
    assert.deepEqual(
        resolveStatusAudience({ mode: 'DENY_LIST', userJid: [PEER], customLists: [] }, base),
        [P2_LID])
    assert.deepEqual(
        resolveStatusAudience({ mode: 'ALLOW_LIST', userJid: [P2], customLists: [] }, { isCurrent: true, mappings }),
        [P2_LID])
    assert.deepEqual(
        resolveStatusAudience({ mode: 4, userJid: [], customLists: [
            { listId: 'close_friends', isSelected: true, userJid: [PEER, '15550000099@s.whatsapp.net'] }
        ] }, { ...base, mappings: [...mappings, { pn: '15550000099@s.whatsapp.net', lid: '100000000000099@lid' }] }),
        [PEER_LID])
    assert.deepEqual(
        resolveStatusAudience({ mode: 'CONTACTS', userJid: [], customLists: [] },
            { ...base, recipients: [P2] }),
        [P2_LID])
})

test('resolveStatusAudience refuses stale/incomplete/ambiguous snapshots', () => {
    const setting = { mode: 'CONTACTS', userJid: [], customLists: [] }
    assert.throws(() => resolveStatusAudience(setting, { ...base, isCurrent: false }),
        err => err.output.statusCode === 409)
    assert.throws(() => resolveStatusAudience(setting, { ...base, contactsComplete: false }),
        err => err.output.statusCode === 400)
    assert.throws(() => resolveStatusAudience(setting, { ...base, mappings: [] }),
        err => err.output.statusCode === 400)
    assert.throws(() => resolveStatusAudience({ mode: 'CUSTOM_LIST', customLists: [] }, base),
        err => err.output.statusCode === 400)
    assert.throws(() => resolveStatusAudience(setting, {
        ...base, mappings: [...mappings, { pn: PEER, lid: '100000000000777@lid' }]
    }), err => err.output.statusCode === 400)
})

// ---- #3394 status mute event name ----

test('userStatusMuteAction emits status.mute and status-mute.update', () => {
    const { processSyncAction } = require('../chat-utils')
    const localEv = new EventEmitter()
    const seen = []
    localEv.on('status.mute', (u) => seen.push(['status.mute', u]))
    localEv.on('status-mute.update', (u) => seen.push(['status-mute.update', u]))
    processSyncAction({
        index: ['userStatusMute', PEER],
        operation: 0,
        syncAction: { version: 7, value: { userStatusMuteAction: { muted: true } } }
    }, localEv, { id: ME }, undefined, silent)
    assert.deepEqual(seen, [
        ['status.mute', { id: PEER, muted: true }],
        ['status-mute.update', { id: PEER, muted: true }]
    ])
})
