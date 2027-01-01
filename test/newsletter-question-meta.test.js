'use strict'
// Channel question meta: wire attr is questiontype (no underscore),
// question for a question post, reply for an admin reply.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
require('../lib')
const { extractNewsletterMessageMeta, generateWAMessage, normalizeMessageContent } = require('../lib/Utils')

test('extractNewsletterMessageMeta reads questiontype and classifiers', () => {
    const stanza = { tag: 'message', attrs: {}, content: [{ tag: 'meta', attrs: { questiontype: 'question', contenttype: 'text', polltype: 'creation', message_association_type: 'media_poll', is_wamo_sub: 'true' } }] }
    assert.deepEqual(extractNewsletterMessageMeta(stanza), {
        questionType: 'question', pollType: 'creation', contentType: 'text',
        messageAssociationType: 'media_poll', isWamoSub: true
    })
    const reply = { tag: 'message', attrs: {}, content: [{ tag: 'meta', attrs: { questiontype: 'reply' } }] }
    assert.equal(extractNewsletterMessageMeta(reply).questionType, 'reply')
})

test('channel question builds questionMessage; relay stamps meta questiontype', async () => {
    const msg = await generateWAMessage('120363000000000000@newsletter', { question: { text: 'Q?' } }, { userJid: '212600000001@s.whatsapp.net' })
    assert.ok(msg.message.questionMessage)
    assert.equal(normalizeMessageContent(msg.message).extendedTextMessage.contextInfo.isQuestion, true)
    // official question posts carry messageContextInfo.messageSecret (32 bytes), like polls
    assert.equal(Buffer.from(msg.message.messageContextInfo.messageSecret).length, 32)
    // raw inner content (gif/video question) is wrapped with isQuestion stamped
    const gif = await generateWAMessage('120363000000000000@newsletter', { question: { message: { videoMessage: { mimetype: 'video/mp4', gifPlayback: true } } } }, { userJid: '212600000001@s.whatsapp.net' })
    assert.equal(gif.message.questionMessage.message.videoMessage.contextInfo.isQuestion, true)
    assert.equal(Buffer.from(gif.message.messageContextInfo.messageSecret).length, 32)
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-send.js'), 'utf8')
    assert.match(src, /meta\.questiontype = 'question'/)
    assert.match(src, /meta\.questiontype = 'reply'/)
    assert.doesNotMatch(src, /meta\.question_type/)
})
