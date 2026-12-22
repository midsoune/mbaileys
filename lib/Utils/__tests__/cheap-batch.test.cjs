"use strict"
// Upstream #3250/#3266/#3268/#3272 ports. Run: node --test lib/Utils/__tests__/cheap-batch.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const zlib = require('zlib')

const { proto } = require('../../../WAProto')
const { fetchLatestBaileysVersion, fetchLatestWaWebVersion } = require('../generics')
const { processMessage } = require('../process-message')
const { decodeMexArgo } = require('../../Socket/mex-argo')
const { ReachoutTimelockEnforcementType } = require('../../Types')

const silent = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }

test('version fetches honour the caller signal and otherwise time out after 10s', async () => {
    const originalFetch = global.fetch
    const originalTimeout = AbortSignal.timeout
    const timeouts = []
    const calls = []
    AbortSignal.timeout = ms => {
        timeouts.push(ms)
        return new AbortController().signal
    }
    global.fetch = async (url, options) => {
        calls.push({ url: String(url), options })
        if (String(url).includes('baileys-version.json')) {
            return { ok: true, json: async () => ({ version: [2, 3000, 123] }) }
        }
        return { ok: true, text: async () => '{"client_revision":456}' }
    }
    try {
        const caller = new AbortController()
        assert.deepEqual(await fetchLatestBaileysVersion({ signal: caller.signal }), {
            version: [2, 3000, 123],
            isLatest: true
        })
        assert.equal(calls[0].options.signal, caller.signal)

        assert.deepEqual(await fetchLatestWaWebVersion(), {
            version: [2, 3000, 456],
            isLatest: true
        })
        assert.ok(calls[1].options.signal instanceof AbortSignal)
        assert.deepEqual(timeouts, [10_000])
    } finally {
        global.fetch = originalFetch
        AbortSignal.timeout = originalTimeout
    }
})

test('isLatest stays for the first successful conversation history chunk', async () => {
    const ev = new EventEmitter()
    const historyEvents = []
    const creds = {
        me: { id: '212600000000@s.whatsapp.net' },
        accountSettings: {},
        processedHistoryMessages: []
    }
    ev.on('creds.update', update => Object.assign(creds, update))
    ev.on('messaging-history.set', event => historyEvents.push(event))

    const context = {
        shouldProcessHistoryMsg: true,
        ev,
        creds,
        signalRepository: { lidMapping: { storeLIDPNMappings: async () => {} } },
        keyStore: { get: async () => ({}), set: async () => {} },
        logger: silent,
        options: {},
        messageSecretStore: { rememberMessages() {} }
    }
    const sendHistory = async (id, syncType, payload) => {
        const inline = payload || zlib.deflateSync(proto.HistorySync.encode({
            syncType,
            conversations: [],
            pushnames: [],
            progress: 100
        }).finish())
        await processMessage({
            key: { id, remoteJid: creds.me.id, fromMe: true },
            messageTimestamp: 1,
            message: {
                protocolMessage: {
                    type: proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
                    historySyncNotification: {
                        syncType,
                        initialHistBootstrapInlinePayload: inline
                    }
                }
            }
        }, context)
    }
    const { HistorySyncType } = proto.HistorySync

    await sendHistory('push-name', HistorySyncType.PUSH_NAME)
    await assert.rejects(sendHistory('broken', HistorySyncType.INITIAL_BOOTSTRAP, Buffer.from('not-zlib')))
    await sendHistory('bootstrap', HistorySyncType.INITIAL_BOOTSTRAP)
    await sendHistory('recent', HistorySyncType.RECENT)
    await sendHistory('on-demand', HistorySyncType.ON_DEMAND)
    await sendHistory('recent-on-demand', HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND)

    assert.deepEqual(historyEvents.map(event => event.isLatest), [false, true, false, undefined, undefined])
    assert.deepEqual(creds.processedHistoryMessages.map(entry => entry.key.id), ['bootstrap', 'recent'])
})

test('decodes a captured reachout timelock Argo reply', () => {
    const decoded = decodeMexArgo(
        Buffer.from('BBQxNzg4MTMyNzYzDkRFRkFVTFQMAAIUDgMD', 'base64'),
        '23983697327930364'
    )
    assert.deepEqual(decoded.errors, [])
    assert.deepEqual(decoded.data, {
        xwa2_fetch_account_reachout_timelock: {
            is_active: true,
            time_enforcement_ends: '1788132763',
            enforcement_type: 'DEFAULT'
        }
    })
    assert.equal(ReachoutTimelockEnforcementType.DEFAULT, 'DEFAULT')
})
