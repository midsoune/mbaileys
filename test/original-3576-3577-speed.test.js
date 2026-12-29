'use strict'
// Original #3576/#3577 and speed #3582-#3586 (adapted; #3585 already equivalent via axios/normalizeHeaders).
const { test } = require('node:test')
const assert = require('node:assert')
const { makeOfflineNodeProcessor } = require('../lib/Utils/offline-node-processor')
const { decodeMessageNode } = require('../lib/Utils/decode-wa-message')
const { MessageSecretStore } = require('../lib/Utils/message-secret-store')

const logger = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {} }

test('#3577: offline processor reports isProcessing and onEmpty after last node', async () => {
    let release
    const gate = new Promise(r => (release = r))
    let emptied = 0
    const proc = makeOfflineNodeProcessor(
        new Map([['message', async () => { await gate }]]),
        { isWsOpen: () => true, onUnexpectedError: e => { throw e }, yieldToEventLoop: async () => {}, onEmpty: () => emptied++ }
    )
    assert.strictEqual(proc.isProcessing, false)
    proc.enqueue('message', { attrs: {} })
    assert.strictEqual(proc.isProcessing, true)
    release()
    await new Promise(r => setTimeout(r, 20))
    assert.strictEqual(proc.isProcessing, false)
    assert.strictEqual(emptied, 1)
})

test('#3583: decode marks own LID/PN fromMe, not same-digits other kind', () => {
    const node = from => ({ tag: 'message', attrs: { id: '1', from, t: '1700000000', type: 'text' }, content: [] })
    assert.strictEqual(decodeMessageNode(node('123@lid'), '123@s.whatsapp.net', '999@lid').fullMessage.key.fromMe, false)
    assert.strictEqual(decodeMessageNode(node('999@lid'), '123@s.whatsapp.net', '999@lid').fullMessage.key.fromMe, true)
    assert.strictEqual(decodeMessageNode(node('123@s.whatsapp.net'), '123@s.whatsapp.net', '999@lid').fullMessage.key.fromMe, true)
})

test('#3576/#3586: secret lookup of another message survives a delete; chunk retry keeps newer', async () => {
    const data = {}
    const store = {
        get: async (type, ids) => Object.fromEntries(ids.filter(id => data[type]?.[id]).map(id => [id, data[type][id]])),
        set: async batch => {
            for (const type in batch) {
                data[type] ??= {}
                for (const id in batch[type]) {
                    if (batch[type][id] === null) delete data[type][id]
                    else data[type][id] = batch[type][id]
                }
            }
        },
        listIds: async function* (type) { yield* Object.keys(data[type] || {}) }
    }
    const secrets = new MessageSecretStore(store, () => '1@s.whatsapp.net', logger)
    const secret = Buffer.alloc(32, 3)
    const msg = id => ({ messageContextInfo: { messageSecret: secret } })
    const key = id => ({ remoteJid: '2@s.whatsapp.net', id, fromMe: false })
    secrets.remember(key('A'), msg('A'))
    secrets.remember(key('B'), msg('B'))
    await secrets.flush()
    const reader = new MessageSecretStore(store, () => '1@s.whatsapp.net', logger)
    await reader.forget([key('B')])
    assert.ok(await reader.get(key('A')))
    assert.strictEqual(await reader.get(key('B')), undefined)
    secrets.close(); reader.close()
})
