"use strict"
// #3031: CJS port of upstream baileys 7.2.0 lib/Utils/interactive-messages.js.
// Upstream imports { proto } from 'protococktail'; this fork uses its own
// WAProto (../../WAProto), whose enums cover everything used here
// (ButtonsMessage.HeaderType, ListMessage.ListType, CarouselCardType).
// Upstream imports { Boom } from '@hapi/boom'; same package here.
// NOTE: this file is named interactive-messages (plural). The fork already
// has Utils/interactive-message.js (singular, PR #118 cta_copy work) and
// Utils/native-flow.js / Utils/templates.js; those stay untouched and this
// file does not replace them. It adds the upstream `interactive` /
// `replyButtons` / `list` / `nativeFlowResponse` content API
// plus getInteractiveResponse / getBizNodeForMessage.

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")

// ./messages requires this file, so normalizeCopyCode (exported from
// ./messages, the single implementation) cannot be imported at the top level
// — it would read a half-loaded module. It is resolved lazily at call time,
// when ./messages is fully loaded.
const getNormalizeCopyCode = () => require("./messages").normalizeCopyCode

const normalizeCopyCode = (copyCode) => getNormalizeCopyCode()(copyCode)

/** Parse cta_copy params, normalize copy_code, re-stringify (Boom 400 on bad input) */
const normalizeCopyButtonParams = (params) => {
    let parsed
    try {
        parsed = typeof params === 'string' ? JSON.parse(params) : params
    }
    catch {
        throw new boom_1.Boom('cta_copy buttonParamsJson must be valid JSON', { statusCode: 400 })
    }
    if (!parsed || typeof parsed !== 'object') {
        throw new boom_1.Boom('cta_copy button requires a buttonParamsJson object with copy_code', { statusCode: 400 })
    }
    return JSON.stringify({ ...parsed, copy_code: normalizeCopyCode(parsed.copy_code) })
}

/**
 * Native flow name for a button name, as WA Web maps it
 * (WAWebBizTemplateAndInteractiveMessagesUtils.getNativeFlowNameByButtonName).
 */
const BUTTON_NAME_TO_NATIVE_FLOW = {
    offer_payment_account: 'offer_payment_account',
    review_and_pay: 'order_details',
    payment_info: 'payment_info',
    br_payment_state: 'br_payment_state',
    review_order: 'order_status',
    order_status: 'order_status',
    payment_status: 'payment_status',
    payment_method: 'payment_method',
    open_webview: 'message_with_link',
    message_with_link_status: 'message_with_link_status',
    cta_url: 'cta_url',
    cta_call: 'cta_call',
    // no quick_reply: it falls through to mixed (v9), per WA Web
    catalog_message: 'catalog_message',
    cta_catalog: 'cta_catalog',
    cta_copy: 'cta_copy',
    galaxy_message: 'galaxy_message',
    payment_reminder: 'payment_reminder',
    booking_confirmation: 'booking_confirmation',
    booking_status: 'booking_confirmation',
    call_permission_request: 'call_permission_request',
    payment_request: 'payment_request',
    api_signup: 'api_signup',
    inapp_signup: 'inapp_signup',
    cta_app: 'cta_app',
    form_message: 'form_message'
}
/** The `<biz>` flow name that accepts any button set on the receiving side */
const MIXED_NATIVE_FLOW = 'mixed'
const MAX_QUICK_REPLY_BUTTONS = 10
const MAX_CTA_BUTTONS = 3

