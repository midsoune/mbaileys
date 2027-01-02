"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")
const { extractMessageContent, normalizeMessageContent } = require("./messages")
const { toNumber } = require("./generics")

const MAX_REPORTED_MESSAGES = 210
const REPORTED_CONTENT = {
    conversation: 8, extendedTextMessage: 8, audioMessage: 1, buttonsMessage: 8,
    buttonsResponseMessage: 6, documentMessage: 13, eventMessage: 15, imageMessage: 23,
    interactiveMessage: 24, listMessage: 27, listResponseMessage: 28, locationMessage: 29,
    liveLocationMessage: 29, pollCreationMessage: 42, pollCreationMessageV2: 42,
    pollCreationMessageV3: 42, pollCreationMessageV5: 42, pollCreationMessageV6: 42,
    ptvMessage: 48, stickerMessage: 56, stickerPackMessage: 57, contactMessage: 60, videoMessage: 61
}
const MEDIA_TYPES = {
    imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio', documentMessage: 'document',
    stickerMessage: 'sticker', stickerPackMessage: 'sticker_pack', locationMessage: 'location',
    liveLocationMessage: 'livelocation', contactMessage: 'vcard', ptvMessage: 'ptv',
    listMessage: 'list', listResponseMessage: 'list_response', buttonsResponseMessage: 'buttons_response'
}
const getReportedField = (content) => Object.keys(REPORTED_CONTENT).find(field => content?.[field])
const getLocalMessageType = (content) => {
    const field = getReportedField(content)
    if (content.audioMessage?.ptt) return 47
    if (content.interactiveMessage?.nativeFlowMessage) return 31
    return field && REPORTED_CONTENT[field]
}
const REPORTED_CONTEXT = new Set(['isForwarded','forwardingScore','mentionedJid','groupMentions','externalAdReply','forwardedNewsletterMessageInfo'])
const SECRETS = new Set(['messageContextInfo','messageSecret','encKey','quotedMessage'])
const withoutSecrets = (value) => {
    if (Array.isArray(value)) return value.map(withoutSecrets)
    if (!value || typeof value !== 'object' || value instanceof Uint8Array || ('low' in value && 'high' in value)) return value
    return Object.fromEntries(Object.entries(value).filter(([field]) => !SECRETS.has(field)).map(([field, inner]) => {
        if (field !== 'contextInfo' || !inner) return [field, withoutSecrets(inner)]
        return [field, Object.fromEntries(Object.entries(inner).filter(([name]) => REPORTED_CONTEXT.has(name)))]
    }))
}
const withoutPaymentDetails = (button) => {
    const { nativeFlowInfo } = button
    if (!nativeFlowInfo) return button
    let params = {}
    try {
        const parsed = JSON.parse(nativeFlowInfo.paramsJson || '{}')
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = { ...parsed }
    } catch {}
    delete params.reference_id
    delete params.total_amount
    return { ...button, nativeFlowInfo: { ...nativeFlowInfo, paramsJson: JSON.stringify(params) } }
}
const getReportedContent = (message) => {
    const flat = normalizeMessageContent(message)
    const field = getReportedField(flat)
    if (!flat || !field) return undefined
    const content = withoutSecrets({ [field]: flat[field] })
    if (content.buttonsMessage?.buttons) content.buttonsMessage.buttons = content.buttonsMessage.buttons.map(withoutPaymentDetails)
    return content
}
const badRequest = (message) => new boom_1.Boom(message, { statusCode: 400 })
const readReportedJid = (jid) => {
    const reported = WABinary_1.jidNormalizedUser(jid)
    if (!WABinary_1.isJidGroup(reported) && !WABinary_1.isPnUser(reported) && !WABinary_1.isLidUser(reported)) {
        throw badRequest(`Only people and groups can be reported: ${jid}`)
    }
    return reported
}
const buildReportedMessage = ({ key, message, messageTimestamp }, jid) => {
    const isGroup = !!WABinary_1.isJidGroup(jid)
    const { id, fromMe, remoteJid, remoteJidAlt } = key || {}
    const inChat = [remoteJid, remoteJidAlt].some(chat => WABinary_1.jidNormalizedUser(chat || undefined) === jid)
    if (!id || !inChat) throw badRequest('A reported message must be from the reported chat')
    if (fromMe) throw badRequest('Your own messages cannot be reported')
    const timestamp = toNumber(messageTimestamp)
    const participant = WABinary_1.jidNormalizedUser(key.participant || undefined)
    if (!timestamp) throw badRequest(`Message ${id} has no timestamp`)
    if (isGroup && !participant) throw badRequest(`Message ${id} has no participant`)
    const content = getReportedContent(message)
    const visible = extractMessageContent(content)
    const localType = visible && getLocalMessageType(visible)
    if (!content || !visible || localType === undefined) throw badRequest(`Message ${id} has no content that can be reported`)
    const field = getReportedField(visible)
    const isPoll = field?.startsWith('pollCreationMessage')
    const type = field === 'conversation' || field === 'extendedTextMessage' ? 'text' : isPoll ? 'poll' : 'media'
    let mediatype = MEDIA_TYPES[field]
    if (field === 'audioMessage' && visible.audioMessage?.ptt) mediatype = 'ptt'
    if (field === 'videoMessage' && visible.videoMessage?.gifPlayback) mediatype = 'gif'
    const children = [{
        tag: 'raw',
        attrs: { v: '2', ...(mediatype && { mediatype }), local_message_type: localType.toString() },
        content: WAProto_1.proto.Message.encode(content).finish()
    }]
    if (isPoll) {
        const poll = visible[field]
        children.push({ tag: 'meta', attrs: { polltype: 'creation', contenttype: poll?.pollContentType === 1 ? 'image' : 'text' } })
    }
    return {
        tag: 'message',
        attrs: {
            from: jid,
            ...(isGroup && { participant, participant_type: 'original_sender' }),
            t: timestamp.toString(), id, type,
            ...(message?.editedMessage && { edit: '1' })
        },
        content: children
    }
}
const buildChatReport = ({ jid, messages, subject }) => {
    if (!Array.isArray(messages)) throw badRequest('reportChat requires messages array')
    if (messages.length > MAX_REPORTED_MESSAGES) throw badRequest(`A report takes up to ${MAX_REPORTED_MESSAGES} messages`)
    const isGroup = !!WABinary_1.isJidGroup(jid)
    return {
        tag: 'spam_list',
        attrs: { spam_flow: isGroup ? 'group_info_report' : 'account_info_report', jid, ...(isGroup && subject !== undefined && { subject }) },
        content: messages.map(message => buildReportedMessage(message, jid))
    }
}
module.exports = { MAX_REPORTED_MESSAGES, readReportedJid, buildChatReport }
