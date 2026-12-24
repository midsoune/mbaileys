"use strict"
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { parseBusinessFeaturesNode, parseOptOutListNode } = require('../../Utils/business')

test('parseBusinessFeaturesNode reads live w:biz features shape', () => {
    const result = parseBusinessFeaturesNode({
        tag: 'iq', attrs: { type: 'result' },
        content: [
            { tag: 'marketing_messages', attrs: { status: 'SUCCESS' } },
            { tag: 'bb_pro', attrs: { status: 'NOT_ELIGIBLE' } }
        ]
    })
    assert.equal(result.marketingMessages.status, 'SUCCESS')
    assert.equal(result.marketingMessages.eligible, true)
    assert.equal(result.bbPro.status, 'NOT_ELIGIBLE')
    assert.equal(result.bbPro.eligible, false)
})

test('parseOptOutListNode reads empty and populated lists', () => {
    assert.deepEqual(
        parseOptOutListNode({ tag: 'iq', content: [{ tag: 'list', attrs: { dhash: '123' } }] }),
        { dhash: '123', list: [], items: [] })
    const result = parseOptOutListNode({
        tag: 'iq',
        content: [{ tag: 'list', attrs: { dhash: '456' }, content: [
            { tag: 'item', attrs: { jid: '212600000000@s.whatsapp.net' } },
            { tag: 'item', attrs: { jid: '123@lid', t: '1700000000' } }
        ] }]
    })
    assert.equal(result.dhash, '456')
    assert.deepEqual(result.list, ['212600000000@s.whatsapp.net', '123@lid'])
    assert.equal(result.items[1].t, '1700000000')
})
