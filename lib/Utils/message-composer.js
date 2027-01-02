"use strict"

const { proto } = require("../../WAProto")
const { generateMessageID } = require("./generics")
const { getUrlFromDirectPath, getFileType } = require("./messages-media")
const {
    convertLatexToSvg,
    renderLatexToPng,
    convertLatexToPng
} = require('./mathjax')
const { CodeHighlightType, RichSubMessageType } = require('../Types/RichType')

// ── JavaScript keywords ──────────────────────────────────────────────────────
const JS_KEYWORDS = new Set([
    'import', 'export', 'from', 'default', 'as',
    'const', 'let', 'var',
    'function', 'class', 'extends',
    'new', 'return',
    'if', 'else',
    'for', 'while', 'do',
    'switch', 'case', 'break', 'continue',
    'try', 'catch', 'finally', 'throw',
    'async', 'await', 'yield',
    'typeof', 'instanceof', 'in', 'of',
    'delete', 'void',
    'true', 'false', 'null', 'undefined',
    'NaN', 'Infinity',
    'this', 'super', 'static', 'get', 'set',
    'debugger', 'with'
])

// ── Python keywords ──────────────────────────────────────────────────────────
const PYTHON_KEYWORDS = new Set([
    'import', 'from', 'as',
    'def', 'class', 'return',
    'if', 'elif', 'else',
    'for', 'while', 'break', 'continue',
    'try', 'except', 'finally', 'raise',
    'with', 'yield', 'lambda', 'pass',
    'del', 'global', 'nonlocal', 'assert',
    'True', 'False', 'None',
    'and', 'or', 'not', 'in', 'is',
    'async', 'await', 'self', 'print'
])

const LANGUAGE_KEYWORDS = {
    javascript: JS_KEYWORDS,
    typescript: JS_KEYWORDS,
    js: JS_KEYWORDS,
    ts: JS_KEYWORDS,
    python: PYTHON_KEYWORDS,
    py: PYTHON_KEYWORDS
}

// ── Tokenizer ────────────────────────────────────────────────────────────────
const tokenizeCode = (codeStr, language = 'javascript') => {
    const keywords = LANGUAGE_KEYWORDS[language] || JS_KEYWORDS
    const blocks = []
    const lines = codeStr.split('\n')

    for (let li = 0; li < lines.length; li++) {
        const line = lines[li]
        const isLast = li === lines.length - 1
        const nl = isLast ? '' : '\n'

        if (!line.trim()) {
            blocks.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: line + nl })
            continue
        }

        if (line.trim().startsWith('//') || line.trim().startsWith('#')) {
            blocks.push({ highlightType: CodeHighlightType.COMMENT, codeContent: line + nl })
            continue
        }

        const regex =
            /(\/\/.*$|#.*$)|(\"(?:[^\"\\]|\\.)*\")|('(?:[^'\\]|\\.)*')|(`(?:[^`\\]|\\.)*`)|(\b\d+(?:\.\d+)?\b)|(\b[a-zA-Z_$][\w$]*\b)|([^\s\w$\"'`]+)|(\s+)/g

        let match
        const tokens = []

        while ((match = regex.exec(line)) !== null) {
            const val = match[0]

            if (match[1]) {
                tokens.push({ highlightType: CodeHighlightType.COMMENT, codeContent: val })
            } else if (match[2] || match[3] || match[4]) {
                tokens.push({ highlightType: CodeHighlightType.STRING, codeContent: val })
            } else if (match[5]) {
                tokens.push({ highlightType: CodeHighlightType.NUMBER, codeContent: val })
            } else if (match[6]) {
                if (keywords.has(val)) {
                    tokens.push({ highlightType: CodeHighlightType.KEYWORD, codeContent: val })
                } else {
                    const after = line.slice(regex.lastIndex).trimStart()
                    if (after.startsWith('(')) {
                        tokens.push({ highlightType: CodeHighlightType.METHOD, codeContent: val })
                    } else {
                        tokens.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: val })
                    }
                }
            } else {
                tokens.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: val })
            }
        }

        if (tokens.length === 0) {
            blocks.push({ highlightType: CodeHighlightType.DEFAULT, codeContent: line + nl })
            continue
        }

        // Merge adjacent same-type tokens
        const merged = []
        for (const t of tokens) {
            const prev = merged.length > 0 ? merged[merged.length - 1] : undefined
            if (prev && prev.highlightType === t.highlightType) {
                prev.codeContent += t.codeContent
            } else {
                merged.push({ ...t })
            }
        }

        if (merged.length > 0) {
            merged[merged.length - 1].codeContent += nl
        }

        blocks.push(...merged)
    }

    return blocks
}

// ── Context / wrapper helpers ─────────────────────────────────────────────────

// Build a contextInfo object for botForwardedMessage payloads.
// Meta AI bot attribution is impersonation (ban risk): it only happens
// behind an explicit options.allowBotAttribution opt-in, never by default.
let botAttributionWarned = false
const warnBotAttribution = () => {
    if (botAttributionWarned) return
    botAttributionWarned = true
    process.emitWarning(
        'allowBotAttribution: this message will appear forwarded from the Meta AI bot. ' +
        'Impersonating the bot can get the account banned.',
        { code: 'MBAILEYS_BOT_ATTRIBUTION' })
}

