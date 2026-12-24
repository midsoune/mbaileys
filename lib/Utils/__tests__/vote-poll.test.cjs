const assert = require('assert')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')

const { generatePollUpdateMessage } = require('../messages')
const { decryptPollVote } = require('../process-message')

const run = async () => {
    const secret = crypto.randomBytes(32)
    const creator = '212637350161@s.whatsapp.net'
    const voter = '212669005128@s.whatsapp.net'
    const pollMsg = {
        key: { remoteJid: creator, fromMe: false, id: 'POLLID123' },
        message: {
            messageContextInfo: { messageSecret: secret },
            pollCreationMessageV3: {
                name: 'Quiz?',
                options: [{ optionName: 'Option A' }, { optionName: 'Option B' }],
                selectableOptionsCount: 1
            }
        }
    }

    const content = await generatePollUpdateMessage(
        { pollCreationMessageKey: pollMsg.key, votes: ['Option B'], pollMessage: pollMsg },
        { userJid: voter }
    )
    const update = content.pollUpdateMessage
    assert.strictEqual(update.pollCreationMessageKey.id, 'POLLID123')
    assert.ok(update.vote.encPayload.length > 0)
    assert.strictEqual(update.vote.encIv.length, 12)

    const decoded = decryptPollVote(update.vote, {
        pollCreatorJid: creator,
        pollMsgId: 'POLLID123',
        pollEncKey: secret,
        voterJid: voter
    }, true)
    const expectedHash = crypto.createHash('sha256').update('Option B').digest()
    assert.strictEqual(decoded.selectedOptions.length, 1)
    assert.ok(Buffer.from(decoded.selectedOptions[0]).equals(expectedHash))

    // empty vote withdraws
    const withdrawn = await generatePollUpdateMessage(
        { pollCreationMessageKey: pollMsg.key, votes: [], pollMessage: pollMsg },
        { userJid: voter }
    )
    const decodedEmpty = decryptPollVote(withdrawn.pollUpdateMessage.vote, {
        pollCreatorJid: creator,
        pollMsgId: 'POLLID123',
        pollEncKey: secret,
        voterJid: voter
    }, true)
    assert.strictEqual((decodedEmpty.selectedOptions || []).length, 0)

    // unknown option rejected
    await assert.rejects(
        generatePollUpdateMessage(
            { pollCreationMessageKey: pollMsg.key, votes: ['Nope'], pollMessage: pollMsg },
            { userJid: voter }
        ),
        /Unknown poll option/
    )

    // quiz: pollType 1 + correctAnswer, vote hash is sha256(answer)
    const quizMsg = {
        key: { remoteJid: creator, fromMe: false, id: 'QUIZID456' },
        message: {
            messageContextInfo: { messageSecret: secret },
            pollCreationMessageV3: {
                name: 'Baileys ?',
                options: [{ optionName: 'Yes' }, { optionName: 'No' }, { optionName: 'YesNo' }],
                selectableOptionsCount: 1,
                pollType: 1,
                correctAnswer: { optionName: 'Yes' }
            }
        }
    }
    const quizVote = await generatePollUpdateMessage(
        { pollCreationMessageKey: quizMsg.key, votes: ['Yes'], pollMessage: quizMsg },
        { userJid: voter }
    )
    const decodedQuiz = decryptPollVote(quizVote.pollUpdateMessage.vote, {
        pollCreatorJid: creator,
        pollMsgId: 'QUIZID456',
        pollEncKey: secret,
        voterJid: voter
    }, true)
    assert.strictEqual(decodedQuiz.selectedOptions.length, 1)
    assert.ok(Buffer.from(decodedQuiz.selectedOptions[0])
        .equals(crypto.createHash('sha256').update('Yes').digest()))

    // sock wiring: votePoll + sendPollVote alias exported
    const sendSrc = fs.readFileSync(path.join(__dirname, '../../Socket/messages-send.js'), 'utf8')
    assert.ok(sendSrc.includes('const votePoll = async (pollMsg, options'))
    assert.ok(sendSrc.includes('sendPollVote: votePoll'))
    assert.ok(sendSrc.includes('const voteQuiz = async (quizMsg, answer'))
    assert.ok(sendSrc.includes('sendQuizVote: voteQuiz'))

    console.log('vote-poll: 6/6 passed')
}

run().catch(err => { console.error(err); process.exit(1) })