/** Builds the proto of one native flow button */
const buildNativeFlowButton = (button) => {
    if (!('type' in button)) {
        if (button.name === 'send_location') {
            throw new boom_1.Boom('send_location buttons are removed: they do not render on phone or web', { statusCode: 400 })
        }
        if (button.name === 'cta_copy') {
            return {
                name: button.name,
                buttonParamsJson: normalizeCopyButtonParams(button.buttonParamsJson ?? button.params)
            }
        }
        return {
            name: button.name,
            buttonParamsJson: button.buttonParamsJson ?? JSON.stringify(button.params ?? {})
        }
    }
    switch (button.type) {
        case 'quick_reply':
            return { name: 'quick_reply', buttonParamsJson: JSON.stringify({ display_text: button.text, id: button.id }) }
        case 'cta_url':
            return {
                name: 'cta_url',
                buttonParamsJson: JSON.stringify({
                    display_text: button.text,
                    url: button.url,
                    ...(button.merchantUrl ? { merchant_url: button.merchantUrl } : {})
                })
            }
        case 'cta_call':
            return {
                name: 'cta_call',
                buttonParamsJson: JSON.stringify({ display_text: button.text, phone_number: button.phoneNumber })
            }
        case 'cta_copy':
            return {
                name: 'cta_copy',
                buttonParamsJson: JSON.stringify({
                    display_text: button.text || 'Copy Code',
                    copy_code: normalizeCopyCode(button.code)
                })
            }
        case 'single_select':
            if (!button.sections.some(section => section.rows.length)) {
                throw new boom_1.Boom('single_select needs at least one row', { statusCode: 400 })
            }
            return {
                name: 'single_select',
                buttonParamsJson: JSON.stringify({
                    title: button.title,
                    sections: button.sections.map(section => ({
                        title: section.title,
                        ...(section.highlightLabel ? { highlight_label: section.highlightLabel } : {}),
                        rows: section.rows.map(row => ({
                            header: row.header ?? '',
                            title: row.title,
                            description: row.description ?? '',
                            id: row.id
                        }))
                    }))
                })
            }
        default:
            throw new boom_1.Boom(`unsupported native flow button type: ${button.type}`, { statusCode: 400 })
    }
}

/**
 * Logs when buttons break the grouping WhatsApp requires: quick replies only (up to 10) or
 * call-to-action buttons only (up to 3). WA Web does not render a message that breaks it
 * (WAWebBizTemplateAndInteractiveMessagesUtils.buttonsViolateButtonImprovementsConstraints).
 */
const checkNativeFlowButtonGrouping = (buttons, logger) => {
    const first = buttons[0]
    if (!first) {
        return
    }
    const firstIsQuickReply = first.name === 'quick_reply'
    const max = firstIsQuickReply ? MAX_QUICK_REPLY_BUTTONS : MAX_CTA_BUTTONS
    const mixed = buttons.some(b => (b.name === 'quick_reply') !== firstIsQuickReply)
    if (mixed || buttons.length > max) {
        logger?.warn({ count: buttons.length, max, mixed }, 'native flow buttons break WhatsApp grouping rules; recipients may not see this message')
    }
}

const buildInteractiveHeader = async (header, prepareMedia) => {
    const media = [header.image, header.video, header.document, header.location].filter(m => m !== undefined)
    if (media.length > 1) {
        throw new boom_1.Boom('An interactive header can carry only one of image, video, document or location', {
            statusCode: 400
        })
    }
    const result = {
        title: header.title,
        subtitle: header.subtitle,
        hasMediaAttachment: media.length === 1
    }
    if (header.image) {
        result.imageMessage = (await prepareMedia({ image: header.image })).imageMessage
    }
    else if (header.video) {
        result.videoMessage = (await prepareMedia({ video: header.video })).videoMessage
    }
    else if (header.document) {
        if (!header.mimetype) {
            throw new boom_1.Boom('A document header needs a mimetype', { statusCode: 400 })
        }
        result.documentMessage = (await prepareMedia({ document: header.document, mimetype: header.mimetype, fileName: header.fileName })).documentMessage
    }
    else if (header.location) {
        result.locationMessage = header.location
    }
    else if (header.jpegThumbnail) {
        result.jpegThumbnail = header.jpegThumbnail
    }
    return result
}

