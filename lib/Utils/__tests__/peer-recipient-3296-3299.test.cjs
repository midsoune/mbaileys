"use strict"
// Upstream #3296 (peer_recipient_* 1:1 attrs) + #3299 (reject nested JID tags).
// Run: node --test --test-force-exit lib/Utils/__tests__/peer-recipient-3296-3299.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// ---------- #3299: WABinary decode ----------
const constants = require('../../WABinary/constants')
const { decodeDecompressedBinaryNode } = require('../../WABinary/decode')
const { TAGS } = constants
const binary8 = (s) => [TAGS.BINARY_8, s.length, ...Buffer.from(s)]
const decode = (bytes) => decodeDecompressedBinaryNode(Buffer.from(bytes), constants)
const attrNode = (value) => [TAGS.LIST_8, 3, ...binary8('a'), ...binary8('from'), ...value]

test('#3299 valid JID_PAIR and AD_JID attributes still decode', () => {
    const pair = decode(attrNode([TAGS.JID_PAIR, ...binary8('12345'), ...binary8('s.whatsapp.net')]))
    assert.equal(pair.attrs.from, '12345@s.whatsapp.net')
    const serverOnly = decode(attrNode([TAGS.JID_PAIR, TAGS.LIST_EMPTY, ...binary8('s.whatsapp.net')]))
    assert.equal(serverOnly.attrs.from, '@s.whatsapp.net')
    const ad = decode(attrNode([TAGS.AD_JID, 0, 2, ...binary8('12345')]))
    assert.equal(ad.attrs.from, '12345:2@s.whatsapp.net')
})

test('#3299 nested JID tags are rejected', () => {
    const cases = [
        [TAGS.JID_PAIR, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s1'), ...binary8('s2')],
        [TAGS.JID_PAIR, ...binary8('u'), TAGS.JID_PAIR, ...binary8('u2'), ...binary8('s2')],
        [TAGS.AD_JID, 0, 0, TAGS.AD_JID, 0, 0, ...binary8('u')],
        [TAGS.AD_JID, 0, 0, TAGS.JID_PAIR, ...binary8('u'), ...binary8('s')],
        [TAGS.JID_PAIR, TAGS.FB_JID, ...binary8('u'), ...binary8('s')],
        [TAGS.JID_PAIR, TAGS.INTEROP_JID, ...binary8('u'), ...binary8('s')]
    ]
    for (const value of cases) {
        assert.throws(() => decode(attrNode(value)), /unexpected nested jid tag/)
    }
    const deep = attrNode(Array(20000).fill(TAGS.JID_PAIR))
    assert.throws(() => decode(deep), /unexpected nested jid tag/)
})

// ---------- #3296: isRegularUser ----------
const { isRegularUser } = require('../tc-token-utils')

test('#3296 isRegularUser mirrors Wid.isRegularUser', () => {
    assert.equal(isRegularUser('5511888888888@s.whatsapp.net'), true)
    assert.equal(isRegularUser('5511888888888@c.us'), true)
    assert.equal(isRegularUser('222222222222222@lid'), true)
    assert.equal(isRegularUser('0@s.whatsapp.net'), false) // PSA
    assert.equal(isRegularUser('13135550002@s.whatsapp.net'), false) // bot
    assert.equal(isRegularUser('165332417282214@lid'), false) // AiHub
    assert.equal(isRegularUser('123@bot'), false) // MetaAI
    assert.equal(isRegularUser('120363000000000001@g.us'), false)
    assert.equal(isRegularUser(undefined), false)
})

// ---------- #3296: relayMessage peer_recipient_* ----------
const ME_PN = '5511999999999:4@s.whatsapp.net'
const ME_LID = '123456789012345:4@lid'
const PEER_LID = '222222222222222@lid'
const PEER_PN = '5511888888888@s.whatsapp.net'

const state = {
    sent: [],
    lidToPn: new Map(),
    pnToLid: new Map(),
    usernames: new Map(),
    getLIDCalls: [],
    serverProps: { usernameContactDisplay: true }
}
const resetState = () => {
    state.sent = []
    state.lidToPn.clear()
    state.pnToLid.clear()
    state.usernames.clear()
    state.getLIDCalls = []
    state.serverProps.usernameContactDisplay = true
}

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
                        return out
                    },
                    set: async () => {},
                    transaction: async (work) => work()
                }
            },
            processingMutex: { mutex: (fn) => fn() },
            signalRepository: {
                jidToSignalProtocolAddress: (jid) => jid,
                encryptMessage: async () => ({ type: 'msg', ciphertext: Buffer.from([1, 2, 3]) }),
                migrateSession: async () => ({ migrated: false }),
                deleteSession: async () => {},
                lidMapping: {
                    getPNForLID: async (lid) => state.lidToPn.get(lid) ?? null,
                    getLIDForPN: async (pn, opts) => {
                        state.getLIDCalls.push([pn, opts])
                        return state.pnToLid.get(pn) ?? null
                    },
                    storeLIDPNMappings: async () => {}
                }
            },
            upsertMessage: async () => {},
            createCallLink: async () => {},
            query: async () => { throw new Error('query not mocked') },
            fetchPrivacySettings: async () => ({}),
            sendNode: async (node) => { state.sent.push(node) },
            groupQuery: async () => { throw new Error('groupQuery not mocked') },
            groupMetadata: async () => { throw new Error('groupMetadata not mocked') },
            groupToggleEphemeral: async () => {},
            newsletterWMexQuery: async () => {},
            executeUSyncQuery: async (q) => ({
                list: q.users.map((u) => ({
                    id: u.id,
                    devices: { deviceList: [{ id: 0 }, { id: 7 }] }
                }))
            }),
            resolveUsername: async () => null,
            resolveUsernames: async () => [],
            messageSecretStore: { remember() {}, forget: async () => {} },
            getCloseFriends: async () => [],
            serverProps: state.serverProps,
            getKnownUsername: (jid) => state.usernames.get(jid)
        })
    }
}
delete require.cache[path.join(__dirname, '../../Socket/messages-send.js')]
const { makeMessagesSocket } = require('../../Socket/messages-send')
const sock = makeMessagesSocket({
    logger: silent,
    patchMessageBeforeSending: async (m) => m,
    messageSecurityStore: { recordSent: async () => {} }
})

