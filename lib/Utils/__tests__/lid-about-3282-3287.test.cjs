'use strict'
const assert = require('node:assert')
const { test } = require('node:test')
const path = require('node:path')

const silent = { warn() {}, debug() {}, trace() {}, info() {}, error() {} }

function memoryKeys() {
    const data = {}
    return {
        data,
        async get(type, ids) {
            const out = {}
            for (const id of ids) if (data[`${type}:${id}`] !== undefined) out[id] = data[`${type}:${id}`]
            return out
        },
        async set(update) {
            for (const [type, bucket] of Object.entries(update)) {
                for (const [id, value] of Object.entries(bucket)) {
                    if (value === null) delete data[`${type}:${id}`]
                    else data[`${type}:${id}`] = value
                }
            }
        },
        async transaction(work) { await work() }
    }
}

test('lid-mapping: emit only new/changed, hosted domains, emit:false, listener throw', async () => {
    const { LIDMappingStore } = require('../../Signal/lid-mapping')
    const keys = memoryKeys()
    const received = []
    const store = new LIDMappingStore(keys, null, silent, m => received.push(m))
    await store.storeLIDPNMappings([{ lid: '111:99@hosted', pn: '900:99@hosted.lid' }]) // reversed hosted
    await store.storeLIDPNMappings([{ lid: '900@hosted.lid', pn: '111@hosted' }]) // duplicate
    await store.storeLIDPNMappings([{ lid: '902@lid', pn: '112@s.whatsapp.net' }], { emit: false })
    await store.storeLIDPNMappings([{ lid: '903@lid', pn: '111@hosted' }]) // remap
    assert.deepStrictEqual(received, [
        { lid: '900@hosted.lid', pn: '111@hosted' },
        { lid: '903@lid', pn: '111@hosted' }
    ])
    assert.strictEqual(keys.data['lid-mapping:112'], '902')

    const throwing = new LIDMappingStore(keys, null, silent, () => { throw new Error('listener failed') })
    await throwing.storeLIDPNMappings([{ lid: '904@lid', pn: '113@s.whatsapp.net' }])
    assert.strictEqual(keys.data['lid-mapping:113'], '904')
})

test('event-buffer: lidPnMappings collected, repeated pair moves to end', async () => {
    const { makeEventBuffer } = require('../event-buffer')
    const ev = makeEventBuffer(silent)
    const got = []
    ev.on('messaging-history.set', e => got.push(e))
    const first = { lid: '111@lid', pn: '5511111@s.whatsapp.net' }
    const second = { lid: '222@lid', pn: '5511222@s.whatsapp.net' }
    const chunk = { chats: [], contacts: [], messages: [], syncType: 3, isLatest: true }
    ev.buffer()
    ev.emit('messaging-history.set', { ...chunk, lidPnMappings: [first] })
    ev.emit('messaging-history.set', { ...chunk, lidPnMappings: [second, first] })
    ev.flush()
    assert.strictEqual(got.length, 1)
    assert.deepStrictEqual(got[0].lidPnMappings, [second, first])
})

// --- fetchStatus / updateProfileStatus with mocked socket + mex ---
const chatsPath = path.join(__dirname, '../../Socket/chats.js')
const socketPath = path.join(__dirname, '../../Socket/socket.js')
const mexPath = path.join(__dirname, '../../Socket/mex.js')

let mexImpl = async () => null
let usyncImpl = async () => ({ list: [] })
let tokenEntry = null
const getLIDCalls = []

require.cache[socketPath] = {
    id: socketPath, filename: socketPath, loaded: true,
    exports: {
        makeSocket: () => ({
            ev: require('../event-buffer').makeEventBuffer(silent),
            ws: { on() {} },
            authState: {
                creds: { me: { id: '11111111111:1@s.whatsapp.net' } },
                keys: {
                    get: async (type, ids) => {
                        const out = {}
                        if (tokenEntry) for (const id of ids) out[id] = tokenEntry
                        return out
                    },
                    set: async () => {}
                }
            },
            generateMessageTag: () => 'tag-1',
            sendNode: async () => {},
            query: async () => { throw new Error('query not mocked') },
            executeUSyncQuery: q => usyncImpl(q),
            signalRepository: {
                lidMapping: {
                    getLIDForPN: async (pn, opts) => { getLIDCalls.push([pn, opts]); return null },
                    getPNForLID: async () => null
                }
            },
            onUnexpectedError() {}
        })
    }
}
require.cache[mexPath] = {
    id: mexPath, filename: mexPath, loaded: true,
    exports: { executeWMexQuery: (...args) => mexImpl(...args) }
}
delete require.cache[chatsPath]
const { makeChatsSocket } = require(chatsPath)
const sock = makeChatsSocket({ logger: silent })
const A = '22222222222@s.whatsapp.net'
const B = '33333333333@s.whatsapp.net'