const buildRichContextInfo = (quoted, options = {}) => {
    // Live-proven shape I (2027-01-01, MOD): forwarded marks with NO
    // forwardedAiBotMessageInfo/botJid render as a plain forwarded rich
    // message; without the marks the phone shows "unsupported" (J/K/L),
    // and with botJid it attributes to Meta AI (opt-in only).
    const ctxInfo = {
        isForwarded: true,
        forwardingScore: 1,
        forwardOrigin: 4,
        ...(options.allowBotAttribution === true ? {
            forwardedAiBotMessageInfo: { botJid: options.botJid ? options.botJid : '867051314767696@bot' }
        } : {}),
        ...(options.mentions ? { mentionedJid: options.mentions } : {})
    }
    if (options.allowBotAttribution === true) warnBotAttribution()

    if (quoted?.key) {
        ctxInfo.stanzaId = quoted.key.id
        ctxInfo.participant = quoted.key.participant || quoted.sender || quoted.key.remoteJid
        ctxInfo.quotedMessage = quoted.message
    }

    return ctxInfo
}

// Build the unifiedResponse payload (GenAI UX primitives) from submessages.
// Text/code render from these sections. Tables are the exception (variant P,
// live-proven 2027-01-01 in MOD): a table WITH unifiedResponse sits behind a
// "can't verify security / Download" gate, while submessages alone render
// directly -- so buildBotForwardedMessage never attaches unified to a table.
const buildUnifiedResponse = (submessages) => {
    const sections = []
    for (const sm of submessages || []) {
        if (sm.messageType === RichSubMessageType.TEXT && typeof sm.messageText === 'string') {
            sections.push({
                view_model: {
                    primitive: {
                        text: sm.messageText,
                        inline_entities: sm.inlineEntities || [],
                        __typename: 'GenAIMarkdownTextUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        } else if (sm.messageType === RichSubMessageType.TABLE && sm.tableMetadata) {
            sections.push({
                view_model: {
                    primitive: {
                        title: sm.tableMetadata.title || '',
                        rows: (sm.tableMetadata.rows || []).map(row => {
                            const cells = (row.items || []).map(String)
                            return {
                                is_header: !!row.isHeading,
                                cells,
                                markdown_cells: cells.map(text => ({ text }))
                            }
                        }),
                        __typename: 'GenATableUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        } else if (sm.messageType === RichSubMessageType.CODE && sm.codeMetadata) {
            sections.push({
                view_model: {
                    primitive: {
                        language: sm.codeMetadata.codeLanguage || 'javascript',
                        code_blocks: (sm.codeMetadata.codeBlocks || []).map(block => ({
                            content: block.codeContent,
                            type: CodeHighlightType[block.highlightType] || 'DEFAULT'
                        })),
                        __typename: 'GenAICodeUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        } else if (sm.messageType === RichSubMessageType.MAP && sm.mapMetadata) {
            sections.push({
                view_model: {
                    primitive: {
                        latitude: sm.mapMetadata.centerLatitude,
                        longitude: sm.mapMetadata.centerLongitude,
                        zoom: sm.mapZoom,
                        title: sm.mapTitle,
                        annotations: sm.mapMetadata.annotations || [],
                        __typename: 'GenAIMapUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        }
    }
    if (!sections.length) return undefined
    return {
        data: Buffer.from(JSON.stringify({
            response_id: require('crypto').randomUUID(),
            sections
        }))
    }
}

// Wrap submessages into the botForwardedMessage → richResponseMessage proto structure.
// The wrapper is NOT optional: live-tested 2027-01-01 in a group, a top-level
// richResponseMessage (with or without unifiedResponse/messageContextInfo) is
// server-accepted but never delivered (no receipts), while the same payload
// inside botForwardedMessage gets delivery/read receipts. Rendering needs
// the full shape I: botMetadata.botResponseId outside plus forwarded marks
// (isForwarded/forwardingScore/forwardOrigin) inside, with NO
// forwardedAiBotMessageInfo/botJid -- that last one is Meta AI attribution
// and stays behind the explicit allowBotAttribution opt-in.
const buildBotForwardedMessage = (submessages, contextInfo, unifiedResponse, options = {}) => {
    // Shape I carries isHeading explicitly on every row (false encodes on
    // the wire); normalize caller rows without mutating their objects.
    submessages = (submessages || []).map(sm => sm?.tableMetadata?.rows
        ? { ...sm, tableMetadata: { ...sm.tableMetadata,
            rows: sm.tableMetadata.rows.map(row => ({ ...row, isHeading: !!row.isHeading })) } }
        : sm)
    const richResponse = {
        messageType: 1,
        submessages,
        contextInfo
    }

    // Variant P: any table submessage => submessages only, no
    // unifiedResponse at all (even a caller-supplied one), or the phone
    // gates the table behind Download instead of rendering it directly.
    const hasTable = submessages.some(sm => sm?.tableMetadata)
    const unified = hasTable ? undefined : (unifiedResponse || (options.useMarkdown === false
        ? undefined
        : buildUnifiedResponse(submessages)))
    if (unified) {
        richResponse.unifiedResponse = unified
    }

    if (options.allowBotAttribution === true) warnBotAttribution()
    return {
        messageContextInfo: {
            deviceListMetadata: {},
            deviceListMetadataVersion: 2,
            botMetadata: { botResponseId: require('crypto').randomUUID() }
        },
        botForwardedMessage: {
            message: {
                richResponseMessage: richResponse
            }
        }
    }
}

// ── Generators ───────────────────────────────────────────────────────────────

// Generate a rich table message.
const generateTableContent = (title, headers, rows, quoted, options = {}) => {
    const { footer, headerText } = options
    const tableRows = [
        { items: headers, isHeading: true },
        ...rows.map(row => ({ items: row.map(String), isHeading: false }))
    ]

    const submessages = []
    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }
    submessages.push({ messageType: 4, tableMetadata: { title, rows: tableRows } })
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Generate a rich list message.
const generateListContent = (title, items, quoted, options = {}) => {
    const { footer, headerText } = options
    const tableRows = items.map(item => ({
        items: Array.isArray(item) ? item.map(String) : [String(item)],
        isHeading: false
    }))

    const submessages = []
    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }
    submessages.push({ messageType: 4, tableMetadata: { title, rows: tableRows } })
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Generate a rich code-block message with syntax highlighting.
const generateCodeBlockContent = (code, quoted, options = {}) => {
    const { title, footer, language = 'javascript' } = options
    const submessages = []

    if (title) {
        submessages.push({ messageType: 2, messageText: title })
    }
    submessages.push({
        messageType: 5,
        codeMetadata: {
            codeLanguage: language,
            codeBlocks: tokenizeCode(code, language)
        }
    })
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Generate a LaTeX expression message (text only, no image rendering).
const generateLatexContent = (quoted, options) => {
    const { text, expressions, headerText, footer } = options
    const submessages = []

    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }

    const latexExpressions = expressions.map(expr => {
        const entry = {
            latexExpression: expr.latexExpression,
            url: expr.url,
            width: expr.width,
            height: expr.height
        }
        if (expr.fontHeight !== undefined) entry.fontHeight = expr.fontHeight
        if (expr.imageTopPadding !== undefined) entry.imageTopPadding = expr.imageTopPadding
        if (expr.imageLeadingPadding !== undefined) entry.imageLeadingPadding = expr.imageLeadingPadding
        if (expr.imageBottomPadding !== undefined) entry.imageBottomPadding = expr.imageBottomPadding
        if (expr.imageTrailingPadding !== undefined) entry.imageTrailingPadding = expr.imageTrailingPadding
        return entry
    })

    submessages.push({ messageType: 8, latexMetadata: { text: text || '', expressions: latexExpressions } })
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Render LaTeX expressions to images, upload them, and build a latex message.
const generateLatexImageContent = async (quoted, options, uploadFn, renderLatexToPng) => {
    const { text, expressions, headerText, footer } = options
    const submessages = []

    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }

    const latexExpressions = await Promise.all(
        expressions.map(async expr => {
            const { buffer, width, height } = await renderLatexToPng(expr.latexExpression)
            const uploadResult = await uploadFn(buffer, 'image')
            const imageUrl = uploadResult.url || uploadResult.directPath
            return { latexExpression: expr.latexExpression, url: imageUrl, width, height }
        })
    )

    submessages.push({ messageType: 8, latexMetadata: { text: text || '', expressions: latexExpressions } })
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Render each LaTeX expression as an inline image block.
const generateLatexInlineImageContent = async (quoted, options, uploadFn, renderLatexToPng) => {
    const { text, expressions, headerText, footer } = options
    const submessages = []

    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }
    if (text) {
        submessages.push({ messageType: 2, messageText: text })
    }

    for (const expr of expressions) {
        const { buffer, width, height } = await renderLatexToPng(expr.latexExpression)
        const uploadResult = await uploadFn(buffer, 'image')
        const imageUrl = uploadResult.url || uploadResult.directPath
        submessages.push({
            messageType: 3,
            imageMetadata: {
                imageUrl: {
                    imagePreviewUrl: imageUrl,
                    imageHighResUrl: imageUrl
                },
                imageText: expr.latexExpression,
                alignment: 2
            }
        })
    }

    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, undefined, options),
        messageId: generateMessageID()
    }
}

// Extract inline entities (hyperlinks, citations, latex) from markdown text.
const extractIE = (text, { extract = true, hyperlink = true, citation = true, latex = true } = {}) => {
    if (!text || typeof text !== 'string' || !extract) {
        return {
            text: text || '',
            ie: [],
            inline_entities: []
        }
    }

    const createIE = (type, entityData) => {
        if (type === 'hyperlink') {
            return {
                key: entityData.key,
                metadata: {
                    display_name: entityData.text,
                    is_trusted: entityData.is_trusted,
                    url: entityData.url,
                    __typename: 'GenAIInlineLinkItem'
                }
            }
        }

        if (type === 'citation') {
            return {
                key: entityData.key,
                metadata: {
                    reference_id: entityData.reference_id,
                    reference_url: entityData.url,
                    reference_title: entityData.url,
                    reference_display_name: entityData.url,
                    sources: [],
                    __typename: 'GenAISearchCitationItem'
                }
            }
        }

        if (type === 'latex') {
            return {
                key: entityData.key,
                metadata: {
                    latex_expression: entityData.text,
                    latex_image: {
                        url: entityData.url,
                        width: Number(entityData.width) || 100,
                        height: Number(entityData.height) || 100
                    },
                    font_height: Number(entityData.font_height) || 83.333333333333,
                    padding: Number(entityData.padding) || 15,
                    __typename: 'GenAILatexItem'
                }
            }
        }
        return null
    }

    // Bounded parsing: a text full of '[' or unclosed '](' must not turn
    // into quadratic scanning or an unbounded stack/entity list.
    const MAX_IE_ENTITIES = 1000
    const MAX_IE_STACK = 128
    const MAX_IE_URL_LENGTH = 4096
    const ie = []
    const inline_entities = []
    let result = ''
    let last = 0
    let citation_index = 1
    let hyperlink_index = 0
    let latex_index = 0
    const stack = []
    let scanBlockedUntil = 0

    for (let i = 0; i < text.length; i++) {
        if (ie.length >= MAX_IE_ENTITIES) {
            break
        }
        if (text[i] === '[' && text[i - 1] !== '\\') {
            if (stack.length < MAX_IE_STACK) {
                stack.push(i)
            }
        } else if (text[i] === ']' && text[i - 1] !== '\\') {
            if ((text[i + 1] === '(' || text[i + 1] === '<') && i >= scanBlockedUntil) {
                const start = stack.pop()
                if (start == null) continue

                const open = text[i + 1]
                const close = open === '(' ? ')' : '>'
                const type = open === '(' ? 'link' : 'latex'
                let end = i + 2
                let depth = 1

                while (end < text.length && depth > 0 && end - (i + 2) <= MAX_IE_URL_LENGTH) {
                    if (text[end] === open && text[end - 1] !== '\\') depth++
                    else if (text[end] === close && text[end - 1] !== '\\') depth--
                    end++
                }

                if (depth > 0) {
                    // unclosed within the cap: do not rescan this region
                    // for every later '](' (quadratic on crafted text)
                    scanBlockedUntil = end
                    continue
                }

                const raw = text.slice(start + 1, i).trim()
                let url = text.slice(i + 2, end - 1).trim()

                let key
                let tag
                let data

                if (type === 'latex') {
                    if (!latex) continue
                    const [txt = '', width = null, height = null, font_height = null, padding = null] = raw.split('|')
                    key = `LATEX_${latex_index++}`
                    tag = `{{${key}}}${txt || 'image'}{{/${key}}}`
                    data = {
                        type: 'latex',
                        ie: {
                            key,
                            text: txt,
                            url,
                            width,
                            height,
                            font_height,
                            padding
                        }
                    }
                } else if (raw) {
                    if (!hyperlink) continue
                    // '!' forces untrusted, and only a real http(s) URL can ever be trusted: javascript:, data: or a relative path must not
                    // leave here marked is_trusted.
                    let trusted = false
                    if (url.startsWith('!')) {
                        url = url.slice(1)
                    }
                    else {
                        try {
                            const parsed = new URL(url)
                            trusted = parsed.protocol === 'http:' || parsed.protocol === 'https:'
                        }
                        catch {
                            trusted = false
                        }
                    }
                    key = `HYPERLINK_${hyperlink_index++}`
                    tag = `{{${key}}}${url}{{/${key}}}`
                    data = {
                        type: 'hyperlink',
                        ie: {
                            key,
                            text: raw,
                            url,
                            is_trusted: trusted
                        }
                    }
                } else {
                    if (!citation) continue
                    key = `CITATION_${citation_index - 1}`
                    tag = `{{${key}}}${url}{{/${key}}}`
                    data = {
                        type: 'citation',
                        ie: {
                            reference_id: citation_index++,
                            key,
                            text: '',
                            url
                        }
                    }
                }

                result += text.slice(last, start) + tag
                last = end

                ie.push(data)
                const entity = createIE(data.type, data.ie)
                if (entity) {
                    inline_entities.push(entity)
                }

                i = end - 1
            } else {
                stack.pop()
            }
        }
    }

    result += text.slice(last)

    return {
        text: result,
        ie,
        inline_entities
    }
}

// Generate a rich markdown message.
const generateMarkdownContent = (text, quoted, options = {}) => {
    const crypto = require('crypto')
    if (quoted && !quoted.key && !quoted.message && typeof quoted === 'object') {
        options = quoted
        quoted = undefined
    }

    const { text: extractedText, inline_entities } = extractIE(text, options)

    const submessages = [
        {
            messageType: 2,
            messageText: text
        }
    ]

    const primitive = {
        text: extractedText,
        __typename: "GenAIMarkdownTextUXPrimitive"
    }

    if (inline_entities && inline_entities.length > 0) {
        primitive.inline_entities = inline_entities
    }

    const sections = [
        {
            view_model: {
                primitive,
                __typename: "GenAISingleLayoutViewModel"
            }
        }
    ]

    const unifiedResponse = {
        data: Buffer.from(JSON.stringify({
            response_id: crypto.randomUUID(),
            sections
        }))
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, unifiedResponse, options),
        messageId: generateMessageID()
    }
}

// Capture the unifiedResponse payload from an incoming Meta AI botForwardedMessage.
const captureUnifiedResponse = (msg) => {
    const botFwd = msg?.botForwardedMessage?.message
    if (!botFwd) return null
    const rich = botFwd.richResponseMessage
    if (!rich?.unifiedResponse?.data) return null
    return {
        unifiedResponse: { data: rich.unifiedResponse.data },
        submessages: rich.submessages || [],
        contextInfo: rich.contextInfo || {}
    }
}

// Re-send a previously captured unified response to a new JID.
const generateUnifiedResponseContent = (quoted, captured, options = {}) => {
    const ctxInfo = buildRichContextInfo(quoted, options)
    return {
        message: buildBotForwardedMessage(captured.submessages, ctxInfo, captured.unifiedResponse, options),
        messageId: generateMessageID()
    }
}

// Build a fully custom rich message from an arbitrary submessages array.
const generateRichMessageContent = (submessages, quoted, options = {}) => {
    const crypto = require('crypto')
    if (quoted && !quoted.key && !quoted.message && typeof quoted === 'object') {
        options = quoted
        quoted = undefined
    }
    const ctxInfo = buildRichContextInfo(quoted, options)

    let unifiedResponse = options.unifiedResponse;
    // Unified sections render text/code; a table must NOT carry one
    // (variant P, see buildBotForwardedMessage), so don't build it then.
    const hasTable = (submessages || []).some(sm => sm?.tableMetadata)
    if (!hasTable && options.useMarkdown !== false && !unifiedResponse) {
        const sections = submessages.map(sm => {
            if (sm.messageType === 2) {
                const { text: extractedText, inline_entities } = extractIE(sm.messageText, options)
                const primitive = {
                    text: extractedText,
                    __typename: "GenAIMarkdownTextUXPrimitive"
                }
                if (inline_entities && inline_entities.length > 0) {
                    primitive.inline_entities = inline_entities
                }
                return {
                    view_model: {
                        primitive,
                        __typename: "GenAISingleLayoutViewModel"
                    }
                }
            }
            if (sm.messageType === 4 && sm.tableMetadata) {
                const rows = sm.tableMetadata.rows.map(r => {
                    const cells = (r.items || []).map(String)
                    const markdown_cells = cells.map(cell => {
                        const extracted = extractIE(cell, options)
                        return {
                            text: extracted.text,
                            ...(extracted.inline_entities.length ? { inline_entities: extracted.inline_entities } : {})
                        }
                    })
                    return {
                        is_header: !!r.isHeading,
                        cells,
                        markdown_cells
                    }
                })
                return {
                    view_model: {
                        primitive: {
                            title: sm.tableMetadata.title || '',
                            rows,
                            __typename: "GenATableUXPrimitive"
                        },
                        __typename: "GenAISingleLayoutViewModel"
                    }
                }
            }
            if (sm.messageType === 5 && sm.codeMetadata) {
                return {
                    view_model: {
                        primitive: {
                            language: sm.codeMetadata.codeLanguage || 'javascript',
                            code_blocks: sm.codeMetadata.codeBlocks.map(cb => ({ content: cb.codeContent, type: CodeHighlightType[cb.highlightType] || "DEFAULT" })),
                            __typename: "GenAICodeUXPrimitive"
                        },
                        __typename: "GenAISingleLayoutViewModel"
                    }
                }
            }
            if (sm.messageType === 3 && sm.imageMetadata) {
                return {
                    view_model: {
                        primitive: {
                            media: { url: sm.imageMetadata.imageUrl?.imageHighResUrl || sm.imageMetadata.imageUrl?.imagePreviewUrl, mime_type: 'image/png' },
                            imagine_type: 'IMAGE',
                            status: { status: 'READY' },
                            __typename: "GenAIImaginePrimitive"
                        },
                        __typename: "GenAISingleLayoutViewModel"
                    }
                }
            }
            return null
        }).filter(Boolean)

        if (sections.length > 0) {
            unifiedResponse = {
                data: Buffer.from(JSON.stringify({
                    response_id: crypto.randomUUID(),
                    sections
                }))
            }
        }
    }

    return {
        message: buildBotForwardedMessage(submessages, ctxInfo, unifiedResponse, options),
        messageId: generateMessageID()
    }
}

const generateRichAIResponseContent = (content, quoted, options = {}) => {
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
        throw new TypeError('sendRichAIResponse content must be an object')
    }

    const shorthandTypes = [
        'table', 'list', 'codeBlock', 'latex', 'plain', 'text',
        'gridImage', 'inlineImage', 'dynamic', 'map', 'contentItems'
    ]
    const sections = Array.isArray(content.sections)
        ? content.sections
        : shorthandTypes
            .filter(type => Object.prototype.hasOwnProperty.call(content, type))
            .map(type => ({ type, value: content[type] }))
    if (!sections.length) {
        throw new TypeError(`sendRichAIResponse requires one or more of: ${shorthandTypes.join(', ')}`)
    }

    const submessages = []
    const generatedSubmessages = generated => {
        const rich = generated?.message?.richResponseMessage || generated?.message?.botForwardedMessage?.message?.richResponseMessage
        return rich?.submessages || []
    }
    const normalizeImageUrl = (value, label) => {
        const image = typeof value === 'string' ? { sourceUrl: value } : value
        if (!image || typeof image !== 'object' || Array.isArray(image)) {
            throw new TypeError(`sendRichAIResponse ${label} must be a URL or image URL object`)
        }
        const sourceUrl = image.sourceUrl || image.source_url || image.url || image.imageUrl || image.image
        const previewUrl = image.imagePreviewUrl || image.previewUrl || image.preview_url || sourceUrl
        const highResUrl = image.imageHighResUrl || image.highResUrl || image.high_res_url || image.fullUrl || sourceUrl
        if (!sourceUrl && !previewUrl && !highResUrl) {
            throw new TypeError(`sendRichAIResponse ${label} requires an image URL`)
        }
        return {
            ...(previewUrl ? { imagePreviewUrl: String(previewUrl) } : {}),
            ...(highResUrl ? { imageHighResUrl: String(highResUrl) } : {}),
            ...(sourceUrl ? { sourceUrl: String(sourceUrl) } : {})
        }
    }

    const unifiedSections = []
    for (const [index, section] of sections.entries()) {
        if (!section || typeof section !== 'object' || Array.isArray(section)) {
            throw new TypeError(`sendRichAIResponse section ${index} must be an object`)
        }
        const { type, options: sectionOptions, value, ...inline } = section
        const payload = Object.prototype.hasOwnProperty.call(section, 'value')
            ? value
            : (Object.prototype.hasOwnProperty.call(section, type) ? section[type] : inline)
        const generatorOptions = {
            ...options,
            ...(sectionOptions && typeof sectionOptions === 'object' && !Array.isArray(sectionOptions)
                ? sectionOptions
                : {})
        }
        let generated

        if (type === 'table') {
            const data = payload && typeof payload === 'object' ? payload : {}
            if (!Array.isArray(data.headers) || !Array.isArray(data.rows)) {
                throw new TypeError(`sendRichAIResponse section ${index} table requires headers and rows arrays`)
            }
            generated = generateTableContent(data.title || '', data.headers, data.rows, quoted, {
                ...generatorOptions,
                headerText: data.headerText,
                footer: data.footer
            })
        } else if (type === 'list') {
            const data = payload && typeof payload === 'object' ? payload : {}
            if (!Array.isArray(data.items)) {
                throw new TypeError(`sendRichAIResponse section ${index} list requires an items array`)
            }
            generated = generateListContent(data.title || '', data.items, quoted, {
                ...generatorOptions,
                headerText: data.headerText,
                footer: data.footer
            })
        } else if (type === 'codeBlock') {
            const data = typeof payload === 'string' ? { code: payload } : payload || {}
            if (typeof data.code !== 'string') {
                throw new TypeError(`sendRichAIResponse section ${index} codeBlock requires code text`)
            }
            generated = generateCodeBlockContent(data.code, quoted, {
                ...generatorOptions,
                language: data.language || 'javascript',
                title: data.title,
                footer: data.footer
            })
        } else if (type === 'latex') {
            const data = typeof payload === 'string' ? { text: payload, expressions: [payload] } : payload || {}
            const expressions = data.expressions || (data.text ? [data.text] : [])
            if (!Array.isArray(expressions) || !expressions.length) {
                throw new TypeError(`sendRichAIResponse section ${index} latex requires an expression`)
            }
            generated = generateLatexContent(quoted, {
                ...generatorOptions,
                text: data.text || '',
                headerText: data.headerText,
                footer: data.footer,
                expressions: expressions.map(expression => typeof expression === 'string'
                    ? { latexExpression: expression }
                    : expression)
            })
        } else if (type === 'plain' || type === 'text') {
            const text = typeof payload === 'string' ? payload : payload?.text ?? payload?.messageText
            if (typeof text !== 'string') {
                throw new TypeError(`sendRichAIResponse section ${index} text requires a string`)
            }
            const message = { messageType: RichSubMessageType.TEXT, messageText: text }
            if (Array.isArray(payload?.inlineEntities)) message.inlineEntities = payload.inlineEntities
            submessages.push(message)
            unifiedSections.push({
                view_model: {
                    primitive: {
                        text,
                        ...(message.inlineEntities ? { inline_entities: message.inlineEntities } : {}),
                        __typename: 'GenAIMarkdownTextUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
            continue
        } else if (type === 'gridImage') {
            const data = Array.isArray(payload) ? { imageUrls: payload } : payload || {}
            const imageUrls = data.imageUrls || data.images
            if (!data.gridImageUrl && (!Array.isArray(imageUrls) || imageUrls.length < 2)) {
                throw new TypeError(`sendRichAIResponse section ${index} gridImage requires a gridImageUrl or at least two images`)
            }
            submessages.push({
                messageType: RichSubMessageType.GRID_IMAGE,
                gridImageMetadata: {
                    ...(data.gridImageUrl ? { gridImageUrl: normalizeImageUrl(data.gridImageUrl, 'gridImageUrl') } : {}),
                    ...(imageUrls ? { imageUrls: imageUrls.map(image => normalizeImageUrl(image, 'imageUrls')) } : {})
                }
            })
            continue
        } else if (type === 'inlineImage') {
            const data = typeof payload === 'string' ? { url: payload } : payload || {}
            const imageUrl = data.imageUrl || data.url || data.image
            if (!imageUrl) throw new TypeError(`sendRichAIResponse section ${index} inlineImage requires an image URL`)
            const alignment = typeof data.alignment === 'string'
                ? ({
                    LEADING: proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_LEADING_ALIGNED,
                    TRAILING: proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_TRAILING_ALIGNED,
                    CENTER: proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_CENTER_ALIGNED
                }[data.alignment.toUpperCase()])
                : data.alignment
            if (data.alignment !== undefined && ![
                proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_LEADING_ALIGNED,
                proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_TRAILING_ALIGNED,
                proto.AIRichResponseInlineImageMetadata.AIRichResponseImageAlignment.AI_RICH_RESPONSE_IMAGE_LAYOUT_CENTER_ALIGNED
            ].includes(alignment)) {
                throw new TypeError(`sendRichAIResponse section ${index} has an invalid image alignment`)
            }
            submessages.push({
                messageType: RichSubMessageType.INLINE_IMAGE,
                imageMetadata: {
                    imageUrl: normalizeImageUrl(imageUrl, 'inlineImage'),
                    ...(data.imageText || data.text ? { imageText: String(data.imageText || data.text) } : {}),
                    ...(alignment === undefined ? {} : { alignment }),
                    ...(data.tapLinkUrl ? { tapLinkUrl: String(data.tapLinkUrl) } : {})
                }
            })
            continue
        } else if (type === 'dynamic') {
            const data = typeof payload === 'string' ? { url: payload } : payload || {}
            const mediaType = data.mediaType || data.dynamicType || data.kind || 'IMAGE'
            const dynamicTypes = proto.AIRichResponseDynamicMetadata.AIRichResponseDynamicMetadataType
            const typeValue = typeof mediaType === 'number'
                ? mediaType
                : ({
                    IMAGE: dynamicTypes.AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_IMAGE,
                    GIF: dynamicTypes.AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_GIF
                }[String(mediaType).toUpperCase()])
            if (typeValue === undefined || typeof data.url !== 'string' && typeof data.imageUrl !== 'string' && typeof data.mediaUrl !== 'string') {
                throw new TypeError(`sendRichAIResponse section ${index} dynamic requires a URL and IMAGE or GIF type`)
            }
            if (typeValue !== dynamicTypes.AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_IMAGE &&
                typeValue !== dynamicTypes.AI_RICH_RESPONSE_DYNAMIC_METADATA_TYPE_GIF) {
                throw new TypeError(`sendRichAIResponse section ${index} has an unsupported dynamic type`)
            }
            const version = Number(data.version ?? 1)
            const loopCount = data.loopCount == null ? undefined : Number(data.loopCount)
            if (!Number.isSafeInteger(version) || version < 0 ||
                loopCount !== undefined && (!Number.isInteger(loopCount) || loopCount < 0)) {
                throw new TypeError(`sendRichAIResponse section ${index} has invalid dynamic version/loopCount`)
            }
            submessages.push({
                messageType: RichSubMessageType.DYNAMIC,
                dynamicMetadata: {
                    type: typeValue,
                    version,
                    url: data.url || data.imageUrl || data.mediaUrl,
                    ...(loopCount === undefined ? {} : { loopCount })
                }
            })
            continue
        } else if (type === 'map') {
            const data = payload?.mapMetadata || payload || {}
            const latitude = Number(data.centerLatitude)
            const longitude = Number(data.centerLongitude)
            if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
                throw new TypeError(`sendRichAIResponse section ${index} map requires finite coordinates`)
            }
            const latitudeDelta = data.latitudeDelta == null ? undefined : Number(data.latitudeDelta)
            const longitudeDelta = data.longitudeDelta == null ? undefined : Number(data.longitudeDelta)
            if (latitudeDelta !== undefined && (!Number.isFinite(latitudeDelta) || latitudeDelta < 0) ||
                longitudeDelta !== undefined && (!Number.isFinite(longitudeDelta) || longitudeDelta < 0)) {
                throw new TypeError(`sendRichAIResponse section ${index} map has invalid coordinate deltas`)
            }
            if (data.text) {
                submessages.push({ messageType: RichSubMessageType.TEXT, messageText: String(data.text) })
                unifiedSections.push({
                    view_model: {
                        primitive: { text: String(data.text), __typename: 'GenAIMarkdownTextUXPrimitive' },
                        __typename: 'GenAISingleLayoutViewModel'
                    }
                })
            }
            const annotations = (Array.isArray(data.annotations) ? data.annotations : []).map((annotation, annotationIndex) => {
                const annotationLatitude = Number(annotation?.latitude)
                const annotationLongitude = Number(annotation?.longitude)
                if (!Number.isFinite(annotationLatitude) || !Number.isFinite(annotationLongitude)) {
                    throw new TypeError(`sendRichAIResponse section ${index} annotation ${annotationIndex + 1} requires finite coordinates`)
                }
                return {
                    annotationNumber: annotation.annotationNumber ?? annotationIndex + 1,
                    latitude: annotationLatitude,
                    longitude: annotationLongitude,
                    title: String(annotation.title || ''),
                    body: String(annotation.body || '')
                }
            })
            const mapMetadata = {
                centerLatitude: latitude,
                centerLongitude: longitude,
                ...(latitudeDelta === undefined ? {} : { latitudeDelta }),
                ...(longitudeDelta === undefined ? {} : { longitudeDelta }),
                showInfoList: Boolean(data.showInfoList),
                annotations
            }
            submessages.push({ messageType: RichSubMessageType.MAP, mapMetadata })
            unifiedSections.push({
                view_model: {
                    primitive: {
                        latitude,
                        longitude,
                        annotations: mapMetadata.annotations,
                        __typename: 'GenAIMapUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
            continue
        } else if (type === 'contentItems') {
            const items = Array.isArray(payload) ? payload : payload?.itemsMetadata || payload?.items
            if (!Array.isArray(items) || !items.length) {
                throw new TypeError(`sendRichAIResponse section ${index} contentItems requires a non-empty array`)
            }
            const contentType = payload?.contentType ?? proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL
            if (contentType !== proto.AIRichResponseContentItemsMetadata.ContentType.DEFAULT &&
                contentType !== proto.AIRichResponseContentItemsMetadata.ContentType.CAROUSEL) {
                throw new TypeError(`sendRichAIResponse section ${index} has an invalid content type`)
            }
            submessages.push({
                messageType: RichSubMessageType.CONTENT_ITEMS,
                contentItemsMetadata: {
                    itemsMetadata: items.map((item, itemIndex) => {
                        if (!item || typeof item !== 'object' || Array.isArray(item)) {
                            throw new TypeError(`sendRichAIResponse content item ${itemIndex + 1} must be an object`)
                        }
                        return Object.prototype.hasOwnProperty.call(item, 'reelItem') ? item : { reelItem: item }
                    }),
                    contentType
                }
            })
            continue
        } else {
            throw new TypeError(`sendRichAIResponse section ${index} has unknown type '${String(type)}'`)
        }

        const generatedMessages = generatedSubmessages(generated)
        submessages.push(...generatedMessages)
        const data = payload && typeof payload === 'object' ? payload : {}
        if (type === 'table') {
            unifiedSections.push({
                view_model: {
                    primitive: {
                        title: data.title || '',
                        rows: [
                            { is_header: true, cells: data.headers.map(String) },
                            ...data.rows.map(row => ({ is_header: false, cells: row.map(String) }))
                        ],
                        __typename: 'GenATableUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        } else if (type === 'codeBlock') {
            unifiedSections.push({
                view_model: {
                    primitive: {
                        language: data.language || 'javascript',
                        code_blocks: generatedMessages[0]?.codeMetadata?.codeBlocks?.map(block => ({
                            content: block.codeContent,
                            type: RichSubMessageType[block.highlightType] || 'DEFAULT'
                        })) || [],
                        __typename: 'GenAICodeUXPrimitive'
                    },
                    __typename: 'GenAISingleLayoutViewModel'
                }
            })
        } else if (type === 'latex') {
            unifiedSections.push({})
        }
    }

    const responseId = options.responseId || require('crypto').randomUUID()
    const unifiedResponse = {
        data: Buffer.from(JSON.stringify({ response_id: responseId, sections: unifiedSections }))
    }
    const composerOptions = { ...options }
    if (!composerOptions.unifiedResponse) {
        if (composerOptions.useMarkdown === false) composerOptions.unifiedResponse = unifiedResponse
        else composerOptions.useMarkdown = true
    }
    return generateRichMessageContent(submessages, quoted, composerOptions)
}

// Generate a rich HTML message payload.
const generateRichHtmlContent = (html, quoted, options = {}) => {
    const crypto = require('crypto')
    if (quoted && !quoted.key && !quoted.message && typeof quoted === 'object') {
        options = quoted
        quoted = undefined
    }

    const { id, title, source, trusted_sources, headerText, footer, typename } = options
    const responseId = id ? `${id}-${Date.now()}` : crypto.randomUUID()
    const trusted = trusted_sources
        ? (Array.isArray(trusted_sources) ? trusted_sources : [trusted_sources])
        : (source ? [source] : [])
    const primitiveTypename = typename || 'GenAIaeacdsnwHtmlPrimitive'

    const submessages = []
    if (headerText) {
        submessages.push({ messageType: 2, messageText: headerText })
    }
    if (title) {
        submessages.push({ messageType: 2, messageText: title })
    }
    if (footer) {
        submessages.push({ messageType: 2, messageText: footer })
    }

    const payload = {
        response_id: responseId,
        sections: [{
            view_model: {
                primitive: {
                    __typename: primitiveTypename,
                    payload: html,
                    trusted_sources: trusted
                },
                __typename: 'GenAISingleLayoutViewModel'
            }
        }]
    }

    const unifiedResponse = {
        data: Buffer.from(JSON.stringify(payload))
    }

    const ctxInfo = buildRichContextInfo(quoted, options)
    const botMsg = buildBotForwardedMessage(submessages, ctxInfo, unifiedResponse, options)

    const message = {
        ...botMsg,
        messageContextInfo: {
            ...botMsg.messageContextInfo,
            ...(options.allowBotAttribution === true ? {
                botMetadata: {
                    messageDisclaimerText: '',
                    botResponseId: responseId
                }
            } : {})
        }
    }

    return {
        message,
        messageId: generateMessageID()
    }
}

// Sends a rich HTML message using Baileys.
async function sendRichHtml(socket, jid, { id, title, html, source, trusted_sources, typename, allowBotAttribution } = {}, quoted, relayOptions = {}) {
    const { message, messageId } = generateRichHtmlContent(html, quoted, { id, title, source, trusted_sources, typename, allowBotAttribution })
    await socket.relayMessage(jid, message, { messageId, ...relayOptions })
    return { message, messageId }
}

// Helper to upload an unencrypted buffer to WhatsApp CDN.
async function uploadUnencryptedToWA(buffer, waUploadToServer, options = {}) {
    const crypto = require('crypto');
    const fs = require('fs');
    const path = require('path');
    const os = require('os');
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new TypeError('uploadUnencryptedToWA requires a non-empty Buffer');
    }
    if (typeof waUploadToServer !== 'function') {
        throw new TypeError('uploadUnencryptedToWA requires an upload function');
    }
    const sha256B64 = crypto.createHash('sha256').update(buffer).digest('base64');
    // random tmp name (Date.now() collided on parallel uploads) and the real
    // extension/type from the bytes, not a forced .png
    const detected = getFileType(buffer);
    // ext lands in a tmp filename: allowlist it, or ../../x escapes tmpdir
    const ext = /^[a-z0-9]{1,10}$/i.test(options.ext || '') ? options.ext.toLowerCase() : detected.ext;
    const mediaType = options.mediaType || (detected.mime.startsWith('image/') ? 'image' : undefined);
    if (!mediaType) {
        throw new TypeError(`uploadUnencryptedToWA: cannot infer media type for ${detected.mime}; pass options.mediaType`);
    }
    const tmpPath = path.join(os.tmpdir(), `wa_upload_${crypto.randomBytes(8).toString('hex')}.${ext}`);
    await fs.promises.writeFile(tmpPath, buffer, { flag: 'wx', mode: 0o600 });
    try {
        const result = await waUploadToServer(tmpPath, {
            mediaType,
            fileEncSha256B64: sha256B64,
            signal: options.signal,
            onProgress: options.onProgress
        });
        if (!result?.mediaUrl && !result?.directPath) {
            throw new Error('uploadUnencryptedToWA: upload returned no URL or directPath');
        }
        return {
            url: result.mediaUrl || getUrlFromDirectPath(result.directPath),
            directPath: result.directPath
        };
    } finally {
        try { await fs.promises.unlink(tmpPath); } catch (_) { }
    }
}

// ── Exports ───────────────────────────────────────────────────────────────────
module.exports = {
    JS_KEYWORDS,
    PYTHON_KEYWORDS,
    LANGUAGE_KEYWORDS,
    CodeHighlightType,
    RichSubMessageType,
    tokenizeCode,
    extractIE,
    buildRichContextInfo,
    buildUnifiedResponse,
    buildBotForwardedMessage,
    generateTableContent,
    generateListContent,
    generateCodeBlockContent,
    generateLatexContent,
    generateLatexImageContent,
    generateLatexInlineImageContent,
    generateMarkdownContent,
    generateRichHtmlContent,
    sendRichHtml,
    captureUnifiedResponse,
    generateUnifiedResponseContent,
    generateRichMessageContent,
    generateRichAIResponseContent,
    convertLatexToSvg,
    renderLatexToPng,
    convertLatexToPng,
    uploadUnencryptedToWA
}
