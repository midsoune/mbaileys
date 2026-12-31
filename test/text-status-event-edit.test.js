'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
require('../lib/index.js')
const { USyncQuery, USyncTextStatusProtocol, buildEventEditMessage, generateWAMessageContent, generateWAMessageFromContent, hmacSign, aesDecryptGCM } = require('../lib/index.js')
const { proto } = require('../WAProto')
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')

test('text_status USync query element and robust parser', () => {
    const query = new USyncQuery().withTextStatusProtocol()
    assert.deepEqual(query.protocols[0].getQueryElement(), { tag: 'text_status', attrs: {} })
    const protocol = new USyncTextStatusProtocol()
    assert.deepEqual(protocol.parser({ tag: 'text_status', attrs: { text: 'Busy', emoji: '🔥', duration: '3600', t: '1700000000' } }),
        { status: 'Busy', setAt: new Date(1700000000000), emoji: '🔥', duration: 3600 })
    const child = protocol.parser({ tag: 'text_status', attrs: {}, content: [
        { tag: 'text', attrs: {}, content: Buffer.from('Hello') },
        { tag: 'emoji', attrs: { content: '🌿' } }
    ] })
    assert.equal(child.status, 'Hello')
    assert.equal(child.emoji, '🌿')
    assert.match(read('lib/Socket/chats.js'), /fetchTextStatusUsync/)
    assert.match(read('lib/Socket/chats.js'), /withStatusProtocol\(\)\.withTextStatusProtocol\(\)/)
})

test('eventEdit builds decryptable EVENT_EDIT cancellation', () => {
    const secret = Buffer.alloc(32, 7)
    const self = '15551234567@lid'
    const content = buildEventEditMessage({
        key: { remoteJid: '120363000000001@g.us', fromMe: true, id: 'EVENT1' },
        name: 'Meeting', startDate: new Date(1700000000000), isCancelled: true
    }, secret, { originalSender: self, addonSender: self })
    const enc = content.secretEncryptedMessage
    assert.equal(enc.secretEncType, proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT)
    const sign = Buffer.concat([Buffer.from('EVENT1'), Buffer.from(self), Buffer.from(self), Buffer.from('Event Edit'), new Uint8Array([1])])
    const key = hmacSign(sign, hmacSign(secret, new Uint8Array(32), 'sha256'), 'sha256')
    const plain = proto.Message.decode(aesDecryptGCM(enc.encPayload, key, enc.encIv))
    assert.equal(plain.protocolMessage.type, proto.Message.ProtocolMessage.Type.MESSAGE_EDIT)
    const edited = plain.protocolMessage.editedMessage.eventMessage
    assert.equal(edited.isCanceled, true)
    assert.equal(edited.description, '')
    assert.equal(Number(edited.endTime), Number(edited.startTime) + 3600)
    assert.equal(edited.extraGuestsAllowed, false)
    assert.equal(edited.isScheduleCall, false)
    assert.equal(edited.hasReminder, false)
    assert.equal(Number(edited.reminderOffsetSec), 0)
    const generated = generateWAMessageFromContent('120363000000001@g.us', content, { userJid: '15551234567@s.whatsapp.net' })
    assert.equal(generated.message.messageContextInfo, undefined)
    assert.match(read('lib/Socket/messages-send.js'), /event_type: 'edit'/)
    assert.match(read('lib/Socket/messages-send.js'), /getEditAttrValue: event\/message edits carry edit="1"/)
    assert.match(read('lib/Socket/messages-send.js'), /message\.encEventResponseMessage \|\|/)
    assert.match(read('lib/Socket/messages-send.js'), /Only the event creator can edit or cancel an event/)
})

test('event send carries explicit official defaults and location coordinates', async () => {
    const content = await generateWAMessageContent({ event: { name: 'Meet', startTime: 1700000000, location: { name: 'Cafe' } } }, {})
    const event = proto.Message.decode(proto.Message.encode(content).finish()).eventMessage
    assert.equal(event.isCanceled, false)
    assert.equal(event.description, '')
    assert.equal(Number(event.endTime), 1700003600)
    assert.equal(event.extraGuestsAllowed, false)
    assert.equal(event.isScheduleCall, false)
    assert.equal(event.hasReminder, false)
    assert.equal(Number(event.reminderOffsetSec), 0)
    assert.equal(event.location.degreesLatitude, 0)
    assert.equal(event.location.degreesLongitude, 0)
})