test('fetchStatus: privacy token, emoji, duration, date; no USync when answered', async () => {
    const token = Buffer.from([1, 2, 3])
    tokenEntry = { token, timestamp: String(Math.floor(Date.now() / 1000)) }
    getLIDCalls.length = 0
    let mexArgs
    mexImpl = async (...args) => {
        mexArgs = args
        return [{ jid: A, text: 'At the beach', emoji: { content: '🏖️' }, ephemeral_duration_sec: 86400, last_update_time: '1700000000' }]
    }
    usyncImpl = async () => { throw new Error('usync should not run') }
    const res = await sock.fetchStatus(A)
    assert.deepStrictEqual(res, [{ id: A, status: { status: 'At the beach', emoji: '🏖️', duration: 86400, setAt: new Date(1700000000000) } }])
    assert.deepStrictEqual(mexArgs[0], { input: [{ jid: A, privacy_token: { tctoken: token.toString('base64') } }] })
    assert.deepStrictEqual(getLIDCalls, [[A, { useUSync: false }]])
    tokenEntry = null
})

test('fetchStatus: older query only for unanswered; empty answer kept on failure', async () => {
    mexImpl = async () => [
        { jid: A, text: 'Hi', ephemeral_duration_sec: -1, last_update_time: '1700000000' },
        { jid: B, text: null, last_update_time: '-2' }
    ]
    let usyncUsers
    usyncImpl = async q => { usyncUsers = q.users.map(u => u.id); return { list: [{ id: B, status: { status: 'From older' } }] } }
    assert.deepStrictEqual(await sock.fetchStatus(A, B), [
        { id: A, status: { status: 'Hi', setAt: new Date(1700000000000) } },
        { id: B, status: { status: 'From older' } }
    ])
    assert.deepStrictEqual(usyncUsers, [B])

    mexImpl = async () => [{ jid: B, text: '', last_update_time: '0' }]
    usyncImpl = async () => { throw new Error('timed out') }
    assert.deepStrictEqual(await sock.fetchStatus(B), [{ id: B, status: { status: null, setAt: new Date(0) } }])
})

test('fetchStatus: failure surfaces when a user got no answer; mex failure falls back', async () => {
    mexImpl = async () => [{ jid: A, text: 'Hi', last_update_time: '1700000000' }]
    usyncImpl = async () => { throw new Error('timed out') }
    await assert.rejects(sock.fetchStatus(A, B), /timed out/)

    mexImpl = async () => { throw new Error('refused') }
    usyncImpl = async () => ({ list: [{ id: A, status: { status: 'Hi' } }] })
    assert.deepStrictEqual(await sock.fetchStatus(A), [{ id: A, status: { status: 'Hi' } }])
    usyncImpl = async () => { throw new Error('timed out') }
    await assert.rejects(sock.fetchStatus(A), /timed out/)
})

test('updateProfileStatus: emoji/duration shapes and duration validation', async () => {
    const inputs = []
    mexImpl = async (vars) => { inputs.push(vars.input); return { result: 'SUCCESS' } }
    await sock.updateProfileStatus('At the beach', { emoji: '🏖️', duration: 86400 })
    await sock.updateProfileStatus('', { emoji: '🏖️' })
    await sock.updateProfileStatus('', { duration: 86400 })
    await sock.updateProfileStatus('Hello')
    await sock.updateProfileStatus('')
    assert.deepStrictEqual(inputs, [
        { text: 'At the beach', emoji: { content: '🏖️' }, ephemeral_duration_sec: 86400 },
        { text: null, emoji: { content: '🏖️' }, ephemeral_duration_sec: -1 },
        { text: null, ephemeral_duration_sec: 0 },
        { text: 'Hello', ephemeral_duration_sec: -1 },
        { text: null, ephemeral_duration_sec: 0 }
    ])
    for (const duration of [0, -1, 1.5, NaN]) {
        await assert.rejects(sock.updateProfileStatus('Hi', { duration }), /duration/)
    }
    assert.strictEqual(inputs.length, 5)
})
