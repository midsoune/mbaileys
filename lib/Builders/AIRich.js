"use strict"

// . . .
Object.defineProperty(exports, "__esModule", { value: true })
exports.AIRich = void 0

const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")
const generics_1 = require("../Utils/generics")
const messages_1 = require("../Utils/messages")
const richMessageUtils_1 = require("../Utils/rich-message-utils")

const splitAtWords = (text, chunkSize) => {
    const size = Math.max(1, Number(chunkSize) || 120)
    const chunks = []
    let start = 0
    while (start < text.length) {
        if (text.length - start <= size) {
            chunks.push(text.slice(start))
            break
        }
        let end = start + size
        const lastSpace = text.lastIndexOf(' ', end)
        if (lastSpace > start) end = lastSpace + 1
        chunks.push(text.slice(start, end))
        start = end
    }
    return chunks
}

const readUnified = richResponse => {
    const data = richResponse?.unifiedResponse?.data
    if (!data) return null
    try {
        return JSON.parse(Buffer.from(data).toString('utf8'))
    }
    catch {
        return null
    }
}

class AIRich {
    #client

    constructor(client, options = {}) {
        if (!client || typeof client.relayMessage !== 'function') {
            throw new TypeError('AIRich requires a socket with relayMessage')
        }
        this.#client = client
        // Meta AI bot attribution is impersonation: explicit opt-in only
        this._allowBotAttribution = options?.allowBotAttribution === true
        this._blocks = []
        this._responseId = (0, crypto_1.randomUUID)()
        this._lastMessageKey = null
    }

    addHeading(text) {
        if (typeof text !== 'string' || !text.trim()) throw new TypeError('addHeading(text) requires non-empty text')
        this._blocks.push({ type: 'heading', text })
        return this
    }

    addText(text) {
        if (typeof text !== 'string') throw new TypeError('addText(text) requires a string')
        this._blocks.push({ type: 'text', text })
        return this
    }

    addTable(rows) {
        if (!Array.isArray(rows) || !rows.length || rows.some(row => !Array.isArray(row))) {
            throw new TypeError('addTable(rows) requires a non-empty array of row arrays')
        }
        this._blocks.push({ type: 'table', rows: rows.map(row => [...row]) })
        return this
    }

    build() {
        if (!this._blocks.length) throw new Error('AIRich has no content to build')
        const prepared = (0, richMessageUtils_1.prepareRichResponseMessage)({
            richResponse: this._blocks.map(block => block.type === 'table' ? { table: block.rows } : { text: block.text }),
            noDonation: true,
            allowBotAttribution: this._allowBotAttribution
        })
        const richResponse = prepared?.richResponseMessage ||
            prepared?.botForwardedMessage?.message?.richResponseMessage
        if (!richResponse) throw new Error('AIRich could not compose the rich response')
        // A table carries no unifiedResponse by design (variant P renders
        // from submessages alone); only rewrite it when one exists.
        const unified = readUnified(richResponse)
        if (unified) {
            unified.response_id = this._responseId
            let sectionIndex = 0
            for (const block of this._blocks) {
                const section = unified.sections?.[sectionIndex]
                if (block.type === 'heading' && section?.view_model?.primitive) {
                    section.view_model.primitive.__typename = 'FOATextPrimitive'
                }
                sectionIndex += 1
            }
            richResponse.unifiedResponse.data = Buffer.from(JSON.stringify(unified))
        }
        const botMetadata = prepared.messageContextInfo?.botMetadata
        if (botMetadata) botMetadata.botResponseId = this._responseId
        return prepared
    }

    async send(jid, options = {}) {
        if (!jid) throw new TypeError('AIRich.send(jid) requires a target JID')
        const { quoted, messageId, ...relayOptions } = options
        const id = messageId || (0, generics_1.generateMessageID)(this.#client.user?.id || jid)
        const generated = (0, messages_1.generateWAMessageFromContent)(jid, this.build(), {
            logger: this.#client.logger,
            userJid: this.#client.user?.id,
            messageId: id,
            quoted,
            ...relayOptions
        })
        await this.#client.relayMessage(jid, generated.message, {
            ...relayOptions,
            messageId: generated.key.id
        })
        this._lastMessageKey = { remoteJid: jid, fromMe: true, id: generated.key.id }
        return { key: this._lastMessageKey, message: generated.message }
    }

    async sendEdit(jid, id, options = {}) {
        jid = jid ?? this._lastMessageKey?.remoteJid
        id = id ?? this._lastMessageKey?.id
        if (!jid) throw new Error('sendEdit requires a target JID')
        if (!id) throw new Error('sendEdit requires a message ID')
        const { quoted: _quoted, messageId, ...relayOptions } = options
        const editedMessage = this.build()
        const edit = (0, messages_1.generateWAMessageFromContent)(jid, this._allowBotAttribution ? {
            botForwardedMessage: {
                message: {
                    protocolMessage: {
                        key: { remoteJid: jid, fromMe: true, id },
                        type: WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                        editedMessage
                    }
                }
            }
        } : {
            protocolMessage: {
                key: { remoteJid: jid, fromMe: true, id },
                type: WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
                editedMessage
            }
        }, {
            logger: this.#client.logger,
            userJid: this.#client.user?.id,
            messageId: messageId || (0, generics_1.generateMessageID)(this.#client.user?.id || jid),
            ...relayOptions
        })
        await this.#client.relayMessage(jid, edit.message, {
            ...relayOptions,
            messageId: edit.key.id
        })
        return edit
    }

    async streamText(jid, text, { chunkSize = 120, intervalMs = 900, cursor = ' ▍', ...sendOptions } = {}) {
        if (!jid) throw new TypeError('streamText(jid, text) requires a JID')
        const chunks = (Array.isArray(text) ? text.map(String) : splitAtWords(String(text ?? ''), chunkSize))
            .filter(chunk => chunk.length > 0)
        if (!chunks.length || chunks.every(chunk => !chunk.trim())) {
            throw new TypeError('streamText(jid, text) requires non-empty text')
        }

        const waitMs = Math.max(300, Number(intervalMs) || 0)
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        let revealed = ''
        let edits = 0
        const block = { type: 'text', text: '' }
        this._blocks.push(block)

        for (let index = 0; index < chunks.length; index += 1) {
            revealed += chunks[index]
            block.text = index === chunks.length - 1 ? revealed : revealed + (cursor || '')
            if (index === 0) {
                await this.send(jid, sendOptions)
            }
            else {
                await wait(waitMs)
                await this.sendEdit(undefined, undefined, sendOptions)
                edits += 1
            }
        }
        return { key: this._lastMessageKey, text: revealed, edits }
    }
}
exports.AIRich = AIRich
