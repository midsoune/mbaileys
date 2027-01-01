"use strict"
// #3031: CJS port of upstream baileys 7.2.0 lib/Utils/interactive-messages.js.

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const form_message_1 = require("./form-message")
const payment_buttons_1 = require("./payment-buttons")

// ./messages requires this file, so normalizeCopyCode (exported from ./messages, the single implementation) cannot be
// imported at the top level — it would read a half-loaded module.
const getNormalizeCopyCode = () => require("./messages").normalizeCopyCode

const normalizeCopyCode = (copyCode) => getNormalizeCopyCode()(copyCode)

// Parse cta_copy params, normalize copy_code, re-stringify (Boom 400 on bad input)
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

// Native flow name for a button name, as WA Web maps it
// (WAWebBizTemplateAndInteractiveMessagesUtils.getNativeFlowNameByButtonName).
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
// The `<biz>` flow name that accepts any button set on the receiving side
const MIXED_NATIVE_FLOW = 'mixed'
const COPY_NATIVE_FLOW = 'cta_copy'
const MAX_QUICK_REPLY_BUTTONS = 10
const MAX_CTA_BUTTONS = 3
// Explicit copyButtonFormat choices must survive proto cloning in generateWAMessageContent/generateWAMessageFromContent,
// so they are marked both by object identity (direct relay) and by message id (sendMessage).
const noHybridInteractivePatch = new WeakSet()
const noHybridMessageIds = new Map()
const markNoHybridInteractivePatch = (message, messageId) => {
    const interactive = message?.interactiveMessage || message
    if (interactive && typeof interactive === 'object') {
        noHybridInteractivePatch.add(interactive)
    }
    if (messageId) {
        noHybridMessageIds.set(String(messageId), Date.now())
        if (noHybridMessageIds.size > 1000) {
            const cutoff = Date.now() - 10 * 60 * 1000
            for (const [id, at] of noHybridMessageIds) {
                if (at < cutoff) noHybridMessageIds.delete(id)
            }
        }
    }
}
const isNoHybridInteractivePatch = (message, messageId) =>
    noHybridInteractivePatch.has(message?.interactiveMessage || message) ||
    (!!messageId && noHybridMessageIds.has(String(messageId)))

// Builds the proto of one native flow button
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
                    ...(button.merchantUrl ? { merchant_url: button.merchantUrl } : {}),
                    // #3470 (original): webview: true opens the link inside WhatsApp; useWebview is the fork spelling
                    ...((button.webview ?? button.useWebview) ? { webview_interaction: true } : {})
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
        case 'pix_key':
        case 'review_and_pay':
        case 'order_status':
        case 'payment_request':
        case 'payment_reminder': {
            const { name, params } = payment_buttons_1.buildPaymentButton(button)
            return { name, buttonParamsJson: JSON.stringify(params) }
        }
        default:
            throw new boom_1.Boom(`unsupported native flow button type: ${button.type}`, { statusCode: 400 })
    }
}

// Logs when buttons break the grouping WhatsApp requires: quick replies only (up to 10) or call-to-action buttons only
// (up to 3).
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

const mergeLimitedTimeOfferParams = (limitedTimeOffer, existingParamsJson) => {
    if (!limitedTimeOffer) {
        return existingParamsJson
    }
    const expirationMs = limitedTimeOffer.expirationTime instanceof Date
        ? limitedTimeOffer.expirationTime.getTime()
        : limitedTimeOffer.expirationTime
    const offerPayload = {
        text: limitedTimeOffer.text,
        url: limitedTimeOffer.url ?? '',
        ...(limitedTimeOffer.copyCode !== undefined ? { copy_code: limitedTimeOffer.copyCode } : {}),
        ...(expirationMs !== undefined ? { expiration_time: expirationMs } : {})
    }
    let baseParams = {}
    if (existingParamsJson) {
        try {
            const parsed = JSON.parse(existingParamsJson)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                baseParams = parsed
            }
        }
        catch {
            // ignore non-object caller JSON when attaching limited_time_offer
        }
    }
    return JSON.stringify({ ...baseParams, limited_time_offer: offerPayload })
}

