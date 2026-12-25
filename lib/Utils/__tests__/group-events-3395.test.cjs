"use strict"
// Original #3395 group notification events, adapted to the fork:
// groups.delete / groups.dirty / group.membership-request /
// group.invite-revoked / group.admin-report / community.groups.update /
// community-participants.update, plus requested_user join requests.
// Run: node --test --test-force-exit lib/Utils/__tests__/group-events-3395.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('path')

const ME = '15550000001@s.whatsapp.net'
const ADMIN = '15550000009@s.whatsapp.net'
const GROUP = '120363000000000001@g.us'
const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
require('../index')
const { makeEventBuffer } = require('../event-buffer')

const ws = new EventEmitter()
const ev = makeEventBuffer(silent)
const upserts = []
const sendPath = path.join(__dirname, '../../Socket/messages-send.js')
require.cache[sendPath] = {
    id: sendPath, filename: sendPath, loaded: true,
    exports: {
        makeMessagesSocket: () => ({
            ev,
            authState: {
                creds: { me: { id: ME } },
                keys: { get: async () => ({}), set: async () => {} }
            },
            ws,
            processingMutex: { mutex: fn => fn() },
            signalRepository: {
                lidMapping: {
                    getPNForLID: async () => undefined,
                    getLIDForPN: async () => undefined,
                    storeLIDPNMappings: async () => {}
                }
            },
            query: async () => { throw new Error('query not mocked') },
            upsertMessage: async () => {},
            upsertInboundMessage: async (msg) => { upserts.push(msg) },
            resyncAppState: async () => {},
            onUnexpectedError() {},
            assertSessions: async () => {},
            sendNode: async () => {},
            relayMessage: async () => {},
            sendReceipt: async () => {},
            uploadPreKeys: async () => {},
            groupMetadata: async () => ({}),
            messageRetryManager: {},
            sendPeerDataOperationMessage: async () => 'pdo',
            messageSecurityStore: {},
            scheduledMessageCache: new Map(),
            messageSecretStore: {},
            fetchAccountReachoutTimelock: async () => {}
        })
    }
}
delete require.cache[path.join(__dirname, '../../Socket/messages-recv.js')]
const { makeMessagesRecvSocket } = require('../../Socket/messages-recv')
makeMessagesRecvSocket({ logger: silent, shouldIgnoreJid: () => false })

const seen = []
for (const name of ['groups.delete', 'groups.dirty', 'group.membership-request', 'group.invite-revoked',
    'group.admin-report', 'community.groups.update', 'community-participants.update',
    'group.join-request', 'groups.update']) {
    ev.on(name, (data) => seen.push([name, data]))
}
let seq = 0
const notify = async (child, attrs = {}) => {
    seen.length = 0
    upserts.length = 0
    ws.emit('CB:notification', {
        tag: 'notification',
        attrs: { from: GROUP, id: 'n' + (++seq), type: 'w:gp2', t: '1700000200', participant: ADMIN, ...attrs },
        content: [child]
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    return seen
}
const find = (name) => seen.find(([n]) => n === name)?.[1]

test('delete/reports/revoke/groups_dirty/membership_approval_request events, no stub upsert', async () => {
    await notify({ tag: 'delete', attrs: { reason: 'spam' } })
    assert.equal(find('groups.delete').id, GROUP)
    assert.equal(find('groups.delete').reason, 'spam')
    assert.equal(find('groups.delete').timestamp, 1700000200)
    assert.equal(upserts.length, 1) // legacy stub kept

    await notify({ tag: 'reports', attrs: {} })
    assert.deepEqual(find('group.admin-report'), { id: GROUP, timestamp: 1700000200 })
    assert.equal(upserts.length, 0)

    await notify({ tag: 'revoke', attrs: {}, content: [
        { tag: 'participant', attrs: { jid: '15550000002@s.whatsapp.net', expiration: '1893456000' } }
    ] })
    assert.equal(find('group.invite-revoked').participant, '15550000002@s.whatsapp.net')
    assert.equal(find('group.invite-revoked').expiration, 1893456000)
    assert.equal(upserts.length, 0)

    await notify({ tag: 'groups_dirty', attrs: {}, content: [
        { tag: 'group', attrs: { jid: GROUP } },
        { tag: 'group', attrs: { jid: GROUP } },
        { tag: 'group', attrs: { jid: '120363000000000002@g.us' } }
    ] })
    assert.deepEqual(find('groups.dirty'), [GROUP, '120363000000000002@g.us'])
    assert.equal(upserts.length, 0)

    await notify({ tag: 'membership_approval_request', attrs: { request_method: 'invite_link' } })
    assert.equal(find('group.membership-request').method, 'invite_link')
    assert.equal(upserts.length, 0)

    await notify({ tag: 'no_frequently_forwarded', attrs: {} })
    assert.equal(find('groups.update')[0].noFrequentlyForwarded, true)
    assert.equal(upserts.length, 0)
})

test('link/unlink and linked_group_promote structured events, stub kept', async () => {
    await notify({ tag: 'link', attrs: { link_type: 'parent_group' }, content: [
        { tag: 'group', attrs: { jid: '120363000000000099@g.us', subject: 'Parent', s_t: '1700000000' } }
    ] })
    const linked = find('community.groups.update')
    assert.equal(linked.action, 'link')
    assert.equal(linked.direction, 'parent_group')
    assert.deepEqual(linked.groups, [{ id: '120363000000000099@g.us', subject: 'Parent', subjectTime: 1700000000, hiddenGroup: undefined }])
    assert.equal(find('groups.update')[0].linkedParent, '120363000000000099@g.us')
    assert.equal(upserts.length, 1)

    await notify({ tag: 'linked_group_promote', attrs: { jid: '120363000000000050@g.us' }, content: [
        { tag: 'participant', attrs: { jid: '15550000002@s.whatsapp.net', type: 'admin' } }
    ] })
    const promoted = find('community-participants.update')
    assert.equal(promoted.action, 'promote')
    assert.equal(promoted.linkedGroupJid, '120363000000000050@g.us')
    assert.equal(promoted.participants[0].id, '15550000002@s.whatsapp.net')
    assert.equal(upserts.length, 1)
})

test('created_membership_requests with several requested_user: stub + extra join-request', async () => {
    await notify({ tag: 'created_membership_requests', attrs: { request_method: 'non_admin_add', suppress_sys_msg: 'true' }, content: [
        { tag: 'requested_user', attrs: { jid: '100000000000002@lid', phone_number: '15550000002@s.whatsapp.net', username: 'first' } },
        { tag: 'requested_user', attrs: { jid: '100000000000003@lid', phone_number: '15550000003@s.whatsapp.net', username: 'second' } }
    ] })
    assert.equal(upserts.length, 1)
    const stubApplicant = JSON.parse(upserts[0].messageStubParameters[0])
    assert.equal(stubApplicant.username, 'first')
    assert.equal(stubApplicant.suppressSystemMessage, true)
    const extra = find('group.join-request')
    assert.equal(extra.participantUsername, 'second')
    assert.equal(extra.action, 'created')
    assert.equal(extra.method, 'non_admin_add')
})
