"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.generateCombinedButtons = exports.generateQuickReplyButtons = exports.generateUrlButtonMessage = exports.generateCopyCodeButton = exports.generateNativeFlowMessage = exports.generateTemplateMessage = exports.generateInteractiveListMessage = exports.generateInteractiveButtonMessage = void 0

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const messages_1 = require("./messages")

const generateInteractiveButtonMessage = async (content, options) => {
    if (!Array.isArray(content?.buttons) || !content.buttons.length) {
        throw new boom_1.Boom('interactive buttons must be a non-empty array', { statusCode: 400 })
    }
    const buttons = content.buttons.map((btn, idx) => {
        if (!btn.displayText) {
            throw new boom_1.Boom('interactive button requires displayText', { statusCode: 400 })
        }
        return {
            buttonId: btn.buttonId || `btn-${idx}`,
            buttonText: { displayText: btn.displayText },
            type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE,
            nativeFlowInfo: undefined
        }
    })

    const buttonsMessage = {
        contentText: content.body,
        footerText: content.footer,
        buttons,
        headerType: WAProto_1.proto.Message.ButtonsMessage.HeaderType.EMPTY
    }

    if (content.headerImage && options) {
        const media = await (0, messages_1.prepareWAMessageMedia)({ image: content.headerImage }, options)
        buttonsMessage.imageMessage = media.imageMessage
        buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.IMAGE
    } else if (content.headerVideo && options) {
        const media = await (0, messages_1.prepareWAMessageMedia)({ video: content.headerVideo }, options)
        buttonsMessage.videoMessage = media.videoMessage
        buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.VIDEO
    } else if (content.headerDocument && options) {
        const media = await (0, messages_1.prepareWAMessageMedia)({
            document: content.headerDocument,
            mimetype: 'application/pdf',
            fileName: content.headerDocument.filename
        }, options)
        buttonsMessage.documentMessage = media.documentMessage
        buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.DOCUMENT
    } else if (content.title) {
        buttonsMessage.text = content.title
        buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.TEXT
    }

    return { buttonsMessage }
}
exports.generateInteractiveButtonMessage = generateInteractiveButtonMessage

const generateInteractiveListMessage = (content) => {
    if (!Array.isArray(content?.sections) || !content.sections.length) {
        throw new boom_1.Boom('interactive list requires a non-empty sections array', { statusCode: 400 })
    }
    const sections = content.sections.map(section => ({
        title: section.title,
        rows: (section.rows || []).map(row => {
            if (!row.rowId || !row.title) {
                throw new boom_1.Boom('interactive list row requires rowId and title', { statusCode: 400 })
            }
            return {
                rowId: row.rowId,
                title: row.title,
                description: row.description || ''
            }
        })
    }))

    return {
        listMessage: {
            title: content.title,
            description: content.description || '',
            buttonText: content.buttonText,
            footerText: content.footer || '',
            listType: WAProto_1.proto.Message.ListMessage.ListType.SINGLE_SELECT,
            sections
        }
    }
}
exports.generateInteractiveListMessage = generateInteractiveListMessage