/** Builds an `interactiveMessage` the way WA Web expects to render it */
const buildInteractiveMessage = async (options, prepareMedia, logger) => {
    if (!!options.nativeFlow === !!options.carousel) {
        throw new boom_1.Boom('Set exactly one of interactive.nativeFlow or interactive.carousel', { statusCode: 400 })
    }
    const message = {}
    if (options.header) {
        message.header = await buildInteractiveHeader(options.header, prepareMedia)
    }
    if (options.body !== undefined) {
        message.body = { text: options.body }
    }
    if (options.footer !== undefined) {
        message.footer = { text: options.footer }
    }
    if (options.nativeFlow) {
        const buttons = options.nativeFlow.buttons.map(buildNativeFlowButton)
        checkNativeFlowButtonGrouping(buttons, logger)
        // An omitted or invalid messageParamsJson breaks client parsing the
        // same way an empty string did (PR #118): always emit valid JSON.
        const messageParamsJson = options.nativeFlow.messageParamsJson || '{}'
        try {
            JSON.parse(messageParamsJson)
        }
        catch {
            throw new boom_1.Boom('nativeFlow.messageParamsJson must be valid JSON', { statusCode: 400 })
        }
        message.nativeFlowMessage = {
            buttons,
            messageParamsJson,
            // WA Web shows a placeholder unless messageVersion is set and <= 1
            messageVersion: options.nativeFlow.messageVersion ?? 1
        }
    }
    else if (options.carousel) {
        const { cards } = options.carousel
        if (!cards.length) {
            throw new boom_1.Boom('A carousel needs at least one card', { statusCode: 400 })
        }
        message.carouselMessage = {
            cards: await Promise.all(cards.map(async (card) => {
                const header = await buildInteractiveHeader(card.header, prepareMedia)
                if (!header.imageMessage && !header.videoMessage) {
                    throw new boom_1.Boom('Each carousel card needs an image or video header', { statusCode: 400 })
                }
                const buttons = card.buttons.map(buildNativeFlowButton)
                checkNativeFlowButtonGrouping(buttons, logger)
                return {
                    header,
                    body: card.body !== undefined ? { text: card.body } : undefined,
                    footer: card.footer !== undefined ? { text: card.footer } : undefined,
                    nativeFlowMessage: { buttons, messageVersion: 1 }
                }
            })),
            carouselCardType: options.carousel.cardType,
            messageVersion: options.carousel.messageVersion ?? 1
        }
    }
    return message
}

const buildHeaderMedia = async (header, prepareMedia) => {
    const count = [header.image, header.video, header.document, header.location].filter(m => m !== undefined).length
    if (count > 1) {
        throw new boom_1.Boom('A header can carry only one of image, video, document or location', { statusCode: 400 })
    }
    if (header.image) {
        return { type: 'IMAGE', media: { imageMessage: (await prepareMedia({ image: header.image })).imageMessage } }
    }
    if (header.video) {
        return { type: 'VIDEO', media: { videoMessage: (await prepareMedia({ video: header.video })).videoMessage } }
    }
    if (header.document) {
        if (!header.mimetype) {
            throw new boom_1.Boom('A document header needs a mimetype', { statusCode: 400 })
        }
        const { documentMessage } = await prepareMedia({
            document: header.document,
            mimetype: header.mimetype,
            fileName: header.fileName
        })
        return { type: 'DOCUMENT', media: { documentMessage } }
    }
    if (header.location) {
        return { type: 'LOCATION', media: { locationMessage: header.location } }
    }
    return undefined
}

/** Builds a `buttonsMessage` with reply buttons */
const buildButtonsMessage = async (options, prepareMedia) => {
    const message = {
        contentText: options.body,
        footerText: options.footer,
        buttons: buildReplyButtons(options.buttons),
        // WA Web shows nothing for a buttons message whose headerType is UNKNOWN
        headerType: WAProto_1.proto.Message.ButtonsMessage.HeaderType.EMPTY
    }
    const header = options.header && (await buildHeaderMedia(options.header, prepareMedia))
    if (header) {
        Object.assign(message, header.media)
        message.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType[header.type]
    }
    else if (options.header?.title) {
        message.text = options.header.title
        message.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.TEXT
    }
    return message
}

