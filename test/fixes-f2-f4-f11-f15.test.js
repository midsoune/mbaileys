'use strict'
// Offline regression tests for audit findings F2, F4, F11, F12, F13,
// F14, F15. Socket-closure parts (alt mapping after decrypt,
// updateMediaMessage waiter, newsletter variable forcing, generate
// options) have no exported surface and are covered by lint/review.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')

require('../lib/index.js') // real entry: avoids partial circular captures
const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const { LIDMappingStore } = require('../lib/Signal/lid-mapping')
const { getStream, getFile, extractImageThumb } = require('../lib/Utils/messages-media')
const { assertPublicHttpUrl, parseLinkPreviewHtml, isPublicAddress } = require('../lib/Utils/link-preview')
const { buildReplyButtons } = require('../lib/Utils/interactive-messages')
const { makeStatusActionMethods } = require('../lib/Socket/status-actions')
const chatUtils = require('../lib/Utils/chat-utils')
const { Curve } = require('../lib/Utils/crypto')
const { signalStorage } = require('../lib/Signal/libsignal')
const { DEFAULT_CONNECTION_CONFIG } = require('../lib/Defaults')

// in-memory auth keys with a serializing transaction, like auth-utils
const makeKeys = () => {
    const rows = {}
    let chain = Promise.resolve()
    return {
        rows,
        async get(type, ids) {
            await new Promise(r => setImmediate(r))
            const out = {}
            for (const id of ids) {
                if (rows[type]?.[id] !== undefined) out[id] = rows[type][id]
            }
            return out
        },
        async set(data) {
            for (const [type, entries] of Object.entries(data)) {
                rows[type] = rows[type] || {}
                for (const [id, value] of Object.entries(entries)) {
                    if (value === null) delete rows[type][id]
                    else rows[type][id] = value
                }
            }
        },
        transaction(work) {
            const run = chain.then(work, work)
            chain = run.catch(() => {})
            return run
        }
    }
}

test('F2: concurrent remaps leave forward/reverse consistent, with provenance', async () => {
    const keys = makeKeys()
    const warnings = []
    const store = new LIDMappingStore(keys, undefined, { ...logger, warn: (...a) => warnings.push(a) })
    await Promise.all([
        store.storeLIDPNMappings([{ lid: '111@lid', pn: '212600000000@s.whatsapp.net' }], { source: 'test-a' }),
        store.storeLIDPNMappings([{ lid: '222@lid', pn: '212600000000@s.whatsapp.net' }], { source: 'test-b' })
    ])
    const forward = keys.rows['lid-mapping']['212600000000']
    assert.ok(['111', '222'].includes(forward))
    assert.equal(keys.rows['lid-mapping'][`${forward}_reverse`], '212600000000')
    const other = forward === '111' ? '222' : '111'
    assert.equal(keys.rows['lid-mapping'][`${other}_reverse`], undefined)
    const meta = JSON.parse(keys.rows['lid-mapping']['212600000000_meta'])
    assert.equal(meta.lid, forward)
    assert.ok(meta.ts > 0 && meta.source.startsWith('test-'))
    assert.ok(warnings.length >= 1, 'conflicting remap is logged, not silent')
    assert.equal(await store.getPNForLID(`${forward}@lid`), '212600000000:0@s.whatsapp.net')
    assert.equal(await store.getPNForLID(`${other}@lid`), null)
})

test('F2: stale forward mapping is dropped, USync ambiguity refused', async () => {
    const keys = makeKeys()
    keys.rows['lid-mapping'] = { '212600000000': '111', '111_reverse': '212699999999' }
    const store = new LIDMappingStore(keys, async () => ([
        { jid: '212611111111@s.whatsapp.net', exists: true, lid: '999@lid' },
        { jid: '212600000000@s.whatsapp.net', exists: true, lid: '333@lid' },
        { jid: '212600000000@s.whatsapp.net', exists: true, lid: '444@lid' }
    ]), logger)
    assert.equal(await store.peekLIDUserForPN('212600000000'), null)
    // #3675: the unconfirmed row stays stored but is never used
    assert.equal(keys.rows['lid-mapping']['212600000000'], '111')
    // two different LIDs naming this PN: refuse, store nothing
    assert.equal(await store.getLIDForPN('212600000000@s.whatsapp.net'), null)
    assert.equal(keys.rows['lid-mapping']['212600000000'], '111')
})

test('F2: USync entry naming this PN wins even when not first', async () => {
    const keys = makeKeys()
    const store = new LIDMappingStore(keys, async () => ([
        { jid: '212611111111@s.whatsapp.net', exists: true, lid: '999@lid' },
        { jid: '212600000000@s.whatsapp.net', exists: true, lid: '333@lid' }
    ]), logger)
    assert.equal(await store.getLIDForPN('212600000000@s.whatsapp.net'), '333:0@lid')
    assert.equal(keys.rows['lid-mapping']['212600000000'], '333')
    assert.equal(JSON.parse(keys.rows['lid-mapping']['212600000000_meta']).source, 'usync')
})

