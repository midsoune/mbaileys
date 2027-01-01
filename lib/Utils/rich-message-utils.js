"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const crypto = require("crypto")
const Defaults = require("../Defaults")
// Lazy: message-composer is in a require cycle with this module (via
// messages-media/messages), so a top-level destructure can capture undefined.
const languageKeywords = () => require("./message-composer").LANGUAGE_KEYWORDS || {}
const RichType = require("../Types/RichType")
const WAProto = require("../../WAProto")
// Lazy for the same require-cycle reason as languageKeywords above.
const generics = () => require("./generics")

const DONATE_URL = ""
const NOOP = new Set([])

// A rich response is the sender's own message. Attributing it to the Meta AI bot (forwardedAiBotMessageInfo +
// botForwardedMessage wrapper) is impersonation and a ban risk, so it is off by default and only happens behind an explicit…
let botAttributionWarned = false
const warnBotAttribution = () => {
    if (botAttributionWarned) return
    botAttributionWarned = true
    process.emitWarning(
        'allowBotAttribution: this message will appear forwarded from the Meta AI bot. ' +
        'Impersonating the bot can get the account banned.',
        { code: 'MBAILEYS_BOT_ATTRIBUTION' })
}

const tokenizeCode = (code, language = 'javascript') => {
    const keywords = languageKeywords()[language] || NOOP
    const blocks = []
    Defaults.LEXER_REGEX.lastIndex = 0
    let match
    while ((match = Defaults.LEXER_REGEX.exec(code)) !== null) {
        if (match[1]) {
            blocks.push({ highlightType: RichType.CodeHighlightType.COMMENT, codeContent: match[1] })
        }
        else if (match[2]) {
            blocks.push({ highlightType: RichType.CodeHighlightType.STRING, codeContent: match[2] })
        }
        else if (match[3]) {
            blocks.push({
                highlightType: keywords.has(match[3]) ? RichType.CodeHighlightType.KEYWORD : RichType.CodeHighlightType.METHOD,
                codeContent: match[3],
            })
        }
        else if (match[4]) {
            blocks.push({
                highlightType: keywords.has(match[4]) ? RichType.CodeHighlightType.KEYWORD : RichType.CodeHighlightType.DEFAULT,
                codeContent: match[4],
            })
        }
        else if (match[5]) {
            blocks.push({ highlightType: RichType.CodeHighlightType.NUMBER, codeContent: match[5] })
        }
        else {
            blocks.push({ highlightType: RichType.CodeHighlightType.DEFAULT, codeContent: match[6] })
        }
    }
    return blocks
}