const relay = async (jid, opts = {}) => {
    const before = state.sent.length
    await sock.relayMessage(jid, { conversation: 'hello' }, opts)
    const stanza = state.sent.slice(before).find((n) => n.tag === 'message')
    assert.ok(stanza, 'message stanza sent')
    return stanza
}

test('#3296 @lid fanout sets peer_recipient_pn + username from stored data', async () => {
    resetState()
    state.lidToPn.set(PEER_LID, '5511888888888:3@s.whatsapp.net')
    state.usernames.set(PEER_LID, 'peeruser')
    const stanza = await relay(PEER_LID)
    assert.equal(stanza.attrs.peer_recipient_pn, PEER_PN)
    assert.equal(stanza.attrs.peer_recipient_username, 'peeruser')
    assert.equal(stanza.attrs.peer_recipient_lid, undefined)
})

test('#3296 @lid fanout omits attrs when nothing stored; AB 4746 off hides username', async () => {
    resetState()
    state.usernames.set(PEER_LID, 'peeruser')
    state.serverProps.usernameContactDisplay = false
    const stanza = await relay(PEER_LID)
    assert.equal(stanza.attrs.peer_recipient_pn, undefined)
    assert.equal(stanza.attrs.peer_recipient_username, undefined)
})

test('#3296 PN fanout sets peer_recipient_lid via stored mapping, useUSync false', async () => {
    resetState()
    state.pnToLid.set(PEER_PN, '222222222222222:3@lid')
    const stanza = await relay(PEER_PN)
    assert.equal(stanza.attrs.peer_recipient_lid, PEER_LID)
    assert.ok(state.getLIDCalls.some(([pn, opts]) => pn === PEER_PN && opts?.useUSync === false))
})

test('#3296 @c.us PN form also sets peer_recipient_lid', async () => {
    resetState()
    state.pnToLid.set(PEER_PN, PEER_LID)
    const stanza = await relay('5511888888888@c.us')
    assert.equal(stanza.attrs.peer_recipient_lid, PEER_LID)
})

test('#3296 self-chat resolves own PN/LID without stored mapping', async () => {
    resetState()
    const toOwnLid = await relay('123456789012345@lid')
    assert.equal(toOwnLid.attrs.peer_recipient_pn, '5511999999999@s.whatsapp.net')
    const toOwnPn = await relay('5511999999999@s.whatsapp.net')
    assert.equal(toOwnPn.attrs.peer_recipient_lid, '123456789012345@lid')
})

test('#3296 retry resend: own device gets attrs, remote device does not', async () => {
    resetState()
    state.pnToLid.set(PEER_PN, PEER_LID)
    const own = await relay(PEER_PN, { participant: { jid: '5511999999999:7@s.whatsapp.net' } })
    assert.equal(own.attrs.peer_recipient_lid, PEER_LID)
    const remote = await relay(PEER_PN, { participant: { jid: '5511888888888:3@s.whatsapp.net' } })
    assert.equal(remote.attrs.peer_recipient_lid, undefined)
    assert.equal(remote.attrs.peer_recipient_pn, undefined)
})

