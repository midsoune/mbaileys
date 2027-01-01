const { test } = require('node:test')
const assert = require('node:assert')
const { EventEmitter } = require('events')
const { processSyncAction } = require('../lib/Utils/chat-utils')
const { buildChatReport, readReportedJid } = require('../lib/Utils/chat-report')
const { parseAccountDisclosures } = require('../lib/Utils/account-notifications')

const run = (index, value, operation = 0) => {
    const ev = new EventEmitter()
    const seen = []
    for (const name of ['labels.reorder','labels.sublist','chat-notes.update','stickers.favorite','stickers.remove-recent','call-log.sync']) {
        ev.on(name, data => seen.push([name, data]))
    }
    processSyncAction({ index, operation, syncAction: { version: 3, value: { timestamp: 1700000000000, ...value } } }, ev, {}, undefined, undefined)
    return seen
}

test('app-state events from original 7.4.0', () => {
    assert.deepEqual(run(['label_reordering'], { labelReorderingAction: { sortedLabelIds: [3, 1] } }),
        [['labels.reorder', { sortedLabelIds: [3, 1] }]])
    assert.deepEqual(run(['label_sublist', '5', '123@s.whatsapp.net'], { labelSublistAction: { subListId: 2 } }),
        [['labels.sublist', { type: 'set', predefinedId: 5, chatId: '123@s.whatsapp.net', subListId: 2 }]])
    assert.deepEqual(run(['label_sublist', '5', '123@s.whatsapp.net'], {}, 1),
        [['labels.sublist', { type: 'remove', predefinedId: 5, chatId: '123@s.whatsapp.net' }]])
    const note = run(['note_edit', 'n1'], { noteEditAction: { type: 1, chatJid: '123@lid', unstructuredContent: 'hi', createdAt: 5 } })
    assert.equal(note[0][0], 'chat-notes.update')
    assert.equal(note[0][1].content, 'hi')
    assert.deepEqual(run(['favoriteSticker', 'abc'], { stickerAction: { isFavorite: true } })[0][0], 'stickers.favorite')
    assert.deepEqual(run(['removeRecentSticker', 'abc'], { removeRecentStickerAction: { lastStickerSentTs: 9 } }),
        [['stickers.remove-recent', { fileSha256: 'abc', lastStickerSentTs: 9 }]])
    assert.deepEqual(run(['call_log', 'x'], { callLogAction: { callLogRecord: { callId: 'c1' } } }),
        [['call-log.sync', { record: { callId: 'c1' } }]])
})

test('reportChat report building strips secrets and validates', () => {
    const jid = readReportedJid('123:4@s.whatsapp.net')
    assert.equal(jid, '123@s.whatsapp.net')
    const report = buildChatReport({
        jid,
        messages: [{
            key: { id: 'M1', remoteJid: jid, fromMe: false },
            messageTimestamp: 1700000000,
            message: { conversation: 'spam', messageContextInfo: { messageSecret: Buffer.alloc(32) } }
        }]
    })
    assert.equal(report.attrs.spam_flow, 'account_info_report')
    assert.equal(report.content[0].attrs.type, 'text')
    assert.equal(report.content[0].content[0].attrs.local_message_type, '8')
    assert.throws(() => buildChatReport({ jid, messages: [{ key: { id: 'M2', remoteJid: jid, fromMe: true }, messageTimestamp: 1, message: { conversation: 'x' } }] }), /own messages/)
    assert.throws(() => readReportedJid('123@newsletter'), /Only people and groups/)
})

test('account disclosures parsed', () => {
    const reply = { tag: 'iq', attrs: {}, content: [
        { tag: 'notice', attrs: { id: 'tos', type: 'tos', stage: '2', version: '3', t: '1700000000' } },
        { tag: 'notice', attrs: {} }
    ] }
    assert.deepEqual(parseAccountDisclosures(reply), [{ id: 'tos', type: 'tos', stage: 2, version: '3', timestamp: 1700000000 }])
})