const generateTemplateMessage = async (content, options) => {
    if (!Array.isArray(content?.buttons) || !content.buttons.length) {
        throw new boom_1.Boom('template message requires a non-empty buttons array', { statusCode: 400 })
    }
    const hydratedButtons = content.buttons.map((btn) => {
        const hydratedBtn = {
            index: btn.index
        }

        if (btn.quickReplyButton) {
            if (!btn.quickReplyButton.displayText || !btn.quickReplyButton.id) {
                throw new boom_1.Boom('template quickReplyButton requires displayText and id', { statusCode: 400 })
            }
            hydratedBtn.quickReplyButton = {
                displayText: btn.quickReplyButton.displayText,
                id: btn.quickReplyButton.id
            }
        } else if (btn.urlButton) {
            if (!btn.urlButton.displayText || !btn.urlButton.url) {
                throw new boom_1.Boom('template urlButton requires displayText and url', { statusCode: 400 })
            }
            hydratedBtn.urlButton = {
                displayText: btn.urlButton.displayText,
                url: btn.urlButton.url
            }
        } else if (btn.callButton) {
            if (!btn.callButton.displayText || !btn.callButton.phoneNumber) {
                throw new boom_1.Boom('template callButton requires displayText and phoneNumber', { statusCode: 400 })
            }
            hydratedBtn.callButton = {
                displayText: btn.callButton.displayText,
                phoneNumber: btn.callButton.phoneNumber
            }
        } else {
            throw new boom_1.Boom('template button must be a quickReplyButton, urlButton or callButton', { statusCode: 400 })
        }

        return hydratedBtn
    })

    const hydratedTemplate = {
        hydratedContentText: content.body,
        hydratedFooterText: content.footer,
        hydratedButtons
    }

    if (content.title) {
        hydratedTemplate.hydratedTitleText = content.title
    }

    if (content.headerImage && options) {
        const media = await (0, messages_1.prepareWAMessageMedia)({ image: content.headerImage }, options)
        hydratedTemplate.imageMessage = media.imageMessage
    } else if (content.headerVideo && options) {
        const media = await (0, messages_1.prepareWAMessageMedia)({ video: content.headerVideo }, options)
        hydratedTemplate.videoMessage = media.videoMessage
    } else if (content.headerLocation) {
        hydratedTemplate.locationMessage = {
            degreesLatitude: content.headerLocation.latitude,
            degreesLongitude: content.headerLocation.longitude,
            name: content.headerLocation.name,
            address: content.headerLocation.address
        }
    }

    return {
        templateMessage: {
            hydratedTemplate
        }
    }
}
exports.generateTemplateMessage = generateTemplateMessage

/**
 * WhatsApp parses `nativeFlowMessage.messageParamsJson` as JSON. An empty
 * string is not valid JSON, so clients fail to parse the native flow message
 * and render no buttons at all. Always emit a JSON object.
 */
const EMPTY_MESSAGE_PARAMS_JSON = '{}'

// Single implementation lives in ./messages (exported there) and is reused
// here so the two copies cannot drift. ./messages never requires this file,
// so reading the export at the top level cannot hit a half-loaded module.
// Whitespace-only copy_code values are rejected there as well.
const normalizeCopyCode = messages_1.normalizeCopyCode

const normalizeDisplayText = (displayText, fallback) => {
    if (displayText === undefined || displayText === null || displayText === '') {
        return fallback
    }

    return typeof displayText === 'string' ? displayText : String(displayText)
}

const buildCopyCodeParams = (copyCode, displayText) => {
    const value = normalizeCopyCode(copyCode)
    // Code in both id and copy_code: some clients read either key
    return {
        display_text: normalizeDisplayText(displayText, 'Copy Code'),
        id: value,
        copy_code: value
    }
}

const generateNativeFlowMessage = (body, buttons, options) => {
    const nativeFlowButtons = buttons.map((btn, idx) => ({
        name: btn.name,
        buttonParamsJson: btn.buttonParamsJson
    }))

    return {
        interactiveMessage: {
            body: { text: body },
            footer: options?.footer ? { text: options.footer } : undefined,
            header: options?.header ? {
                title: options.header.title,
                subtitle: options.header.subtitle,
                hasMediaAttachment: options.header.hasMediaAttachment || false
            } : undefined,
            nativeFlowMessage: {
                buttons: nativeFlowButtons,
                messageParamsJson: options?.messageParamsJson || EMPTY_MESSAGE_PARAMS_JSON,
                messageVersion: 1
            }
        }
    }
}
exports.generateNativeFlowMessage = generateNativeFlowMessage

// Copy button as a link to WhatsApp's own one-time-code copy page
// (the link official "copy code" templates use). Renders where the native
// cta_copy button does not, e.g. regular WhatsApp on iPhone / consumer senders.
// The link can only carry letters, digits, '-' and '_' (1-64 chars).
const LINK_SAFE_CODE = /^[\w-]{1,64}$/
const buildCopyLinkParams = (copyCode, displayText) => {
    const value = String(normalizeCopyCode(copyCode))
    if (!LINK_SAFE_CODE.test(value)) {
        throw new boom_1.Boom('copyLink code must be 1-64 letters, digits, - or _', { statusCode: 400 })
    }
    const url = `https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp${value}`
    return {
        display_text: normalizeDisplayText(displayText, 'Copy Code'),
        url,
        merchant_url: url
    }
}
exports.buildCopyLinkParams = buildCopyLinkParams