test('#3296 excluded: peer category, bot, AiHub, PSA, explicit recipient_pn', async () => {
    resetState()
    state.lidToPn.set(PEER_LID, PEER_PN)
    const peer = await relay(PEER_LID, { additionalAttributes: { category: 'peer' } })
    assert.equal(peer.attrs.peer_recipient_pn, undefined)
    const explicit = await relay(PEER_LID, { additionalAttributes: { recipient_pn: PEER_PN } })
    assert.equal(explicit.attrs.peer_recipient_pn, undefined)
    for (const jid of ['13135550002@s.whatsapp.net', '165332417282214@lid', '0@s.whatsapp.net']) {
        const stanza = await relay(jid)
        assert.equal(stanza.attrs.peer_recipient_pn, undefined, jid)
        assert.equal(stanza.attrs.peer_recipient_lid, undefined, jid)
        assert.equal(stanza.attrs.peer_recipient_username, undefined, jid)
    }
})

// ---------- #3296: real getKnownUsername + AB prop 4746 ----------
test('#3296 getKnownUsername: learned, cleared, own current username wins', () => {
    const newsletterPath = path.join(__dirname, '../../Socket/newsletter.js')
    const creds = { me: { id: ME_PN, lid: ME_LID, username: 'myname' } }
    require.cache[newsletterPath] = {
        id: newsletterPath, filename: newsletterPath, loaded: true,
        exports: {
            makeNewsletterSocket: () => ({
                query: async () => {}, generateMessageTag: () => 't',
                executeUSyncQuery: async () => ({ list: [] }),
                signalRepository: { lidMapping: {} },
                logger: silent, ev: { on() {}, emit() {} },
                authState: { creds }
            })
        }
    }
    delete require.cache[usernamePath]
    const { makeUsernameSocket } = require(usernamePath)
    const usock = makeUsernameSocket({})
    usock.learnUsernames([{ id: PEER_LID, username: '@PeerUser' }, { id: '123456789012345@lid', username: 'stale' }])
    assert.equal(usock.getKnownUsername(PEER_LID), 'peeruser')
    assert.equal(usock.getKnownUsername('123456789012345@lid'), 'myname') // creds win over learned
    creds.me.username = undefined // removeUsername only changes creds
    assert.equal(usock.getKnownUsername('123456789012345@lid'), undefined)
    usock.learnUsernames([{ id: PEER_LID, username: null }])
    assert.equal(usock.getKnownUsername(PEER_LID), undefined)
    assert.equal(usock.getKnownUsername('999@lid'), undefined)
})

test('#3296 fetchProps parses AB prop 4746 into serverProps', async () => {
    const socketPath = path.join(__dirname, '../../Socket/socket.js')
    const mexPath = path.join(__dirname, '../../Socket/mex.js')
    let propsNode = { tag: 'props', attrs: {}, content: [{ tag: 'prop', attrs: { name: '4746', value: 'false' } }] }
    require.cache[socketPath] = {
        id: socketPath, filename: socketPath, loaded: true,
        exports: {
            makeSocket: () => ({
                ev: require('../event-buffer').makeEventBuffer(silent), ws: { on() {} },
                authState: { creds: { me: { id: ME_PN } }, keys: { get: async () => ({}), set: async () => {} } },
                generateMessageTag: () => 't', sendNode: async () => {},
                query: async () => ({ tag: 'iq', attrs: {}, content: [propsNode] }),
                signalRepository: { lidMapping: {} }, onUnexpectedError() {}
            })
        }
    }
    require.cache[mexPath] = {
        id: mexPath, filename: mexPath, loaded: true,
        exports: { executeWMexQuery: async () => null }
    }
    const chatsPath = path.join(__dirname, '../../Socket/chats.js')
    delete require.cache[chatsPath]
    const { makeChatsSocket } = require(chatsPath)
    const csock = makeChatsSocket({ logger: silent })
    assert.equal(csock.serverProps.usernameContactDisplay, true) // WA Web default
    await csock.fetchProps()
    assert.equal(csock.serverProps.usernameContactDisplay, false)
    propsNode = { tag: 'props', attrs: {}, content: [{ tag: 'prop', attrs: { name: 'username_contact_display', value: '1' } }] }
    await csock.fetchProps()
    assert.equal(csock.serverProps.usernameContactDisplay, true)
})
