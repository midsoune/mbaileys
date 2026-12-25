"use strict"
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseQuickReplies } = require('../quick-replies')

const mutations = [
    { index: ['quick_reply', '1'], operation: 'SET', action: { quickReplyAction: { shortcut: 'hello', message: 'Hi!', keywords: ['hi'], count: 3 } } },
    { index: ['quick_reply', '2'], operation: 'SET', action: { quickReplyAction: { shortcut: 'gone', message: 'x', deleted: true } } },
    { index: ['archive', 'x@s.whatsapp.net'], operation: 'SET', action: { archiveChatAction: {} } },
    { index: ['quick_reply', '3'], operation: 'REMOVE', action: { quickReplyAction: { shortcut: 'rm', message: 'y' } } }
]

test('getQuickReplies parsing excludes deleted by default', () => {
    assert.deepEqual(parseQuickReplies(mutations), [
        { shortcut: 'hello', message: 'Hi!', timestamp: '1', keywords: ['hi'], count: 3, associatedLabelIds: [], deleted: false }
    ])
})

test('includeDeleted keeps deleted flag', () => {
    const all = parseQuickReplies(mutations, { includeDeleted: true })
    assert.equal(all.length, 3)
    assert.equal(all[1].deleted, true)
    assert.equal(all[2].deleted, true)
})