// Builds an `interactiveMessage` the way WA Web expects to render it
const buildInteractiveMessage = async (options, prepareMedia, logger) => {
    if ([options.nativeFlow, options.carousel, options.form].filter(Boolean).length !== 1) {
        throw new boom_1.Boom('Set exactly one of interactive.nativeFlow, interactive.carousel or interactive.form', { statusCode: 400 })
    }
    if (options.form) options = { ...options, nativeFlow: form_message_1.buildFormNativeFlow(options.form) }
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
        // An omitted or invalid messageParamsJson breaks client parsing the same way an empty string did (PR #118): always emit
        // valid JSON.
        const existingParamsJson = options.nativeFlow.messageParamsJson || '{}'
        try {
            JSON.parse(existingParamsJson)
        }
        catch {
            throw new boom_1.Boom('nativeFlow.messageParamsJson must be valid JSON', { statusCode: 400 })
        }
        const messageParamsJson = mergeLimitedTimeOfferParams(
            options.nativeFlow.limitedTimeOffer,
            existingParamsJson
        )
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

const hasCopyButton = (message) =>
    !!message?.nativeFlowMessage?.buttons?.some(button => button?.name === COPY_NATIVE_FLOW)

const hasHeaderMedia = (header) => !!(
    header?.imageMessage ||
    header?.videoMessage ||
    header?.documentMessage ||
    header?.locationMessage ||
    header?.productMessage
)

// The fork emits '{}' for empty params; upstream emits nothing. Both are empty.
const parseMessageParams = (paramsJson) => {
    if (!paramsJson) return {}
    try {
        const parsed = JSON.parse(paramsJson)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
    }
    catch {
        return undefined
    }
}
const hasCustomMessageParams = (paramsJson) => {
    const parsed = parseMessageParams(paramsJson)
    return parsed === undefined || Object.keys(parsed).length > 0
}

const parseCopyButtonParams = (paramsJson) => {
    try {
        const parsed = JSON.parse(paramsJson ?? '')
        if (typeof parsed?.copy_code !== 'string' || !parsed.copy_code) {
            return undefined
        }
        return {
            displayText: typeof parsed.display_text === 'string' ? parsed.display_text : undefined,
            copyCode: parsed.copy_code
        }
    }
    catch {
        return undefined
    }
}

// Text-only cta_copy as a limited_time_offer copy card (#3254): primary phones render and copy it with no media header,
// unlike plain cta_copy which consumer Android/iPhone suppress in 1:1 chats. Only the first copy button can become
// the card (#3539), so further codes go into the body with their labels instead of staying as cta_copy buttons;
// if any copy_code is unreadable the conversion is skipped entirely.
const toCopyOfferMessage = (message) => {
    const { header, nativeFlowMessage } = message
    const buttons = nativeFlowMessage?.buttons ?? []
    if (hasHeaderMedia(header) || hasCustomMessageParams(nativeFlowMessage?.messageParamsJson)) {
        return undefined
    }
    const copyButtons = buttons.filter(button => button?.name === COPY_NATIVE_FLOW)
    if (copyButtons.length === 0) {
        return undefined
    }
    const parsedCopyButtons = copyButtons.map(button => parseCopyButtonParams(button?.buttonParamsJson))
    if (parsedCopyButtons.some(parsed => !parsed)) {
        return undefined
    }
    const [first, ...rest] = parsedCopyButtons
    const title = header?.title || first.displayText || 'Copy code'
    const extraCodes = rest.map(parsed => {
        const label = parsed.displayText || 'Copy code'
        return label.includes(parsed.copyCode) ? label : `${label}: ${parsed.copyCode}`
    })
    const existingBody = message.body?.text ?? ''
    const bodyText = extraCodes.length > 0
        ? (existingBody ? `${existingBody}\n\n${extraCodes.join('\n')}` : extraCodes.join('\n'))
        : undefined
    const nextHeader = header ? { ...header } : undefined
    if (nextHeader) delete nextHeader.title
    return {
        ...message,
        ...(nextHeader ? { header: nextHeader } : {}),
        ...(bodyText !== undefined ? { body: { ...message.body, text: bodyText } } : {}),
        nativeFlowMessage: {
            ...nativeFlowMessage,
            buttons: buttons.filter(button => button?.name !== COPY_NATIVE_FLOW),
            messageParamsJson: JSON.stringify({
                limited_time_offer: { text: title, url: '', copy_code: first.copyCode }
            })
        }
    }
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const containsWholeCode = (text, code) =>
    new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(code)}(?![A-Za-z0-9_-])`).test(text)
const containsWholeUrl = (text, url) =>
    new RegExp(`(?<![A-Za-z0-9_/:.?#&=%~+-])${escapeRegExp(url)}(?![A-Za-z0-9_/:.?#&=%~+-])`).test(text)

const buildWithoutOfferCard = (message, buttons, paramsJson, bodyText) => {
    const parsed = parseMessageParams(paramsJson) || {}
    const { limited_time_offer, ...rest } = parsed
    return {
        ...message,
        ...(bodyText !== undefined ? { body: { ...message.body, text: bodyText } } : {}),
        nativeFlowMessage: {
            ...message.nativeFlowMessage,
            buttons,
            // keep the fork's valid-JSON invariant instead of dropping the field
            messageParamsJson: JSON.stringify(rest)
        }
    }
}

// Linked devices (WhatsApp Web) do not render limited_time_offer cards, so an offer copy becomes a plain cta_copy button
// there (#3254).
const toLinkedDeviceOfferMessage = (message) => {
    const paramsJson = message.nativeFlowMessage?.messageParamsJson
    const offer = parseMessageParams(paramsJson)?.limited_time_offer
    if (!offer || typeof offer !== 'object') {
        return undefined
    }
    const buttons = message.nativeFlowMessage?.buttons ?? []
    const hasQuickReply = buttons.some(button => button?.name === 'quick_reply')
    const hasAnyCopyButton = buttons.some(button => button?.name === COPY_NATIVE_FLOW)
    const canAddCtaButton = buttons.length < MAX_CTA_BUTTONS && !hasQuickReply
    const displayText = typeof offer.text === 'string' && offer.text ? offer.text : 'Copy code'
    const copyCode = typeof offer.copy_code === 'string' && offer.copy_code ? offer.copy_code : undefined
    const offerUrl = typeof offer.url === 'string' && offer.url ? offer.url : undefined

    if (copyCode) {
        const hasSameCopyCode = buttons.some(button =>
            button?.name === COPY_NATIVE_FLOW &&
            parseCopyButtonParams(button.buttonParamsJson)?.copyCode === copyCode)
        if (hasSameCopyCode) {
            return buildWithoutOfferCard(message, buttons, paramsJson)
        }
        const buttonLabel = displayText.includes(copyCode) ? displayText : `${displayText}: ${copyCode}`
        if (canAddCtaButton) {
            return buildWithoutOfferCard(message, [
                ...buttons,
                {
                    name: COPY_NATIVE_FLOW,
                    buttonParamsJson: JSON.stringify({ display_text: buttonLabel, copy_code: copyCode })
                }
            ], paramsJson)
        }
        const existingBody = message.body?.text ?? ''
        const nextBody = containsWholeCode(existingBody, copyCode)
            ? undefined
            : existingBody ? `${existingBody}\n\n${buttonLabel}` : buttonLabel
        if (hasAnyCopyButton) {
            return buildWithoutOfferCard(message, buttons, paramsJson, nextBody)
        }
        if (nextBody === undefined) {
            return undefined
        }
        return { ...message, body: { ...message.body, text: nextBody } }
    }

    if (offerUrl) {
        const hasSameUrl = buttons.some(button => {
            if (button?.name !== 'cta_url') return false
            try {
                return JSON.parse(button.buttonParamsJson ?? '')?.url === offerUrl
            }
            catch {
                return false
            }
        })
        if (hasSameUrl) {
            return undefined
        }
        if (canAddCtaButton) {
            return {
                ...message,
                nativeFlowMessage: {
                    ...message.nativeFlowMessage,
                    buttons: [
                        ...buttons,
                        {
                            name: 'cta_url',
                            buttonParamsJson: JSON.stringify({
                                display_text: displayText,
                                url: offerUrl,
                                merchant_url: offerUrl
                            })
                        }
                    ]
                }
            }
        }
        const existingBody = message.body?.text ?? ''
        if (containsWholeUrl(existingBody, offerUrl)) {
            return undefined
        }
        const line = `${displayText}: ${offerUrl}`
        return {
            ...message,
            body: { ...message.body, text: existingBody ? `${existingBody}\n\n${line}` : line }
        }
    }
    return undefined
}

const deviceOfJid = (jid) => {
    const userPart = String(jid || '').split('@')[0]
    const device = Number(userPart.split(':')[1])
    return Number.isFinite(device) ? device : 0
}

// Per-device 1:1 copy delivery (#3241 + #3254 final state): - primary phones (device 0, incl.
const patchInteractiveMessageForDevice = (message, recipientJid, messageId) => {
    if (!message || typeof message !== 'object') {
        return message
    }
    if (message.deviceSentMessage?.message) {
        const patchedInner = patchInteractiveMessageForDevice(
            message.deviceSentMessage.message,
            recipientJid,
            messageId
        )
        return patchedInner === message.deviceSentMessage.message
            ? message
            : {
                ...message,
                deviceSentMessage: { ...message.deviceSentMessage, message: patchedInner }
            }
    }
    const interactive = message.interactiveMessage
    if (!interactive || isNoHybridInteractivePatch(message, messageId)) {
        return message
    }
    if (deviceOfJid(recipientJid) > 0) {
        const forLinked = toLinkedDeviceOfferMessage(interactive)
        return forLinked ? { ...message, interactiveMessage: forLinked } : message
    }
    if (!hasCopyButton(interactive)) {
        return message
    }
    const asOffer = toCopyOfferMessage(interactive)
    if (asOffer) {
        return { ...message, interactiveMessage: asOffer }
    }
    const { messageContextInfo, ...inner } = message
    return {
        documentWithCaptionMessage: { message: inner },
        ...(messageContextInfo ? { messageContextInfo } : {})
    }
}

const HIDDEN_COPY_BODY = '\u200B'

// Applies copyButtonFormat to built interactive content.
const applyCopyButtonFormat = (content, format, logger) => {
    if (!format || format === 'auto') {
        const interactiveMessage = content?.interactiveMessage
        // WhatsApp shows cta_copy as unsupported with no caption/body at all;
        // a zero-width body keeps the offer card renderable but invisible.
        if (interactiveMessage && hasCopyButton(interactiveMessage) && !interactiveMessage.body?.text) {
            return {
                ...content,
                interactiveMessage: {
                    ...interactiveMessage,
                    body: { ...interactiveMessage.body, text: HIDDEN_COPY_BODY }
                }
            }
        }
        return content
    }
    if (!['offer', 'wrapped', 'interactive'].includes(format)) {
        throw new boom_1.Boom(`unsupported copyButtonFormat: ${format}`, { statusCode: 400 })
    }
    const interactiveMessage = content?.interactiveMessage
    if (!interactiveMessage || !hasCopyButton(interactiveMessage)) {
        return content
    }
    if (format === 'offer') {
        const asOffer = toCopyOfferMessage(interactiveMessage)
        if (asOffer) {
            markNoHybridInteractivePatch(asOffer)
            return { ...content, interactiveMessage: asOffer }
        }
        logger?.warn('copyButtonFormat "offer" applies only to a text-only cta_copy message without custom messageParamsJson')
    }
    else if (format === 'wrapped') {
        if (!hasHeaderMedia(interactiveMessage.header)) {
            logger?.warn('a wrapped text-only cta_copy message is hidden on consumer Android in 1:1 chats from non-enterprise accounts; add header media or use copyButtonFormat "auto" / "offer"')
        }
        const { messageContextInfo, ...inner } = content
        const wrapped = {
            documentWithCaptionMessage: { message: inner },
            ...(messageContextInfo ? { messageContextInfo } : {})
        }
        markNoHybridInteractivePatch(interactiveMessage)
        return wrapped
    }
    markNoHybridInteractivePatch(interactiveMessage)
    return content
}

// Builds content for `interactive`. Default 'auto' returns the unwrapped interactiveMessage and 1:1 relay patches it per
// device; explicit 'offer' / 'wrapped' / 'interactive' send one uniform payload.
const buildInteractiveContent = async (options, prepareMedia, logger) => {
    const interactiveMessage = await buildInteractiveMessage(options, prepareMedia, logger)
    return applyCopyButtonFormat(
        { interactiveMessage },
        options.nativeFlow?.copyButtonFormat ?? 'auto',
        logger
    )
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

// Builds a `buttonsMessage` with reply buttons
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

// Builds a single-select `listMessage`
const buildListMessage = (options) => ({
    title: options.title,
    description: options.body,
    buttonText: options.buttonText,
    footerText: options.footer,
    listType: WAProto_1.proto.Message.ListMessage.ListType.SINGLE_SELECT,
    sections: buildListSections(options.sections)
})

// Builds `buttonsMessage.buttons` from reply buttons
const buildReplyButtons = (buttons) => {
    if (!buttons.length) {
        throw new boom_1.Boom('buttons must not be empty', { statusCode: 400 })
    }
    // F14: whitelist the raw-button fields and force type last, so a
    // button object cannot override its own type/id/text through spread
    return buttons.map(button => 'text' in button && 'id' in button
        ? {
            buttonId: button.id,
            buttonText: { displayText: button.text },
            type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE
        }
        : {
            ...(button.buttonId !== undefined ? { buttonId: button.buttonId } : {}),
            ...(button.buttonText !== undefined ? { buttonText: button.buttonText } : {}),
            ...(button.nativeFlowInfo !== undefined ? { nativeFlowInfo: button.nativeFlowInfo } : {}),
            type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE
        })
}

// Builds `listMessage.sections` from list sections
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

// Builds an `interactiveResponseMessage` answering a native flow
const buildNativeFlowResponse = (options) => ({
    body: { text: options.body ?? '' },
    nativeFlowResponseMessage: {
        name: options.name,
        paramsJson: options.paramsJson ?? JSON.stringify(options.params ?? {}),
        version: options.version ?? 1
    }
})

// Own keys only, so a button named like an Object.prototype member (`constructor`) maps to `mixed`
const nativeFlowByButtonName = (name) => name && Object.prototype.hasOwnProperty.call(BUTTON_NAME_TO_NATIVE_FLOW, name)
    ? BUTTON_NAME_TO_NATIVE_FLOW[name]
    : MIXED_NATIVE_FLOW

// Native flow name WA Web derives from a message (WAWebE2EProtoUtils.getBizNativeFlowName): the flow of the first native
// flow button, or `mixed` for an interactive message without buttons.
const getNativeFlowName = (content) => {
    const interactive = content?.interactiveMessage
    const buttons = interactive?.nativeFlowMessage?.buttons
    if (buttons?.length) {
        // #3241/#3254: copy/offer forms ride one mixed v9 stanza; fork
        // special flows (catalog, payment, form...) keep their own name.
        return buttons[0].name === COPY_NATIVE_FLOW
            ? MIXED_NATIVE_FLOW
            : nativeFlowByButtonName(buttons[0].name)
    }
    const legacyButtons = content?.buttonsMessage?.buttons
    if (legacyButtons?.length === 1 && legacyButtons[0].nativeFlowInfo?.name) {
        return legacyButtons[0].nativeFlowInfo.name === COPY_NATIVE_FLOW
            ? MIXED_NATIVE_FLOW
            : nativeFlowByButtonName(legacyButtons[0].nativeFlowInfo.name)
    }
    if (interactive && !interactive.shopStorefrontMessage) {
        return MIXED_NATIVE_FLOW
    }
    // Fork keeps buttonsMessage/replyButtons; they ride the same mixed node.
    if (content?.buttonsMessage) {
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

// The `<biz>` child WhatsApp requires on an outgoing buttons, list or interactive message.
const getBizNodeForMessage = (message) => {
    const content = unwrap(message)
    if (!content) {
        return undefined
    }
    if (content.listMessage) {
        // #3241: every list rides product_list v2 with no hosted-business
        // attrs; single_select type is dropped / 405s from Business accounts.
        return {
            tag: 'biz',
            attrs: {},
            content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }]
        }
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
                    content: [{ tag: 'native_flow', attrs: nativeFlowName === 'form_message' ? { name: nativeFlowName } : { v: nativeFlowName === MIXED_NATIVE_FLOW ? '9' : '2', name: nativeFlowName } }]
                }
            ]
        }
    }
    return undefined
}

const isWebMessageInfo = (value) => 'key' in value || 'message' in value

const asPlainRecord = (value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? value : undefined

// #3638 (original): flattens a WhatsApp Flow (galaxy_message) answer carrying wa_flow_response_params.
// Version 2 stores screens under `screens`; earlier versions store them under `response`.
// Returns { flowId, flowName, title, fields, answers } or undefined when the params are not a Flow answer.
const parseGalaxyFlowResponse = (params) => {
    const flowParams = asPlainRecord(asPlainRecord(params)?.wa_flow_response_params)
    if (!flowParams || typeof flowParams.flow_id !== 'string' || typeof flowParams.response_message !== 'string') {
        return undefined
    }
    let body
    try {
        body = asPlainRecord(JSON.parse(flowParams.response_message))
    }
    catch {
        return undefined
    }
    if (!body) {
        return undefined
    }
    const screens = body.version === 2 ? body.screens : body.response
    if (!Array.isArray(screens)) {
        return undefined
    }
    const fields = []
    const answers = {}
    for (const screenEntry of screens) {
        const screen = asPlainRecord(screenEntry)
        if (!screen || typeof screen.id !== 'string' || !Array.isArray(screen.components)) {
            continue
        }
        for (const componentEntry of screen.components) {
            const component = asPlainRecord(componentEntry)
            if (!component || typeof component.name !== 'string' || component.name === '' ||
                typeof component.type !== 'string') {
                continue
            }
            const sensitive = component.sensitive ?? component.isSensitive
            if (sensitive !== undefined && typeof sensitive !== 'boolean') {
                continue
            }
            let label
            if (component.label === undefined) {
                label = ''
            }
            else if (typeof component.label === 'string') {
                label = component.label
            }
            else {
                const labelRecord = asPlainRecord(component.label)
                if (!labelRecord) {
                    continue
                }
                label = labelRecord
            }
            fields.push({
                screenId: screen.id,
                type: component.type,
                name: component.name,
                label,
                value: component.value,
                isSensitive: sensitive === true
            })
            // defineProperty so a field named __proto__ stays a plain answer key
            Object.defineProperty(answers, component.name, {
                value: component.value,
                enumerable: true,
                writable: true,
                configurable: true
            })
        }
    }
    return {
        flowId: flowParams.flow_id,
        flowName: typeof flowParams.flow_name === 'string' ? flowParams.flow_name : '',
        title: typeof flowParams.title === 'string' ? flowParams.title : '',
        fields,
        answers
    }
}

// Reads the choice a user made on buttons, a list, a template, a carousel or a native flow.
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
        const flowResponse = flow?.name === 'galaxy_message' ? parseGalaxyFlowResponse(params) : undefined
        return {
            type: 'native_flow',
            name: flow?.name ?? '',
            version: flow?.version ?? undefined,
            paramsJson: flow?.paramsJson ?? undefined,
            params,
            ...(flow?.name === form_message_1.FORM_NATIVE_FLOW ? { answers: form_message_1.parseFormAnswers(params) } : {}),
            ...(flowResponse ? { flowResponse } : {}),
            id,
            text: res.body?.text ?? '',
            ...quoted(res.contextInfo)
        }
    }
    return undefined
}