/** Builds a single-select `listMessage` */
const buildListMessage = (options) => ({
    title: options.title,
    description: options.body,
    buttonText: options.buttonText,
    footerText: options.footer,
    listType: WAProto_1.proto.Message.ListMessage.ListType.SINGLE_SELECT,
    sections: buildListSections(options.sections)
})

/** Builds `buttonsMessage.buttons` from reply buttons */
const buildReplyButtons = (buttons) => {
    if (!buttons.length) {
        throw new boom_1.Boom('buttons must not be empty', { statusCode: 400 })
    }
    return buttons.map(button => 'text' in button && 'id' in button
        ? {
            buttonId: button.id,
            buttonText: { displayText: button.text },
            type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE
        }
        : { type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE, ...button })
}

/** Builds `listMessage.sections` from list sections */
const buildListSections = (sections) => {
    if (!sections.some(section => section.rows.length)) {
        throw new boom_1.Boom('A list needs at least one row', { statusCode: 400 })
    }
    return sections.map(section => ({
        title: section.title,
        rows: section.rows.map(row => 'id' in row
            ? { rowId: row.id, title: row.title, description: row.description }
            : { rowId: row.rowId, title: row.title, description: row.description })
    }))
}

/** Builds an `interactiveResponseMessage` answering a native flow */
const buildNativeFlowResponse = (options) => ({
    body: { text: options.body ?? '' },
    nativeFlowResponseMessage: {
        name: options.name,
        paramsJson: options.paramsJson ?? JSON.stringify(options.params ?? {}),
        version: options.version ?? 1
    }
})

/** Own keys only, so a button named like an Object.prototype member (`constructor`) maps to `mixed` */
const nativeFlowByButtonName = (name) => name && Object.prototype.hasOwnProperty.call(BUTTON_NAME_TO_NATIVE_FLOW, name)
    ? BUTTON_NAME_TO_NATIVE_FLOW[name]
    : MIXED_NATIVE_FLOW

/**
 * Native flow name WA Web derives from a message (WAWebE2EProtoUtils.getBizNativeFlowName):
 * the flow of the first native flow button, or `mixed` for an interactive message without buttons.
 * Buttons WA Web does not know (such as `single_select`) map to `mixed`, which receivers accept
 * for any button.
 */
const getNativeFlowName = (content) => {
    const interactive = content?.interactiveMessage
    const buttons = interactive?.nativeFlowMessage?.buttons
    if (buttons?.length) {
        return nativeFlowByButtonName(buttons[0].name)
    }
    const legacyButtons = content?.buttonsMessage?.buttons
    if (legacyButtons?.length === 1 && legacyButtons[0].nativeFlowInfo?.name) {
        return nativeFlowByButtonName(legacyButtons[0].nativeFlowInfo.name)
    }
    if (interactive && !interactive.shopStorefrontMessage) {
        return MIXED_NATIVE_FLOW
    }
    return undefined
}

const unwrap = (content) => {
    for (let i = 0; i < 5 && content; i++) {
        const inner = content.ephemeralMessage ||
            content.viewOnceMessage ||
            content.viewOnceMessageV2 ||
            content.viewOnceMessageV2Extension ||
            content.documentWithCaptionMessage ||
            content.deviceSentMessage
        if (!inner?.message) {
            break
        }
        content = inner.message
    }
    return content
}