const generateCopyLinkButton = (body, copyCode, displayText = 'Copy Code', options) => {
    return (0, exports.generateNativeFlowMessage)(
        body,
        [{
            name: 'cta_url',
            buttonParamsJson: JSON.stringify(buildCopyLinkParams(copyCode, displayText))
        }],
        options
    )
}
exports.generateCopyLinkButton = generateCopyLinkButton

const generateCopyCodeButton = (body, copyCode, displayText = 'Copy Code', options) => {
    return (0, exports.generateNativeFlowMessage)(
        body,
        [{
            name: 'cta_copy',
            buttonParamsJson: JSON.stringify(buildCopyCodeParams(copyCode, displayText))
        }],
        options
    )
}
exports.generateCopyCodeButton = generateCopyCodeButton

const generateUrlButtonMessage = (body, buttons, options) => {
    if (!Array.isArray(buttons) || !buttons.length) {
        throw new boom_1.Boom('url buttons must be a non-empty array', { statusCode: 400 })
    }
    const nativeButtons = buttons.map(btn => {
        if (!btn.displayText || !btn.url) {
            throw new boom_1.Boom('cta_url button requires displayText and url', { statusCode: 400 })
        }
        return {
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({
                display_text: btn.displayText,
                url: btn.url,
                merchant_url: btn.merchantUrl
            })
        }
    })

    return (0, exports.generateNativeFlowMessage)(body, nativeButtons, {
        footer: options?.footer,
        header: options?.title ? { title: options.title } : undefined
    })
}
exports.generateUrlButtonMessage = generateUrlButtonMessage

const generateQuickReplyButtons = (body, buttons, options) => {
    if (!Array.isArray(buttons) || !buttons.length) {
        throw new boom_1.Boom('quick reply buttons must be a non-empty array', { statusCode: 400 })
    }
    const nativeButtons = buttons.map(btn => {
        if (!btn.displayText || !btn.id) {
            throw new boom_1.Boom('quick_reply button requires displayText and id', { statusCode: 400 })
        }
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({
                display_text: btn.displayText,
                id: btn.id
            })
        }
    })

    return (0, exports.generateNativeFlowMessage)(body, nativeButtons, {
        footer: options?.footer,
        header: options?.title ? { title: options.title } : undefined
    })
}
exports.generateQuickReplyButtons = generateQuickReplyButtons

const generateCombinedButtons = (body, buttons, options) => {
    if (!Array.isArray(buttons) || !buttons.length) {
        throw new boom_1.Boom('combined buttons must be a non-empty array', { statusCode: 400 })
    }
    const nativeButtons = buttons.map(btn => {
        switch (btn.type) {
            case 'url':
                if (!btn.displayText || !btn.url) {
                    throw new boom_1.Boom('cta_url button requires displayText and url', { statusCode: 400 })
                }
                return {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({
                        display_text: btn.displayText,
                        url: btn.url
                    })
                }
            case 'reply':
                if (!btn.displayText || !btn.id) {
                    throw new boom_1.Boom('quick_reply button requires displayText and id', { statusCode: 400 })
                }
                return {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                        display_text: btn.displayText,
                        id: btn.id
                    })
                }
            case 'copy':
                return {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify(buildCopyCodeParams(btn.copyCode, btn.displayText))
                }
            case 'copyLink':
                return {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify(buildCopyLinkParams(btn.copyCode, btn.displayText))
                }
            case 'call':
                if (!btn.displayText || !btn.phoneNumber) {
                    throw new boom_1.Boom('cta_call button requires displayText and phoneNumber', { statusCode: 400 })
                }
                return {
                    name: 'cta_call',
                    buttonParamsJson: JSON.stringify({
                        display_text: btn.displayText,
                        phone_number: btn.phoneNumber
                    })
                }
            default:
                throw new boom_1.Boom(`unsupported combined button type: ${btn.type}`, { statusCode: 400 })
        }
    })

    return (0, exports.generateNativeFlowMessage)(body, nativeButtons, {
        footer: options?.footer,
        header: options?.title ? { title: options.title } : undefined
    })
}
exports.generateCombinedButtons = generateCombinedButtons
