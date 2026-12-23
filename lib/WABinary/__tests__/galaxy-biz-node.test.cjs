const assert = require('assert')
const { getBizBinaryNode } = require('../generic-utils')

const msg = name => ({
    interactiveMessage: { nativeFlowMessage: { buttons: [{ name, buttonParamsJson: '{}' }] } }
})
const flowAttrs = node => node.content[0].content[0].attrs

// galaxy_message: named flow v2, bare biz (no hosted attrs/quality_control),
// matching getBizNodeForMessage — not the mixed v9 fallback.
const galaxy = getBizBinaryNode(msg('galaxy_message'))
assert.deepStrictEqual(galaxy.attrs, {})
assert.strictEqual(galaxy.content.length, 1)
assert.deepStrictEqual(flowAttrs(galaxy), { v: '2', name: 'galaxy_message' })

// Regression: unknown button still falls through to mixed v9 bare biz.
const mixed = getBizBinaryNode(msg('quick_reply'))
assert.deepStrictEqual(mixed.attrs, {})
assert.deepStrictEqual(flowAttrs(mixed), { v: '9', name: 'mixed' })

// Regression: form_message keeps its no-v bare shape.
const form = getBizBinaryNode(msg('form_message'))
assert.deepStrictEqual(form.attrs, {})
assert.deepStrictEqual(flowAttrs(form), { name: 'form_message' })

console.log('galaxy-biz-node ok')