/**
 * The `<biz>` child WhatsApp requires on an outgoing buttons, list or interactive message.
 * Receivers drop a list or buttons message without it, and ignore native flow buttons whose
 * flow name does not match it. Returns `undefined` for every other message.
 *
 * NOTE (fork): sendMessage/relayMessage already add the fork's own richer biz node
 * (WABinary.getBizBinaryNode via shouldIncludeBizBinaryNode in
 * Socket/messages-send.js) for every send, so this helper is exported for
 * callers that build the proto themselves and relay it directly, as the
 * upstream docs show. Do NOT also push its result in sendMessage: that
 * would replace the fork's biz node (quality_control + bizAttributes)
 * with this minimal one.
 */
const getBizNodeForMessage = (message) => {
    const content = unwrap(message)
    if (!content) {
        return undefined
    }
    const hostedBizNode = (child) => ({
        tag: 'biz',
        attrs: { actual_actors: '2', host_storage: '2', privacy_mode_ts: String(Math.floor(Date.now() / 1000)) },
        content: [child, { tag: 'quality_control', attrs: { source_type: 'third_party' } }]
    })
    if (content.listMessage) {
        return hostedBizNode({ tag: 'list', attrs: { type: 'product_list', v: '2' } })
    }
    const nativeFlowName = getNativeFlowName(content)
    if (nativeFlowName) {
        return {
            tag: 'biz',
            attrs: {},
            content: [
                {
                    tag: 'interactive',
                    attrs: { type: 'native_flow', v: '1' },
                    content: [{ tag: 'native_flow', attrs: { v: nativeFlowName === MIXED_NATIVE_FLOW ? '9' : '2', name: nativeFlowName } }]
                }
            ]
        }
    }
    if (content.buttonsMessage) {
        return hostedBizNode({
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: MIXED_NATIVE_FLOW } }]
        })
    }
    return undefined
}

const isWebMessageInfo = (value) => 'key' in value || 'message' in value

/**
 * Reads the choice a user made on buttons, a list, a template, a carousel or a native flow.
 * Accepts a full message from `messages.upsert` or its `message` content.
 * Returns `undefined` when the message is not such a reply.
 */
const getInteractiveResponse = (message) => {
    if (!message) {
        return undefined
    }
    const content = unwrap(isWebMessageInfo(message) ? message.message : message)
    if (!content) {
        return undefined
    }
    const quoted = (contextInfo) => ({
        quotedId: contextInfo?.stanzaId ?? undefined,
        quotedParticipant: contextInfo?.participant ?? undefined
    })
    if (content.buttonsResponseMessage) {
        const res = content.buttonsResponseMessage
        return {
            type: 'buttons',
            id: res.selectedButtonId ?? '',
            text: res.selectedDisplayText ?? '',
            ...quoted(res.contextInfo)
        }
    }
    if (content.templateButtonReplyMessage) {
        const res = content.templateButtonReplyMessage
        return {
            type: 'template',
            id: res.selectedId ?? '',
            text: res.selectedDisplayText ?? '',
            index: res.selectedIndex ?? 0,
            carouselCardIndex: res.selectedCarouselCardIndex ?? undefined,
            ...quoted(res.contextInfo)
        }
    }
    if (content.listResponseMessage) {
        const res = content.listResponseMessage
        return {
            type: 'list',
            id: res.singleSelectReply?.selectedRowId ?? '',
            title: res.title ?? '',
            description: res.description ?? undefined,
            ...quoted(res.contextInfo)
        }
    }
    if (content.interactiveResponseMessage) {
        const res = content.interactiveResponseMessage
        const flow = res.nativeFlowResponseMessage
        let params
        try {
            params = flow?.paramsJson ? JSON.parse(flow.paramsJson) : undefined
        }
        catch {
            params = undefined
        }
        const id = params && typeof params === 'object' && typeof params.id === 'string'
            ? params.id
            : undefined
        return {
            type: 'native_flow',
            name: flow?.name ?? '',
            version: flow?.version ?? undefined,
            paramsJson: flow?.paramsJson ?? undefined,
            params,
            id,
            text: res.body?.text ?? '',
            ...quoted(res.contextInfo)
        }
    }
    return undefined
}