test('F4: media url cannot read local files without explicit opt-in', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-f4-'))
    const file = path.join(tmp, 'secret.txt')
    fs.writeFileSync(file, 'secret')
    try {
        await assert.rejects(getStream({ url: file }), /local files require/)
        await assert.rejects(getStream({ url: `file://${file}` }), /local files require/)
        await assert.rejects(getFile({ url: file }), /local files require/)
        await assert.rejects(getFile(file), /local files require/)
        await assert.rejects(extractImageThumb(file, 32), /local image files require/)
        // explicit forms work
        const { stream, type, filePath } = await getStream({ path: file })
        assert.equal(type, 'file')
        assert.equal(filePath, file)
        stream.destroy()
        const opted = await getStream({ url: file }, { allowLocalFiles: true })
        opted.stream.destroy()
        assert.equal((await getFile({ path: file })).data.toString(), 'secret')
        // data URL bounded before decoding
        const big = 'data:image/png;base64,' + Buffer.alloc(4096).toString('base64')
        await assert.rejects(getStream({ url: big }, { maxContentLength: 1024 }), /exceeds/)
        await assert.rejects(getFile(big, false, { maxContentLength: 1024 }), /exceeds/)
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
    }
})

const appStateFixture = async () => {
    const keyId = Buffer.alloc(4, 9).toString('base64')
    const getKey = async () => ({ keyData: Buffer.alloc(32, 7) })
    const { patch, state } = await chatUtils.encodeSyncdPatch({
        type: 'regular_high',
        index: ['mute', '212600000000@s.whatsapp.net'],
        syncAction: { muteAction: { muted: true } },
        apiVersion: 2,
        operation: 0 // SET
    }, keyId, chatUtils.newLTHashState(), getKey)
    patch.version = { version: state.version }
    return { keyId, getKey, patch, state }
}

test('F11: app-state MAC verification on by default, bad patch MAC rejected', async () => {
    assert.deepEqual(DEFAULT_CONNECTION_CONFIG.appStateMacVerification, { patch: true, snapshot: true })
    const { getKey, patch } = await appStateFixture()
    const ok = await chatUtils.decodePatches(
        'regular_high', [structuredClone(patch)], chatUtils.newLTHashState(),
        getKey, {}, undefined, logger, true)
    assert.equal(Object.keys(ok.mutationMap).length, 1)
    const badPatchMac = structuredClone(patch)
    badPatchMac.patchMac = Buffer.alloc(32, 1)
    await assert.rejects(chatUtils.decodePatches(
        'regular_high', [badPatchMac], chatUtils.newLTHashState(),
        getKey, {}, undefined, logger, true), /Invalid patch mac/)
    const badRecord = structuredClone(patch)
    badRecord.mutations[0].record.value.blob = Buffer.from(badRecord.mutations[0].record.value.blob)
    badRecord.mutations[0].record.value.blob[0] ^= 1
    // value MAC no longer matches the patch MAC either; either way it rejects
    await assert.rejects(chatUtils.decodePatches(
        'regular_high', [badRecord], chatUtils.newLTHashState(),
        getKey, {}, undefined, logger, true))
})

test('F11: snapshot record MAC rejected, LTHash mismatch warns only', async () => {
    const { getKey, patch, state } = await appStateFixture()
    const snapshot = {
        version: { version: state.version },
        keyId: patch.keyId,
        mac: patch.snapshotMac,
        records: patch.mutations.map(m => m.record)
    }
    const warnings = []
    const warnLogger = { ...logger, warn: (...a) => warnings.push(a) }
    const decoded = await chatUtils.decodeSyncdSnapshot(
        'regular_high', structuredClone(snapshot), getKey, undefined, true, warnLogger)
    assert.equal(Object.keys(decoded.mutationMap).length, 1)
    const badMac = structuredClone(snapshot)
    badMac.mac = Buffer.alloc(32, 2)
    await chatUtils.decodeSyncdSnapshot(
        'regular_high', badMac, getKey, undefined, true, warnLogger)
    assert.ok(warnings.some(w => String(w[1]).includes('LTHash mismatch')))
    const badRecord = structuredClone(snapshot)
    badRecord.records[0].value.blob = Buffer.from(badRecord.records[0].value.blob)
    badRecord.records[0].value.blob[0] ^= 1
    await assert.rejects(chatUtils.decodeSyncdSnapshot(
        'regular_high', badRecord, getKey, undefined, true, warnLogger), /HMAC/)
})

