'use strict'
// Original #3637 #3636 #3626 #3624 #3327 #3640 #3642 (local batch).
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { buildPaymentButton } = require('../lib/Utils/payment-buttons')
const { encryptedStream } = require('../lib/Utils/messages-media')
const { makeEventBuffer } = require('../lib/Utils/event-buffer')
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')

test('#3636 order items are custom, so WhatsApp Web finishes loading', () => {
    const { params } = buildPaymentButton({
        type: 'review_and_pay', currency: 'BRL',
        methods: [{ type: 'pix_key', name: 'Shop', key: 'a@b.c', keyType: 'EMAIL' }],
        order: { items: [{ name: 'Mug', amount: 2000, quantity: 2 }, { id: 'SKU-01', name: 'Cap', amount: 1000, quantity: 1 }] }
    })
    assert.match(params.order.items[0].retailer_id, /^custom-item-/)
    assert.equal(params.order.items[1].retailer_id, 'SKU-01')
    for (const item of params.order.items) {
        assert.equal(item.isCustomItem, true)
        assert.equal(item.isQuantitySet, true)
    }
})

const box = (type, size) => {
    const h = Buffer.alloc(8)
    h.writeUInt32BE(size + 8); h.write(type, 4, 'latin1')
    return Buffer.concat([h, Buffer.alloc(size, 7)])
}
test('#3637 streaming sidecar only when moov comes before mdat', async () => {
    const ftyp = box('ftyp', 24)
    const early = await encryptedStream(Buffer.concat([ftyp, box('moov', 300), box('mdat', 5000)]), 'video', {})
    const late = await encryptedStream(Buffer.concat([ftyp, box('mdat', 5000), box('moov', 300)]), 'video', {})
    const notMp4 = await encryptedStream(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(500, 1)]), 'audio', {})
    assert.ok(early.streamingSidecar?.length)
    assert.equal(late.streamingSidecar, undefined)
    assert.ok(notMp4.streamingSidecar?.length)
    for (const r of [early, late, notMp4]) fs.rmSync(r.encFilePath, { force: true })
})

test('#3640 on-demand history keeps isLatest undefined, imported is false', () => {
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return this } }
    const run = (chunks) => {
        const ev = makeEventBuffer(logger)
        const out = []
        ev.on('messaging-history.set', d => out.push(d))
        ev.buffer()
        for (const c of chunks) ev.emit('messaging-history.set', { chats: [], contacts: [], messages: [], ...c })
        ev.flush(); ev.destroy?.()
        return out[0]?.isLatest
    }
    assert.equal(run([{ syncType: 6, isLatest: undefined }]), undefined)
    assert.equal(run([{}]), false)
    assert.equal(run([{ syncType: 2, isLatest: false }]), false)
    assert.equal(run([{ syncType: 6, isLatest: undefined }, { syncType: 2, isLatest: true }]), true)
})

test('#3626/#3624/#3327/#3642 source guards', () => {
    assert.match(read('lib/Socket/messages-recv.js'), /participant: pictureChange\.attrs\?\.author/)
    const sock = read('lib/Socket/socket.js')
    assert.match(sock, /a listener failed on QR update/)
    assert.match(sock, /a listener failed on open update/)
    assert.match(sock, /type: isOnline \? 'available' : 'unavailable', name: name\.replace/)
    assert.doesNotMatch(read('lib/Socket/chats.js'), /from: server === 'lid' \? me\.lid : me\.id/)
    assert.match(read('lib/Utils/messages.js'), /!cached\.directPath/)
    assert.match(read('lib/Socket/Client/websocket.js'), /tryClose\('close'\)/)
})