/** Extract selectable options from an incoming business menu. Unsupported CTA/flow buttons are omitted. */
const getMenuOptions = (message) => {
    const content = unwrap(isWebMessageInfo(message) ? message.message : message)
    if (!content) return []
    const out = []
    for (const section of content.listMessage?.sections || []) {
        for (const row of section.rows || []) if (row.rowId) out.push({ kind:'list', id:row.rowId, label:row.title || '', description:row.description, section:section.title })
    }
    for (const [index, button] of (content.buttonsMessage?.buttons || []).entries()) {
        if (button.buttonId) out.push({ kind:'plain', id:button.buttonId, label:button.buttonText?.displayText || '', index })
    }
    const hydrated = content.templateMessage?.hydratedTemplate || content.templateMessage?.hydratedFourRowTemplate
    for (const [index, button] of (hydrated?.hydratedButtons || []).entries()) {
        const qr = button.quickReplyButton
        if (qr?.id) out.push({ kind:'template', id:qr.id, label:qr.displayText || '', index })
    }
    const cards = content.interactiveMessage?.carouselMessage?.cards || [content.interactiveMessage]
    for (const [carouselCardIndex, card] of cards.entries()) {
        for (const button of card?.nativeFlowMessage?.buttons || []) {
            let params
            try { params = JSON.parse(button.buttonParamsJson || '{}') } catch { continue }
            if (button.name === 'quick_reply' && params.id) {
                out.push({ kind:'quick_reply', id:params.id, label:params.display_text || '', carouselCardIndex })
            } else if (button.name === 'single_select') {
                for (const section of params.sections || []) for (const row of section.rows || []) {
                    if (row.id) out.push({ kind:'single_select', id:row.id, label:row.title || '', description:row.description, section:section.title, carouselCardIndex })
                }
            }
        }
    }
    return out
}

/** Build sendMessage arguments selecting an option by exact ID (preferred) or unique label. */
const buildMenuSelection = (message, selector) => {
    const options = getMenuOptions(message)
    const matches = options.filter(o => o.id === selector)
    const selected = matches.length ? matches : options.filter(o => o.label === selector)
    if (selected.length !== 1) throw new boom_1.Boom(selected.length ? `menu selector is ambiguous: ${selector}` : `menu option not found: ${selector}`, { statusCode:400 })
    const option = selected[0]
    const jid = message.key?.remoteJid
    if (!jid || !message.key?.id) throw new boom_1.Boom('menu message key with remoteJid and id is required', { statusCode:400 })
    let content
    if (option.kind === 'list') content = { listReply:{ title:option.label, description:option.description, rowId:option.id } }
    else if (option.kind === 'plain') content = { type:'plain', buttonReply:{ id:option.id, displayText:option.label } }
    else if (option.kind === 'template') content = { type:'template', buttonReply:{ id:option.id, displayText:option.label, index:option.index, carouselCardIndex:option.carouselCardIndex } }
    else content = { nativeFlowResponse:{ name:option.kind, body:option.label, params:{ id:option.id }, version:1 } }
    return { jid, content, options:{ quoted:message }, option }
}

/** Send a real menu selection (not the label as plain text) in the original chat/context. */
const selectMenuOption = async (sock, message, selector) => {
    const selection = buildMenuSelection(message, selector)
    const sent = await sock.sendMessage(selection.jid, selection.content, selection.options)
    return { ...selection, sent }
}

module.exports = {
    buildNativeFlowButton,
    buildInteractiveMessage,
    buildButtonsMessage,
    buildListMessage,
    buildReplyButtons,
    buildListSections,
    buildNativeFlowResponse,
    getNativeFlowName,
    getBizNodeForMessage,
    getInteractiveResponse,
    getMenuOptions,
    buildMenuSelection,
    selectMenuOption
}
