"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const crypto = require("crypto")

// some extra useful utilities
const childrenIndexCache = new WeakMap()
const getBinaryNodeChildren = (node, childTag) => {
    if (!Array.isArray(node?.content)) {
        return []
    }
    let cached = childrenIndexCache.get(node)
    if (!cached || cached.content !== node.content || cached.length !== node.content.length) {
        const index = new Map()
        for (const item of node.content) {
            if (!item?.tag) continue
            const list = index.get(item.tag)
            if (list) list.push(item)
            else index.set(item.tag, [item])
        }
        cached = { content: node.content, length: node.content.length, index }
        childrenIndexCache.set(node, cached)
    }
    return cached.index.get(childTag) || []
}

const getAllBinaryNodeChildren = (node) => {
    if (Array.isArray(node?.content)) {
        return node.content
    }
    return []
}

const getBinaryNodeChild = (node, childTag) => {
    if (Array.isArray(node?.content)) {
        return node?.content.find(item => item.tag === childTag)
    }
}

const getBinaryNodeChildBuffer = (node, childTag) => {
    const child = getBinaryNodeChild(node, childTag)?.content
    if (Buffer.isBuffer(child) || child instanceof Uint8Array) {
        return child
    }
}

const getBinaryNodeChildString = (node, childTag) => {
    const child = getBinaryNodeChild(node, childTag)?.content
    if (Buffer.isBuffer(child) || child instanceof Uint8Array) {
        return Buffer.from(child).toString('utf-8')
    }
    else if (typeof child === 'string') {
        return child
    }
}

const getBinaryNodeChildUInt = (node, childTag, length) => {
    const buff = getBinaryNodeChildBuffer(node, childTag)
    if (buff) {
        return bufferToUInt(buff, length)
    }
}

const assertNodeErrorFree = (node) => {
    const errNode = getBinaryNodeChild(node, 'error')
    if (errNode) {
        const code = +(errNode.attrs?.code)
        throw new boom_1.Boom(errNode.attrs?.text || 'Unknown error', { data: Number.isNaN(code) ? undefined : code })
    }
}

const reduceBinaryNodeToDictionary = (node, tag) => {
    const nodes = getBinaryNodeChildren(node, tag)
    const dict = nodes.reduce((dict, { attrs }) => {
        const key = attrs?.name || attrs?.config_code
        if (key && key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
            dict[key] = attrs.value || attrs.config_value
        }
        return dict
    }, {})
    return dict
}

const getBinaryNodeMessages = (node) => {
    const msgs = []
    if (Array.isArray(node?.content)) {
        for (const item of node.content) {
            if (item?.tag === 'message' && item.content) {
                msgs.push(WAProto_1.proto.WebMessageInfo.decode(item.content).toJSON())
            }
        }
    }
    return msgs
}

const getBinaryFilteredButtons = (nodeContent) => {
	if (!Array.isArray(nodeContent)) return false

    return nodeContent.some(a =>
        ['native_flow'].includes(a?.content?.[0]?.content?.[0]?.tag) ||
        ['interactive', 'buttons', 'list'].includes(a?.content?.[0]?.tag) ||
        ['hsm', 'biz'].includes(a?.tag)
    )
}

const getBinaryFilteredBizBot = (nodeContent) => {
    if (!Array.isArray(nodeContent)) return false 

    return nodeContent.some(b => 
        ['bot'].includes(b?.tag) && b?.attrs?.biz_bot === '1'
    ) 
}

