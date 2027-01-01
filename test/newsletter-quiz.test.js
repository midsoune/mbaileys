'use strict'
// Channel quiz sending: builder wrapper choice, newsletter proto round-trip,
// and the stanza/meta/server_id handling in relayMessage (source shape; no
// live socket). Chat quiz/poll wrappers must stay as they were.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
require('../lib') // production entry first: circular requires settle like real use
const { generateWAMessage, encodeNewsletterMessage } = require('../lib/Utils')
const { proto } = require('../WAProto')

const CHANNEL = '120363000000000000@newsletter'
const CHAT = '212600000000@s.whatsapp.net'
const ME = '212600000001@s.whatsapp.net'
const quiz = { poll: { name: 'Capital of Morocco?', values: ['Rabat', 'Casablanca'], pollType: 1, correctAnswer: 'Rabat' } }

test('quiz to @newsletter builds pollCreationMessageV5 and round-trips the newsletter proto', async () => {
    const msg = await generateWAMessage(CHANNEL, quiz, { userJid: ME })
    assert.ok(msg.message.pollCreationMessageV5, 'channel quiz must use the V5 wrapper')
    assert.equal(msg.message.pollCreationMessageV3, undefined)
    const decoded = proto.Message.decode(encodeNewsletterMessage(msg.message))
    const poll = decoded.pollCreationMessageV5
    assert.ok(poll)
    assert.equal(poll.name, 'Capital of Morocco?')
    assert.deepEqual(poll.options.map(o => o.optionName), ['Rabat', 'Casablanca'])
    assert.equal(poll.pollType, 1) // QUIZ
    assert.equal(poll.correctAnswer.optionName, 'Rabat')
    assert.equal(poll.selectableOptionsCount, 1)
    assert.equal(msg.key.remoteJid, CHANNEL)
})

test('plain poll to @newsletter also uses V5; chat wrappers unchanged', async () => {
    const channelPoll = await generateWAMessage(CHANNEL, { poll: { name: 'Q?', values: ['A', 'B'] } }, { userJid: ME })
    assert.ok(channelPoll.message.pollCreationMessageV5)
    const channelHidden = await generateWAMessage(CHANNEL, { poll: { name: 'Q?', values: ['A', 'B'], hideParticipantName: true } }, { userJid: ME })
    assert.ok(channelHidden.message.pollCreationMessageV5)
    assert.equal(channelHidden.message.pollCreationMessageV5.hideParticipantName, true)
    const chatQuiz = await generateWAMessage(CHAT, quiz, { userJid: ME })
    assert.ok(chatQuiz.message.pollCreationMessageV3)
    assert.equal(chatQuiz.message.pollCreationMessageV5, undefined)
    const chatPoll = await generateWAMessage(CHAT, { poll: { name: 'Q?', values: ['A', 'B'] } }, { userJid: ME })
    assert.ok(chatPoll.message.pollCreationMessage)
})

test('destination JID wins over a caller options.newsletter flag', async () => {
    const msg = await generateWAMessage(CHANNEL, quiz, { userJid: ME, newsletter: false })
    assert.ok(msg.message.pollCreationMessageV5)
    const chat = await generateWAMessage(CHAT, quiz, { userJid: ME, newsletter: true })
    assert.ok(chat.message.pollCreationMessageV3)
})

test('quiz validation: correctAnswer must be one of the values', async () => {
    await assert.rejects(
        generateWAMessage(CHANNEL, { poll: { name: 'Q?', values: ['A', 'B'], pollType: 1, correctAnswer: 'C' } }, { userJid: ME }),
        /correctAnswer must be one of/
    )
    await assert.rejects(
        generateWAMessage(CHANNEL, { poll: { name: 'Q?', values: ['A', 'B'], pollType: 1 } }, { userJid: ME }),
        /correctAnswer must be one of/
    )
})

test('newsletter relay: type=poll, meta polltype=creation, ACK server_id on the returned key', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-send.js'), 'utf8')
    // raw chat wrappers handed to a channel are rewrapped to V5 before encoding
    assert.match(src, /pollCreationMessageV5: pollCreationRaw/)
    assert.match(src, /meta\.polltype = 'creation'/)
    assert.match(src, /meta\.contenttype = pollCreation\.pollContentType/)
    assert.match(src, /pollCreation \|\| isPollResult\s*\n?\s*\? 'poll'/)
    assert.match(src, /content: Utils_1\.encodeNewsletterMessage\(patched\)/)
    assert.match(src, /const serverId = await sendWithAckTracking\(stanza, false, false\)/)
    assert.match(src, /newsletterMessage\.key\.server_id = serverId/)
    // non-mutation channel sends wait for the ack so key.server_id is set on return
    assert.match(src, /mutation \|\| isNewsletter \? Promise\.all\(\[sending, waitForAck\(entry\)\]\)/)
})

test('newsletterSendQuiz helper + vote guard shapes', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-send.js'), 'utf8')
    assert.match(src, /const newsletterSendQuiz = async \(jid, quiz, options = \{\}\)/)
    assert.match(src, /newsletterSendQuiz requires a @newsletter channel JID/)
    assert.match(src, /pollType: 1,\s*\n\s*correctAnswer: correctAnswer \?\? answer/)
    assert.match(src, /newsletterSendQuiz,\s*\n\s*sendNewsletterQuiz: newsletterSendQuiz/)
    // channel voting is refused, not sent as a chat pollUpdate
    assert.match(src, /votePoll\/voteQuiz do not support @newsletter polls yet/)
    // voteQuiz recognises proto-decoded pollType and the V4 wrapper
    assert.match(src, /poll\.pollType !== 'QUIZ'/)
    assert.match(src, /pollCreationMessageV4\?\.message/)
})

test('image quiz: photoPoll quiz fields, V5 wrapper for channels, helper routing', () => {
    const utils = fs.readFileSync(path.join(__dirname, '..', 'lib/Utils/messages.js'), 'utf8')
    const send = fs.readFileSync(path.join(__dirname, '..', 'lib/Socket/messages-send.js'), 'utf8')
    // builder: quiz fields + IMAGE content type, channel wrapper V5, chat V3/V6
    assert.match(utils, /pollContentType: Types_1\.WAProto\.Message\.PollContentType\.IMAGE/)
    assert.match(utils, /isQuiz \? \{ pollType: 1, correctAnswer: \{ optionName: String\(correctAnswer\) \} \}/)
    assert.match(utils, /isJidNewsletter\(jid\)\s*\n?\s*\? 'pollCreationMessageV5'/)
    assert.match(utils, /associationType: Types_1\.WAProto\.MessageAssociation\.AssociationType\.MEDIA_POLL/)
    // sendMessage photoPoll accepts quiz fields and validates the answer
    assert.match(send, /unsupported photoPoll\.pollType/)
    assert.match(send, /quiz correctAnswer must be one of photoPoll option names/)
    // newsletterSendQuiz routes image values to photoPoll
    assert.match(send, /hasImages/)
    assert.match(send, /photoPoll: \{/)
})