const toUnified = (submessages, uuid) => ({
    response_id: uuid || crypto.randomUUID(),
    sections: submessages.map((submessage) => {
        switch (submessage.messageType) {
            case RichType.RichSubMessageType.CODE:
                const codeMetadata = submessage.codeMetadata
                return {
                    view_model: {
                        primitive: {
                            language: codeMetadata.codeLanguage,
                            code_blocks: codeMetadata.codeBlocks.map((block) => ({
                                content: block.codeContent,
                                type: RichType.CodeHighlightType[block.highlightType] || 'DEFAULT'
                            })),
                            __typename: 'GenAICodeUXPrimitive'
                        },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                }
            case RichType.RichSubMessageType.CONTENT_ITEMS:
                return {}
            case RichType.RichSubMessageType.INLINE_IMAGE:
                return {}
            case RichType.RichSubMessageType.LATEX:
                return {}
            case RichType.RichSubMessageType.TABLE:
                const tableMetadata = submessage.tableMetadata
                return {
                    view_model: {
                        primitive: {
                            title: tableMetadata.title,
                            rows: tableMetadata.rows.map((row) => ({
                                is_header: row.isHeading,
                                cells: row.items,
                                markdown_cells: row.items.map((item) => ({ text: item }))
                            })),
                            __typename: 'GenATableUXPrimitive'
                        },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                }
            case RichType.RichSubMessageType.MAP:
                const mapMetadata = submessage.mapMetadata
                return {
                    view_model: {
                        primitive: {
                            latitude: mapMetadata.centerLatitude,
                            longitude: mapMetadata.centerLongitude,
                            zoom: submessage.mapZoom,
                            title: submessage.mapTitle,
                            annotations: mapMetadata.annotations || [],
                            __typename: 'GenAIMapUXPrimitive'
                        },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                }
            case RichType.RichSubMessageType.TEXT:
                return {
                    view_model: {
                        primitive: {
                            text: submessage.messageText,
                            inline_entities: submessage.inlineEntities || [],
                            __typename: 'GenAIMarkdownTextUXPrimitive'
                        },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                }
        }
        return submessage
    })
})

const prepareRichResponseMessage = (content) => {
    const nestedRichResponse = !Array.isArray(content.richResponse) &&
        content.richResponse && typeof content.richResponse === 'object'
        ? content.richResponse
        : {}
    const richContent = { ...content, ...nestedRichResponse }
    if (nestedRichResponse.text !== undefined && richContent.contentText === undefined) {
        richContent.contentText = nestedRichResponse.text
    }
    const {
        alignment, map, code, contentText, disclaimerText, footerText, headerText, imageText,
        inlineImage, inlineVideo, items, language, latex, links, noHeading, posts,
        products, suggested, richResponse, table, tapLinkUrl, title
    } = richContent
    let submessages = []
    if (Array.isArray(richResponse)) {
        submessages = richResponse.map((submessage) => {
            if (submessage.text) {
                return {
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: submessage.text,
                    inlineEntities: submessage.inlineEntities
                }
            }
            else if (submessage.code) {
                return {
                    messageType: RichType.RichSubMessageType.CODE,
                    codeMetadata: {
                        codeLanguage: submessage.language,
                        codeBlocks: submessage.code
                    }
                }
            }
            else if (submessage.items) {
                return {
                    messageType: RichType.RichSubMessageType.CONTENT_ITEMS,
                    contentItemsMetadata: {
                        itemsMetadata: submessage.items,
                        contentType: WAProto.proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
                    }
                }
            }
            else if (submessage.inlineImage) {
                return {
                    messageType: RichType.RichSubMessageType.INLINE_IMAGE,
                    imageMetadata: {
                        imageUrl: submessage.inlineImage,
                        imageText: submessage.imageText,
                        alignment: submessage.alignment,
                        tapLinkUrl: submessage.tapLinkUrl
                    }
                }
            }
            else if (submessage.inlineVideo) {
                return {
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: 'INLINE_VIDEO'
                }
            }
            else if (submessage.latex) {
                return {
                    messageType: RichType.RichSubMessageType.LATEX,
                    latexMetadata: {
                        text: submessage.text,
                        expressions: submessage.latex
                    }
                }
            }
            else if (submessage.posts) {
                return {
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: 'POSTS'
                }
            }
            else if (submessage.products) {
                return {
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: 'PRODUCTS'
                }
            }
            else if (submessage.suggested) {
                return {
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: 'SUGGESTED_PROMPT'
                }
            }
            else if (submessage.table) {
                return {
                    messageType: RichType.RichSubMessageType.TABLE,
                    tableMetadata: {
                        title: submessage.title,
                        // rows may be plain arrays (AIRich) or {items,isHeading};
                        // variant P carries explicit isHeading on every row
                        rows: submessage.table.map((row, index) => Array.isArray(row)
                            ? { items: row.map(String), isHeading: index === 0 }
                            : { ...row, items: (row.items || []).map(String), isHeading: !!row.isHeading })
                    }
                }
            }
            return submessage
        })
    }
    else {
        if (headerText) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: headerText
            })
        }
        if (contentText) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: contentText
            })
        }
        if (code) {
            const lang = language || 'javascript'
            submessages.push({
                messageType: RichType.RichSubMessageType.CODE,
                codeMetadata: {
                    codeLanguage: lang,
                    codeBlocks: tokenizeCode(code, lang)
                }
            })
        }
        if (items) {
            submessages.push({
                messageType: RichType.RichSubMessageType.CONTENT_ITEMS,
                contentItemsMetadata: {
                    itemsMetadata: items,
                    contentType: WAProto.proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
                }
            })
        }
        if (inlineImage) {
            submessages.push({
                messageType: RichType.RichSubMessageType.INLINE_IMAGE,
                imageMetadata: {
                    imageUrl: inlineImage,
                    imageText,
                    alignment,
                    tapLinkUrl
                }
            })
        }
        if (inlineVideo) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: 'INLINE_VIDEO'
            })
        }
        if (latex) {
            submessages.push({
                messageType: RichType.RichSubMessageType.LATEX,
                latexMetadata: {
                    text: content.text,
                    expressions: latex
                }
            })
        }
        if (links) {
            links.forEach((linkField, index) => {
                const prefix = 'SS_' + index
                const url = linkField.url || DONATE_URL
                const sources = linkField.sources?.map((sourceField) => ({
                    source_type: 'THIRD_PARTY',
                    source_display_name: sourceField.displayName || 'Donate',
                    source_subtitle: sourceField.subtitle || '',
                    source_url: sourceField.url || url
                }))
                submessages.push({
                    messageType: RichType.RichSubMessageType.TEXT,
                    messageText: linkField.text + ` {{${prefix}}}¹{{/${prefix}}} `,
                    inlineEntities: [{
                        key: prefix,
                        metadata: {
                            reference_id: index + 1,
                            reference_url: url,
                            reference_title: linkField.title || 'Citation Reference',
                            reference_display_name: linkField.displayName || 'Reference',
                            sources: sources || [],
                            __typename: 'GenAISearchCitationItem'
                        }
                    }]
                })
            })
        }
        if (posts) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: 'POSTS'
            })
        }
        if (products) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: 'PRODUCTS'
            })
        }
        if (suggested) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: 'SUGGESTED_PROMPT'
            })
        }
        if (table) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TABLE,
                tableMetadata: {
                    title,
                    rows: table.map((rowItems, index) => ({
                        isHeading: !noHeading && index == 0,
                        items: rowItems
                    }))
                }
            })
        }
        if (map) {
            const annotations = (map.annotations || []).map((annotation, index) => ({
                ...annotation,
                annotationNumber: annotation.annotationNumber ?? index + 1
            }))
            submessages.push({
                messageType: RichType.RichSubMessageType.MAP,
                mapMetadata: {
                    centerLatitude: map.latitude ?? map.centerLatitude,
                    centerLongitude: map.longitude ?? map.centerLongitude,
                    latitudeDelta: map.latitudeDelta,
                    longitudeDelta: map.longitudeDelta,
                    annotations,
                    showInfoList: map.showInfoList
                },
                mapTitle: map.title,
                mapZoom: map.zoom
            })
        }
        if (footerText) {
            submessages.push({
                messageType: RichType.RichSubMessageType.TEXT,
                messageText: footerText
            })
        }
    }
    const allowBotAttribution = richContent.allowBotAttribution === true
    // Variant P (live-proven 2027-01-01, MOD): a table renders directly from
    // submessages alone; attaching unifiedResponse puts it behind the
    // "can't verify security / Download" gate. Omit it whenever a table is
    // present; text/code/etc. keep their unified sections.
    const hasTable = submessages.some(sm => sm?.tableMetadata)
    const richResponseMessage = WAProto.proto.AIRichResponseMessage.create({
        submessages,
        messageType: WAProto.proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
        ...(hasTable ? {} : {
            unifiedResponse: {
                data: Buffer.from(JSON.stringify(toUnified(submessages, crypto.randomUUID())))
            }
        }),
        // Shape I (live-proven): forwarded marks, no botJid unless opt-in.
        contextInfo: {
            isForwarded: true,
            forwardingScore: 1,
            forwardOrigin: 4,
            ...(allowBotAttribution ? {
                forwardedAiBotMessageInfo: { botJid: '867051314767696@bot' }
            } : {})
        }
    })
    // The botForwardedMessage wrapper is required for delivery: a top-level
    // richResponseMessage is server-accepted but never reaches recipients
    // (live-tested 2027-01-01, no receipts). The wrapper alone is not Meta AI
    // attribution; botMetadata/forwardedAiBotMessageInfo stay opt-in only.
    const wrappedMsg = wrapToBotForwardedMessage(richResponseMessage, allowBotAttribution)
    if (allowBotAttribution && disclaimerText) {
        wrappedMsg.messageContextInfo.botMetadata.messageDisclaimerText = disclaimerText
    }
    return wrappedMsg
}

