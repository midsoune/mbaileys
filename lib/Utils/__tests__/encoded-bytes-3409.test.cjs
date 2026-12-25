"use strict"
// Original #3409 (test only): the bytes given to encryption are the bytes
// of each copy encoded by itself. Guards a future encode-once change
// (#3408, not applied) against sharing/mutating one buffer per device.
// Adapted to the fork relay: own copy is deviceSentMessage, group copies
// go through encryptGroupMessage, sender-key distribution is separate.
// Run: node --test --test-force-exit lib/Utils/__tests__/encoded-bytes-3409.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }
const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'
const GROUP = '120363000000000000@g.us'

const state = { sent: [], pairwise: [], group: [], patch: null }
const usernamePath = path.join(__dirname, '../../Socket/username.js')
require.cache[usernamePath] = {
    id: usernamePath, filename: usernamePath, loaded: true,
    exports: {
        makeUsernameSocket: () => ({
            ev: { on() {}, emit() {} },
            authState: {
                creds: { me: { id: ME_PN, lid: ME_LID } },
                keys: {
                    get: async (type, ids) => {
                        const out = {}
                        if (type === 'session') for (const id of ids) out[id] = {}
                        if (type === 'sender-key-memory') for (const id of ids) out[id] = {}
                        return out
                    },
                    set: async () => {},
                    transaction: async (work) => work()
                }
            },
            processingMutex: { mutex: (fn) => fn() },
            signalRepository: {
                jidToSignalProtocolAddress: (jid) => jid,
                encryptMessage: async ({ jid, data }) => {
                    state.pairwise.push([jid, Buffer.from(data)])
                    return { type: 'msg', ciphertext: Buffer.from([1]) }
                },
                encryptGroupMessage: async ({ data }) => {
                    state.group.push(Buffer.from(data))
                    return { ciphertext: Buffer.from([1]), senderKeyDistributionMessage: Buffer.from([9]) }
                },
                migrateSession: async () => ({ migrated: 0 }),
                deleteSession: async () => {},
                lidMapping: {
                    getPNForLID: async () => null,
                    getLIDForPN: async () => null,
                    storeLIDPNMappings: async () => {}
                }
            },
            upsertMessage: async () => {},
            createCallLink: async () => {},
            query: async () => { throw new Error('query not mocked') },
            fetchPrivacySettings: async () => ({}),
            sendNode: async (node) => { state.sent.push(node) },
            groupQuery: async () => { throw new Error('groupQuery not mocked') },
            groupMetadata: async () => ({
                id: GROUP,
                participants: [{ id: '5511999999999@s.whatsapp.net' }, { id: PEER_PN }],
                addressingMode: 'pn'
            }),
            groupToggleEphemeral: async () => {},
            newsletterWMexQuery: async () => {},
            executeUSyncQuery: async (q) => ({
                list: q.users.map((u) => ({
                    id: u.id,
                    devices: { deviceList: [{ id: 0 }, { id: 7, keyIndex: 1 }] }
                }))
            }),
            resolveUsername: async () => null,
            resolveUsernames: async () => [],
            messageSecretStore: { remember() {}, forget: async () => {} },
            getCloseFriends: async () => [],
            serverProps: { usernameContactDisplay: true },
            getKnownUsername: () => undefined
        })
    }
}
delete require.cache[path.join(__dirname, '../../Socket/messages-send.js')]
const { makeMessagesSocket } = require('../../Socket/messages-send')
const { proto } = require('../../../WAProto')
const { unpadRandomMax16 } = require('../generics')

const sock = makeMessagesSocket({
    logger: silent,
    patchMessageBeforeSending: async (message, jids) => state.patch ? state.patch(message, jids) : message,
    messageSecurityStore: { recordSent: async () => {} }
})

const bytesOf = (message) => Buffer.from(proto.Message.encode(message).finish()).toString('hex')
const ownCopy = (message, destinationJid = PEER_PN) => ({
    deviceSentMessage: { destinationJid, message },
    messageContextInfo: message.messageContextInfo ?? {}
})
const sorted = (copies) => copies.map(([jid, hex]) => `${jid} ${hex}`).sort()

const relay = async (jid, message, options = {}) => {
    state.sent = []
    state.pairwise = []
    state.group = []
    await sock.relayMessage(jid, structuredClone(message), { messageId: 'MSG_1', ...options })
    return {
        pairwise: state.pairwise.map(([device, data]) => [device, Buffer.from(unpadRandomMax16(data)).toString('hex')]),
        group: state.group.map(data => Buffer.from(unpadRandomMax16(data)).toString('hex'))
    }
}

const contents = {
    text: { conversation: 'hello', messageContextInfo: { messageSecret: new Uint8Array(32).fill(7) } },
    image: { imageMessage: { mediaKey: new Uint8Array(32), jpegThumbnail: Buffer.alloc(3000, 5) } },
    edit: {
        protocolMessage: {
            type: proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            key: { remoteJid: PEER_PN, fromMe: true, id: 'A1' },
            editedMessage: { conversation: 'changed' }
        }
    }
}

for (const [name, message] of Object.entries(contents)) {
    test(`#3409 ${name}: direct copies are each encoded by itself`, async () => {
        state.patch = null
        const { pairwise } = await relay(PEER_PN, message)
        const expected = []
        for (const [jid, hex] of pairwise) {
            const isOwn = jid.startsWith('5511999999999')
            expected.push([jid, bytesOf(isOwn ? ownCopy(message) : message)])
        }
        assert.ok(pairwise.length >= 2, 'own and peer copies encrypted')
        assert.deepEqual(sorted(pairwise), sorted(expected))
    })

    test(`#3409 ${name}: group bytes are the message encoded by itself`, async () => {
        state.patch = null
        const { group } = await relay(GROUP, message)
        assert.deepEqual(group, [bytesOf(message)])
    })
}

test('#3409 patch hook: each device gets the bytes of its own picked copy', async () => {
    const message = { conversation: 'hello' }
    state.patch = (msg, jids) => jids
        ? jids.map(recipientJid => ({
            ...(msg.deviceSentMessage
                ? ownCopy({ conversation: `own ${recipientJid}` })
                : { conversation: `for ${recipientJid}` }),
            recipientJid
        }))
        : msg
    try {
        const { pairwise } = await relay(PEER_PN, message)
        const expected = pairwise.map(([jid]) => [jid, bytesOf(
            jid.startsWith('5511999999999')
                ? ownCopy({ conversation: `own ${jid}` })
                : { conversation: `for ${jid}` }
        )])
        assert.ok(pairwise.length >= 2)
        assert.deepEqual(sorted(pairwise), sorted(expected))
    } finally {
        state.patch = null
    }
})
