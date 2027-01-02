const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')

test('paid/AI labels: single definition in newsletter.js, not overwritten by mex-features', () => {
    const { makeMexFeatures } = require('../lib/Socket/mex-features')
    const features = makeMexFeatures({ query: async () => ({}), generateMessageTag: () => '1' })
    assert.strictEqual(features.newsletterLabelPaidPartnership, undefined)
    assert.strictEqual(features.newsletterLabelAiContent, undefined)
    // star/domain only exist in mex-features and stay
    assert.strictEqual(typeof features.newsletterStarIncrement, 'function')
    assert.strictEqual(typeof features.newsletterDomainPreviewability, 'function')

    const nl = fs.readFileSync(__dirname + '/../lib/Socket/newsletter.js', 'utf8')
    assert.ok(nl.includes('newsletterLabelPaidPartnership: async (jid, serverId, messageType'))
    assert.ok(nl.includes('message_type: assertEnumToken(messageType'))
    assert.ok(nl.includes('PAID_PARTNERSHIP_LABEL'))

    const types = fs.readFileSync(__dirname + '/../index.d.ts', 'utf8')
    assert.ok(types.includes('newsletterLabelPaidPartnership(jid: string, serverId: string | number, messageType?: string)'))
    assert.ok(types.includes('newsletterLabelAiContent(jid: string, serverId: string | number, messageType?: string)'))
})
