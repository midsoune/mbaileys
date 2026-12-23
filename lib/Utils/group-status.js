"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")

/**
 * Most targets WA accepts in one status `<mentioned_users>` list
 * (WASmaxStatusPublishPostBroadcastStatusRPC, `REPEATED_CHILD(..., 1, 5)`)
 */
const MAX_STATUS_MENTIONS = 5

/**
 * Content that refers to another message instead of being a post. WA Web sends these to a group
 * status as plain group messages with `<meta is_group_status="true">` (WAWebAddonSendProcess), so
 * they are never wrapped in `groupStatusMessageV2`.
 */
const UNWRAPPED_GROUP_STATUS_KEYS = new Set([
    'reactionMessage',
    'encReactionMessage',
    'protocolMessage',
    'pollUpdateMessage',
    'encCommentMessage',
    'commentMessage',
    'encEventResponseMessage',
    'secretEncryptedMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'senderKeyDistributionMessage',
    'groupStatusMessageV2',
    'groupStatusMessage'
])

/** Keys whose value is a `FutureProofMessage` wrapping the real content (view once, document with caption, ...) */
const FUTURE_PROOF_KEYS = new Set([
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'limitSharingMessage'
])

/**
 * True when the message is an addon or protocol message that must not be wrapped as a group status
 * post. Looks inside future-proof wrappers, so `ephemeralMessage { protocolMessage }` counts as an addon.
 */
const isGroupStatusAddon = (message) => Object.keys(message).some(key => {
    const content = message[key]
    if (!content) {
        return false
    }
    if (UNWRAPPED_GROUP_STATUS_KEYS.has(key)) {
        return true
    }
    const inner = FUTURE_PROOF_KEYS.has(key) ? content.message : undefined
    return !!inner && isGroupStatusAddon(inner)
})

/**
 * Copy `message` with `contextInfo.isGroupStatus` set on its first content, looking through
 * future-proof wrappers such as `viewOnceMessage`. The caller's objects are not modified.
 */
const markGroupStatusContent = (message) => {
    for (const key of Object.keys(message)) {
        const content = message[key]
        if (key === 'conversation' || !content || typeof content !== 'object') {
            continue
        }
        if (FUTURE_PROOF_KEYS.has(key)) {
            const wrapper = content
            if (wrapper.message) {
                return { ...message, [key]: { ...wrapper, message: markGroupStatusContent(wrapper.message) } }
            }
            continue
        }
        const withContext = content
        return {
            ...message,
            [key]: { ...withContext, contextInfo: { ...(withContext.contextInfo || {}), isGroupStatus: true } }
        }
    }
    return message
}

/**
 * Wrap content as a group status post: `Message.groupStatusMessageV2 { message }`
 * (WAE2E field 103, unwrapped by WAWebE2EProtoParser). `messageContextInfo` stays on the outer
 * message, as WA Web does for `deviceSentMessage`. The inner content's `contextInfo.isGroupStatus`
 * (ContextInfo field 66) is set when the content carries a context info.
 *
 * Addons and protocol messages are returned unchanged.
 */
const wrapGroupStatusMessage = (message) => {
    if (isGroupStatusAddon(message)) {
        return message
    }
    const { messageContextInfo, ...rest } = message
    let inner = rest
    if (typeof inner.conversation === 'string') {
        inner.extendedTextMessage = { text: inner.conversation }
        delete inner.conversation
    }
    inner = markGroupStatusContent(inner)
    return {
        groupStatusMessageV2: { message: inner },
        ...(messageContextInfo ? { messageContextInfo } : {})
    }
}

/** True when the proto carries a group status post wrapper */
const hasGroupStatusWrapper = (message) => !!message?.groupStatusMessageV2?.message || !!message?.groupStatusMessage?.message

/**
 * True when the stanza itself marks a group status: a `<status>` stanza from a group
 * (WAWebCommsHandleMessagingStanza) or `<meta is_group_status="true">` (WAWebHandleMsgParser).
 * WA Web uses this stanza-level flag to pick the `status` delivery receipt class.
 */
const isGroupStatusStanza = (node) => {
    if (!WABinary_1.isJidGroup(node.attrs.from)) {
        return false
    }
    return node.tag === 'status' || WABinary_1.getBinaryNodeChild(node, 'meta')?.attrs.is_group_status === 'true'
}

/** True for a group status post, or for an addon that arrived flagged as a group status */
const isGroupStatusMessage = (msg) => msg.isGroupStatus === true || hasGroupStatusWrapper(msg.message)

/**
 * Build the notice sent to a target mentioned in a personal status. Groups get
 * `groupStatusMentionMessage` (WAE2E field 92), users `statusMentionMessage` (field 87), both
 * wrapping `protocolMessage { key, type: STATUS_MENTION_MESSAGE }`.
 */
const generateStatusMentionMessage = (statusKey, target) => {
    if (!statusKey.id) {
        throw new boom_1.Boom('Status mention needs the status message ID', { statusCode: 400 })
    }
    const inner = {
        message: {
            protocolMessage: {
                key: { remoteJid: statusKey.remoteJid, fromMe: statusKey.fromMe, id: statusKey.id },
                type: WAProto_1.proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE
            }
        }
    }
    return WABinary_1.isJidGroup(target) ? { groupStatusMentionMessage: inner } : { statusMentionMessage: inner }
}

/** `<meta>` attributes for a status mention notice (WASmaxMessageDeliverRegularRPC, WASmaxMessagePublishIndividualRPC) */
const getStatusMentionMetaAttrs = (target) => WABinary_1.isJidGroup(target) ? { is_group_status_mention: 'true' } : { is_status_mention: 'true' }

/**
 * Read a status mention notice. Returns the mentioned status ID and whether the notice
 * points a group at the status, or undefined when the message is not a mention notice.
 */
const getStatusMention = (message) => {
    const group = message?.groupStatusMentionMessage?.message?.protocolMessage
    const user = message?.statusMentionMessage?.message?.protocolMessage
    const protocol = group || user
    if (protocol?.type !== WAProto_1.proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE) {
        return undefined
    }
    return { statusId: protocol.key?.id ?? undefined, statusKey: protocol.key ?? undefined, isGroupMention: !!group }
}

module.exports = {
    MAX_STATUS_MENTIONS,
    isGroupStatusAddon,
    wrapGroupStatusMessage,
    hasGroupStatusWrapper,
    isGroupStatusStanza,
    isGroupStatusMessage,
    generateStatusMentionMessage,
    getStatusMentionMetaAttrs,
    getStatusMention
}