// #3531 (original): reads the choices offered by a business menu in display order. Skips malformed options, product
// lists, templates, carousels, forms and actions such as calls or links.
const getInteractiveOptions = (message) => {
    if (!message) {
        return []
    }

    const content = unwrap(isWebMessageInfo(message) ? message.message : message)
    const options = []
    const add = (source, id, label) => {
        if (typeof id === 'string' && id.trim() && typeof label === 'string' && label.trim()) {
            options.push({ ...source, id, label })
        }
    }

    const readRows = (type, sections) => {
        if (!Array.isArray(sections)) return
        for (const section of sections) {
            if (!Array.isArray(section?.rows)) continue
            for (const row of section.rows) {
                add({ type }, type === 'list' ? row?.rowId : row?.id, row?.title)
            }
        }
    }

    const readButton = (name, json, index) => {
        if (!json || (name !== 'quick_reply' && name !== 'single_select')) {
            return
        }

        let params
        try {
            params = JSON.parse(json)
        } catch {
            // Each button has independent JSON. A broken one must not hide its siblings.
            return
        }

        if (name === 'quick_reply') {
            add({ type: name, index }, params?.id, params?.display_text)
        } else {
            readRows(name, params?.sections)
        }
    }

    const list = content?.listMessage
    if (list && list.listType !== WAProto_1.proto.Message.ListMessage.ListType.PRODUCT_LIST) {
        readRows('list', list.sections)
    }

    content?.buttonsMessage?.buttons?.forEach((button, index) => {
        if (!button) return
        if (button.nativeFlowInfo) {
            readButton(button.nativeFlowInfo.name, button.nativeFlowInfo.paramsJson, index)
        } else if (button.type !== WAProto_1.proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW) {
            add({ type: 'buttons', index }, button.buttonId, button.buttonText?.displayText)
        }
    })
    content?.interactiveMessage?.nativeFlowMessage?.buttons?.forEach((button, index) => {
        if (button) readButton(button.name, button.buttonParamsJson, index)
    })

    return options
}

// Extract selectable options from an incoming business menu. Unsupported CTA/flow buttons are omitted.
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

// Build sendMessage arguments selecting an option by exact ID (preferred) or unique label.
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

// Send a real menu selection (not the label as plain text) in the original chat/context.
const selectMenuOption = async (sock, message, selector) => {
    const selection = buildMenuSelection(message, selector)
    const sent = await sock.sendMessage(selection.jid, selection.content, selection.options)
    return { ...selection, sent }
}

module.exports = {
    buildNativeFlowButton,
    buildInteractiveMessage,
    buildInteractiveContent,
    applyCopyButtonFormat,
    patchInteractiveMessageForDevice,
    markNoHybridInteractivePatch,
    isNoHybridInteractivePatch,
    mergeLimitedTimeOfferParams,
    buildButtonsMessage,
    buildListMessage,
    buildReplyButtons,
    buildListSections,
    buildNativeFlowResponse,
    getNativeFlowName,
    getBizNodeForMessage,
    getInteractiveResponse,
    getInteractiveOptions,
    getMenuOptions,
    buildMenuSelection,
    selectMenuOption
}