const prepareRichHtmlMessage = ({
    id = 'cmd-test-html',
    title = 'اختبار عرض HTML',
    html,
    source = 'google.com',
    trusted_sources,
    typename = 'GenAIaeacdsnwHtmlPrimitive',
    headerText,
    footer,
    botJid = '867051314767696@bot',
    mentions,
    allowBotAttribution = false
} = {}) => {
    if (typeof html !== 'string' || !html.trim()) {
        throw new TypeError('HTML content must be a non-empty string')
    }

    const responseId = `${id}-${Date.now()}`
    const trustedSources = trusted_sources
        ? (Array.isArray(trusted_sources) ? trusted_sources : [trusted_sources])
        : [source]
    const submessages = [headerText, title, footer]
        .filter(Boolean)
        .map(messageText => ({
            messageType: RichType.RichSubMessageType.TEXT,
            messageText
        }))
    const payload = {
        response_id: responseId,
        sections: [{
            view_model: {
                primitive: {
                    __typename: typename,
                    payload: html,
                    trusted_sources: trustedSources
                },
                __typename: 'GenAISingleLayoutViewModel'
            }
        }]
    }
    const richResponseMessage = {
        messageType: 1,
        submessages,
        unifiedResponse: {
            data: Buffer.from(JSON.stringify(payload))
        },
        contextInfo: {
            isForwarded: true,
            forwardingScore: 1,
            forwardOrigin: 4,
            ...(allowBotAttribution ? {
                forwardedAiBotMessageInfo: { botJid }
            } : {}),
            ...(mentions?.length ? { mentionedJid: mentions } : {})
        }
    }
    // Wrapper required for delivery (see prepareRichResponseMessage);
    // botMetadata attribution stays behind the explicit opt-in.
    if (allowBotAttribution) warnBotAttribution()
    return {
        message: {
            messageContextInfo: {
                deviceListMetadata: {},
                deviceListMetadataVersion: 2,
                botMetadata: {
                    ...(allowBotAttribution ? { messageDisclaimerText: '' } : {}),
                    botResponseId: crypto.randomUUID()
                }
            },
            botForwardedMessage: {
                message: { richResponseMessage }
            }
        },
        messageId: generics().generateMessageID()
    }
}