test('F12: Curve.verify fails closed', () => {
    const pair = Curve.generateKeyPair()
    const message = Buffer.from('hello')
    const signature = Curve.sign(pair.private, message)
    assert.equal(Curve.verify(pair.public, message, signature), true)
    const bad = Buffer.from(signature)
    bad[0] ^= 1
    assert.equal(Curve.verify(pair.public, message, bad), false)
    assert.equal(Curve.verify(pair.public, Buffer.from('other'), signature), false)
})

test('F12: identity pinning TOFU, change event, strict rejection', async () => {
    const keys = makeKeys()
    const changes = []
    const creds = { registrationId: 1, signedIdentityKey: Curve.generateKeyPair(), signedPreKey: { keyPair: Curve.generateKeyPair() } }
    const storage = signalStorage({ creds, keys }, undefined, '', logger, {
        onIdentityChange: c => changes.push(c)
    })
    const keyA = Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 1)])
    const keyB = Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 2)])
    assert.equal(await storage.isTrustedIdentity('212600000000', keyA), true)
    assert.equal(await storage.isTrustedIdentity('212600000000.3', keyA), true)
    // same digits, LID namespace: separate pin, no false change
    assert.equal(await storage.isTrustedIdentity('212600000000_1', keyB), true)
    assert.equal(changes.length, 0)
    assert.equal(await storage.isTrustedIdentity('212600000000', keyB), true)
    assert.equal(changes.length, 1)
    assert.equal(changes[0].id, '212600000000')
    const strict = signalStorage({ creds, keys }, undefined, '', logger, { strictIdentity: true })
    assert.equal(await strict.isTrustedIdentity('212600000000', keyA), false)
    assert.equal(await strict.isTrustedIdentity('212600000000', keyB), true)
})

test('F13: SSRF guard refuses credentials and non-standard ports', async () => {
    await assert.rejects(assertPublicHttpUrl('https://user:pass@8.8.8.8/x'), /credentials/)
    await assert.rejects(assertPublicHttpUrl('https://8.8.8.8:8443/x'), /port/)
    await assert.rejects(assertPublicHttpUrl('http://8.8.8.8:8080/x'), /port/)
    assert.equal(await assertPublicHttpUrl('https://8.8.8.8/x'), '8.8.8.8')
    assert.equal(await assertPublicHttpUrl('https://8.8.8.8:8443/x', { allowNonStandardPort: true }), '8.8.8.8')
    await assert.rejects(assertPublicHttpUrl('https://127.0.0.1/x'), /public/)
    await assert.rejects(assertPublicHttpUrl('https://10.0.0.5/x'), /public/)
    assert.equal(isPublicAddress('198.18.0.1'), false)
})

test('F13: link preview HTML parsing is bounded and resolves relative image', () => {
    const html = `<html><head>
        <title>Fallback &amp; Title</title>
        <meta property="og:title" content="OG &quot;Title&quot;">
        <meta name="description" content="desc">
        <meta property="og:image" content="/img.png">
        <link rel="canonical" href="https://example.com/page">
        </head><body>${'x'.repeat(10000)}</body></html>`
    const info = parseLinkPreviewHtml(html, 'https://example.com/a/b')
    assert.equal(info.title, 'OG "Title"')
    assert.equal(info.description, 'desc')
    assert.deepEqual(info.images, ['https://example.com/img.png'])
    assert.equal(info.url, 'https://example.com/page')
    const jsImage = parseLinkPreviewHtml(
        '<meta property="og:image" content="javascript:alert(1)"><title>t</title>',
        'https://example.com/')
    assert.deepEqual(jsImage.images, [])
})

test('F14: reply button type cannot be overridden through spread', () => {
    const buttons = buildReplyButtons([
        { buttonId: 'a', buttonText: { displayText: 'A' }, type: 999, evil: true },
        { id: 'b', text: 'B' }
    ])
    assert.equal(buttons[0].type, 1) // RESPONSE
    assert.equal(buttons[0].evil, undefined)
    assert.equal(buttons[1].buttonId, 'b')
})

test('F14: likeGroupStatus forces groupStatus over caller options', async () => {
    const sent = []
    const socket = {
        sendMessage: async (jid, content, options) => { sent.push({ jid, content, options }) },
        readMessages: async () => {}
    }
    const methods = makeStatusActionMethods({
        socket,
        ev: { on() {}, off() {} },
        authState: { creds: { me: { id: '212600000001@s.whatsapp.net' } } },
        lidMapping: undefined,
        logger,
        groupMetadata: undefined
    })
    const status = {
        key: { id: 'S1', remoteJid: '120363000000000000@g.us', participant: '212600000000@s.whatsapp.net' },
        message: { groupStatusMessage: {} }
    }
    await methods.likeGroupStatus(status, '❤️', { groupStatus: false })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].options.groupStatus, true)
})