function bufferToUInt(e, t) {
    if (!e?.length) {
        return 0
    }
    const length = Math.min(t ?? e.length, e.length)
    let a = 0
    for (let i = 0; i < length; i++) {
        a = 256 * a + e[i]
    }
    return a
}
const tabs = (n) => '\t'.repeat(n)
function binaryNodeToString(node, i = 0) {
    if (i > 50) {
        return tabs(i) + '...'
    }
    if (!node) {
        return node
    }
    if (typeof node === 'string') {
        return tabs(i) + node
    }
    if (node instanceof Uint8Array) {
        return tabs(i) + Buffer.from(node).toString('hex')
    }
    if (Array.isArray(node)) {
        return node.map((x) => tabs(i + 1) + binaryNodeToString(x, i + 1)).join('\n')
    }
    const children = binaryNodeToString(node.content, i + 1)
    const tag = `<${node.tag} ${Object.entries(node.attrs || {})
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}='${v}'`)
        .join(' ')}`
    const content = children ? `>\n${children}\n${tabs(i)}</${node.tag}>` : '/>'
    return tag + content
}

const FLOWS_MAP = {
    mpm: true,
    cta_catalog: true,
    send_location: true,
    call_permission_request: true,
    wa_payment_transaction_details: true,
    automated_greeting_message_view_catalog: true,
    form_message: true,
    galaxy_message: true,
    payment_key_info: true,
    // #3431: Android drops these payment flows under the name mixed
    payment_reminder: true,
    payment_status: true,
    payment_method: true
};
const DECISION_SOURCE_CONTENT = [
    {
        tag: 'decision_source',
        attrs: { value: 'df' }
    }
];
const NATIVE_FLOW_ATTRIBUTE = { type: 'native_flow', v: '1' };
const MIXED_NATIVE_FLOW = {
    tag: 'interactive',
    attrs: NATIVE_FLOW_ATTRIBUTE,
    content: [
        {
            tag: 'native_flow',
            attrs: { v: '9', name: 'mixed' }
        }
    ]
};
const getBizBinaryNode = (message) => {
    message = message || {};
    const flowMsgs = [
        message.interactiveMessage?.nativeFlowMessage,
        ...(message.interactiveMessage?.carouselMessage?.cards || []).map(card => card?.nativeFlowMessage),
        message.templateMessage?.interactiveMessageTemplate?.nativeFlowMessage
    ].filter(Boolean);
    const flowMsg = flowMsgs[0];
    const buttonNames = flowMsgs.flatMap(flow => (flow.buttons || []).map(button => button?.name)).filter(Boolean);
    const firstButtonName = buttonNames.find(name => name === 'review_and_pay' || name === 'payment_info' || FLOWS_MAP[name])
        || buttonNames[0];
    const qualityContent = {
        tag: 'quality_control',
        attrs: {
            decision_id: crypto.randomBytes(20).toString('hex'),
            source_type: 'third_party'
        },
        content: DECISION_SOURCE_CONTENT
    };
    const bizAttributes = {
        actual_actors: '2',
        host_storage: '2',
        privacy_mode_ts: `${Date.now() / 1_000 | 0}`
    };
    if (firstButtonName === 'review_and_pay' || firstButtonName === 'payment_info') {
        bizAttributes.native_flow_name = firstButtonName === 'review_and_pay' ?
            'order_details' :
            firstButtonName;
        return {
            tag: 'biz',
            attrs: bizAttributes,
            content: [qualityContent]
        };
    }
    if (firstButtonName && FLOWS_MAP[firstButtonName]) {
        // form_message/payment_key_info: bare biz like mixed (live test:
        // bizAttributes + quality_control showed the (i) badge beside Submit).
        // galaxy_message: bare too, matching getBizNodeForMessage's node
        // (v:'2', no hosted attrs) instead of falling through to mixed v9.
        const bareFlow = ['form_message', 'payment_key_info', 'galaxy_message', 'payment_reminder', 'payment_status', 'payment_method'].includes(firstButtonName);
        return {
            tag: 'biz',
            attrs: bareFlow ? {} : bizAttributes,
            content: [
                {
                    tag: 'interactive',
                    attrs: NATIVE_FLOW_ATTRIBUTE,
                    content: [
                        {
                            tag: 'native_flow',
                            attrs: bareFlow && firstButtonName !== 'galaxy_message' ? { name: firstButtonName } : { v: '2', name: firstButtonName }
                        }
                    ]
                },
                ...(bareFlow ? [] : [qualityContent])
            ]
        };
    }
    if (flowMsg || message.buttonsMessage || message.templateMessage) {
        // Bare biz node (live-tested H30): bizAttributes + quality_control
        // made WhatsApp show an (i) info badge beside the buttons.
        return {
            tag: 'biz',
            attrs: {},
            content: [MIXED_NATIVE_FLOW]
        };
    }
    if (message.listMessage) {
        // #3241: every list rides product_list v2 with no hosted-business
        // attrs (actual_actors/host_storage/quality_control showed a
        // Meta-hosted notice; single_select type is dropped / 405s).
        return {
            tag: 'biz',
            attrs: {},
            content: [
                { tag: 'list', attrs: { v: '2', type: 'product_list' } }
            ]
        };
    }
    return {
        tag: 'biz',
        attrs: bizAttributes,
        content: [qualityContent]
    };
};

module.exports = {
  getBinaryNodeChildren, 
  getAllBinaryNodeChildren, 
  getBinaryNodeChild, 
  getBinaryNodeChildBuffer, 
  getBinaryNodeChildString, 
  getBinaryNodeChildUInt, 
  assertNodeErrorFree, 
  reduceBinaryNodeToDictionary, 
  getBinaryNodeMessages, 
  getBinaryFilteredButtons, 
  getBinaryFilteredBizBot, 
  binaryNodeToString,
  getBizBinaryNode
}