const sendRichHtml = async (relayMessage, jid, options = {}, quoted, relayOptions = {}) => {
    if (typeof relayMessage !== 'function') {
        throw new TypeError('relayMessage must be a function')
    }
    const result = prepareRichHtmlMessage(options)
    if (quoted?.key) {
        const richResponse = result.message.richResponseMessage ||
            result.message.botForwardedMessage.message.richResponseMessage
        richResponse.contextInfo.stanzaId = quoted.key.id
        richResponse.contextInfo.participant = quoted.key.participant || quoted.sender || quoted.key.remoteJid
        richResponse.contextInfo.quotedMessage = quoted.message
    }
    await relayMessage(jid, result.message, { messageId: result.messageId, ...relayOptions })
    return result
}

// Kept as exported names so existing imports fail loudly instead of
// silently fabricating a Meta AI verification proof from random bytes.
const botMetadataSignature = () => {
    throw new Error('botMetadataSignature: refusing to fabricate a Meta AI bot signature')
}

const botMetadataCertificate = () => {
    throw new Error('botMetadataCertificate: refusing to fabricate a Meta AI bot certificate')
}

const wrapToBotForwardedMessage = (richResponseMessage, allowBotAttribution = false) => {
    if (allowBotAttribution) warnBotAttribution()
    return {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            // Shape I: botResponseId is required for the phone to render;
            // it is a fresh UUID, distinct from unified response_id.
            botMetadata: { botResponseId: crypto.randomUUID() }
        },
        botForwardedMessage: {
            message: { richResponseMessage }
        }
    }
}

module.exports = {
    tokenizeCode,
    toUnified,
    prepareRichResponseMessage,
    prepareRichHtmlMessage,
    sendRichHtml,
    botMetadataSignature,
    botMetadataCertificate,
    wrapToBotForwardedMessage
}
