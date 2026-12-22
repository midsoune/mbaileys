"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.CFCBuilder = exports.CFC = void 0

const crypto_1 = require("crypto")
const zlib_1 = require("zlib")
const util_1 = require("util")
const WAProto_1 = require("../../WAProto")
const Utils_1 = require("../Utils")

const deflateAsync = (0, util_1.promisify)(zlib_1.deflate)
const GROUP_HISTORY_HKDF_INFO = Buffer.from('Group History')
const GROUP_HISTORY_HMAC_LENGTH = 10

const assertString = (value, name) => {
    if (typeof value !== 'string' || !value.trim()) {
        throw new TypeError(`${name} is required`)
    }
}

const USER_SERVERS = new Set(['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid', 'c.us'])
const assertParticipant = participant => {
    assertString(participant, 'participant')
    const server = participant.split('@')[1]?.split(':')[0]
    if (!USER_SERVERS.has(server)) {
        throw new TypeError(`participant must be a user JID, got: ${participant}`)
    }
    return participant
}
const bareUser = jid => typeof jid === 'string'
    ? jid.replace(/:\d+@/, '@').replace('@c.us', '@s.whatsapp.net').replace('@hosted.lid', '@lid').replace('@hosted', '@s.whatsapp.net')
    : jid

const assertTimestamp = value => {
    const timestamp = Number(value)
    if (!Number.isSafeInteger(timestamp) || timestamp <= 0) {
        throw new TypeError('timestamp must be a positive Unix timestamp in seconds')
    }
    return timestamp
}

const encodeGroupHistory = messages => {
    const normalizedMessages = messages.map(message => WAProto_1.proto.WebMessageInfo.fromObject({
        key: {
            remoteJid: message.key?.remoteJid,
            fromMe: !!message.key?.fromMe,
            id: message.key?.id,
            participant: message.key?.participant || message.participant
        },
        message: message.message,
        messageTimestamp: Number(message.messageTimestamp),
        participant: message.participant || message.key?.participant,
        pushName: message.pushName,
        status: message.status ?? WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK
    }))
    return Buffer.from(WAProto_1.proto.GroupHistory.encode({ messages: normalizedMessages }).finish())
}

const encryptGroupHistory = plaintext => {
    const mediaKey = (0, crypto_1.randomBytes)(32)
    const expanded = Buffer.from(crypto_1.hkdfSync('sha256', mediaKey, Buffer.alloc(0), GROUP_HISTORY_HKDF_INFO, 80))
    const iv = expanded.subarray(0, 16)
    const encryptionKey = expanded.subarray(16, 48)
    const macKey = expanded.subarray(48, 80)
    const cipher = (0, crypto_1.createCipheriv)('aes-256-cbc', encryptionKey, iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const mac = (0, crypto_1.createHmac)('sha256', macKey)
        .update(iv)
        .update(ciphertext)
        .digest()
        .subarray(0, GROUP_HISTORY_HMAC_LENGTH)
    const encryptedFile = Buffer.concat([ciphertext, mac])
    return {
        mediaKey,
        fileSha256: (0, crypto_1.createHash)('sha256').update(plaintext).digest(),
        fileEncSha256: (0, crypto_1.createHash)('sha256').update(encryptedFile).digest(),
        encryptedFile
    }
}

const decorateMessage = (info, builder) => {
    const methods = {
        addText: (...args) => builder.addText(...args),
        addImage: (...args) => builder.addImage(...args),
        addRaw: (...args) => builder.addRaw(...args),
        addReaction: (emoji, options) => builder.addReaction(info, emoji, options),
        send: (...args) => builder.send(...args)
    }
    for (const [name, method] of Object.entries(methods)) {
        Object.defineProperty(info, name, { value: method, enumerable: false, configurable: true })
    }
    Object.defineProperty(info, 'builder', { value: builder, enumerable: false, configurable: true })
    return info
}

class CFC {
    constructor(sock, options = {}) {
        if (!sock) throw new TypeError('CFC requires a Baileys socket')
        this.sock = sock
        this.options = options
    }

    builder(options = {}) {
        return new CFCBuilder(this.sock, { ...this.options, ...options })
    }
}
exports.CFC = CFC

class CFCBuilder {
    constructor(sock, options = {}) {
        if (!sock || typeof sock.uploadGroupHistory !== 'function' || typeof sock.sendGroupHistory !== 'function') {
            throw new TypeError('CFCBuilder requires a socket with uploadGroupHistory and sendGroupHistory')
        }
        this.sock = sock
        // Participant attribution inside a fabricated history bundle cannot
        // be cryptographically verified. By default every attributed
        // participant must be a current group member (checked at send);
        // history from members who already left needs this explicit opt-in.
        this.allowUnverifiedParticipants = options?.allowUnverifiedParticipants === true
        this.messages = []
        this.reactions = []
        this.byId = new Map()
    }

    _quoteContext(quoted) {
        if (!quoted) return undefined
        if (typeof quoted === 'string') {
            const found = this.byId.get(quoted)
            if (!found) throw new Error(`quoted messageId is not in this builder: ${quoted}`)
            return {
                stanzaId: quoted,
                participant: found.participant,
                quotedMessage: found.message
            }
        }
        const key = quoted.key || {}
        const id = key.id || quoted.id
        let participant = key.participant || quoted.participant
        let message = quoted.message
        if (id && this.byId.has(id)) {
            const found = this.byId.get(id)
            participant ||= found.participant
            message ||= found.message
        }
        if (!id || !participant || !message) {
            throw new TypeError('quoted needs id, participant, and message, or a messageId in this builder')
        }
        return { stanzaId: id, participant, quotedMessage: message }
    }

    addRaw({ participant, timestamp, message, fromMe = false, messageId, pushName } = {}) {
        assertParticipant(participant)
        const messageTimestamp = assertTimestamp(timestamp)
        if (!message || typeof message !== 'object' || Array.isArray(message)) {
            throw new TypeError('message must be a Proto.IMessage object')
        }
        if ('fromMe' in message || 'participant' in message || 'messageTimestamp' in message) {
            throw new TypeError('fromMe, participant, and messageTimestamp belong in addRaw options')
        }
        const id = messageId || (0, crypto_1.randomBytes)(8).toString('hex').toUpperCase()
        if (this.byId.has(id)) throw new Error(`duplicate messageId in this builder: ${id}`)
        const info = {
            key: { remoteJid: null, fromMe: !!fromMe, id, participant },
            message,
            messageTimestamp,
            participant,
            pushName,
            status: WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK
        }
        this.messages.push(info)
        this.byId.set(id, info)
        return decorateMessage(info, this)
    }

    addText(text, { participant, timestamp, fromMe = false, messageId, pushName, quoted = null } = {}) {
        if (typeof text !== 'string') throw new TypeError('text must be a string')
        const message = { extendedTextMessage: { text } }
        if (quoted) message.extendedTextMessage.contextInfo = this._quoteContext(quoted)
        return this.addRaw({ participant, timestamp, fromMe, messageId, pushName, message })
    }

    async addImage(source, { participant, timestamp, fromMe = false, messageId, pushName, caption, quoted = null } = {}) {
        assertParticipant(participant)
        assertTimestamp(timestamp)
        if (source == null) throw new TypeError('image source is required')
        const isImageHandle = source && typeof source === 'object' && !Buffer.isBuffer(source) &&
            !(source instanceof Uint8Array) && (source.directPath || source.url)
        const prepared = isImageHandle
            ? source
            : (await Utils_1.prepareWAMessageMedia({ image: source }, {
                upload: this.sock.waUploadToServer,
                logger: this.sock.logger
            }))?.imageMessage
        if (!prepared) throw new Error('Could not prepare group-history image')
        const imageMessage = { ...prepared }
        if (typeof caption === 'string') imageMessage.caption = caption
        if (quoted) imageMessage.contextInfo = { ...(imageMessage.contextInfo || {}), ...this._quoteContext(quoted) }
        return this.addRaw({
            participant,
            timestamp,
            fromMe,
            messageId,
            pushName,
            message: { imageMessage }
        })
    }

    addReaction(target, emoji, { participant, timestamp, fromMe = false, messageId, pushName } = {}) {
        if (typeof emoji !== 'string' || !emoji) throw new TypeError('emoji must be a non-empty string')
        assertParticipant(participant)
        const messageTimestamp = assertTimestamp(timestamp)
        const info = typeof target === 'string' ? this.byId.get(target) : target
        if (!info || !info.key?.id) throw new TypeError('reaction target must be a message in this builder')
        const id = messageId || (0, crypto_1.randomBytes)(8).toString('hex').toUpperCase()
        if (this.byId.has(id)) throw new Error(`duplicate messageId in this builder: ${id}`)
        // same WebMessageInfo shape as addRaw: without key/messageTimestamp
        // the encoded reaction lost its id and carried a NaN timestamp
        const reaction = {
            key: { remoteJid: null, fromMe: !!fromMe, id, participant },
            message: {
                reactionMessage: {
                    key: {
                        remoteJid: null,
                        fromMe: !!info.key.fromMe,
                        id: info.key.id,
                        participant: info.participant || info.key.participant
                    },
                    text: emoji,
                    senderTimestampMs: messageTimestamp * 1000
                }
            },
            messageTimestamp,
            participant,
            pushName,
            status: WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK
        }
        this.reactions.push(reaction)
        this.byId.set(id, reaction)
        return decorateMessage(info, this)
    }

    build() {
        return [...this.messages]
    }

    materialize(groupJid) {
        assertString(groupJid, 'groupJid')
        return [...this.messages].reverse().map(message => ({
            ...message,
            key: { ...message.key, remoteJid: groupJid }
        }))
    }

    async _verifyParticipants(groupJid) {
        const attributed = [...this.messages, ...this.reactions]
        const me = [this.sock.user?.id, this.sock.user?.lid,
            this.sock.authState?.creds?.me?.id, this.sock.authState?.creds?.me?.lid]
            .filter(Boolean).map(bareUser)
        for (const entry of attributed) {
            const isMe = me.includes(bareUser(entry.participant))
            if (!!entry.key?.fromMe !== isMe) {
                throw new Error(
                    `CFC: fromMe=${!!entry.key?.fromMe} does not match participant ${entry.participant}`)
            }
        }
        if (this.allowUnverifiedParticipants) return
        if (typeof this.sock.groupMetadata !== 'function') {
            throw new Error(
                'CFC: cannot verify participant attribution (sock.groupMetadata unavailable) -- ' +
                'refusing to send; pass { allowUnverifiedParticipants: true } to opt in explicitly')
        }
        const metadata = await this.sock.groupMetadata(groupJid)
        const members = new Set((metadata?.participants || [])
            .flatMap(member => [member.id, member.lid, member.jid, member.phoneNumber])
            .filter(Boolean).map(bareUser))
        if (!members.size) {
            throw new Error('CFC: group roster unavailable, refusing to send unverified participant attribution')
        }
        for (const entry of attributed) {
            if (!members.has(bareUser(entry.participant)) && !me.includes(bareUser(entry.participant))) {
                throw new Error(
                    `CFC: participant ${entry.participant} is not a current member of ${groupJid} -- ` +
                    'refusing to attribute history to them; pass { allowUnverifiedParticipants: true } ' +
                    'only for history from members who already left')
            }
        }
    }

    async send(groupJid, targetJid) {
        assertString(groupJid, 'groupJid')
        assertString(targetJid, 'targetJid')
        if (!this.messages.length) throw new Error('Cannot send an empty group-history bundle')
        await this._verifyParticipants(groupJid)

        const messages = this.materialize(groupJid)
        const reactions = this.reactions.map(reaction => ({
            ...reaction,
            key: { ...reaction.key, remoteJid: groupJid },
            message: {
                ...reaction.message,
                reactionMessage: {
                    ...reaction.message.reactionMessage,
                    key: { ...reaction.message.reactionMessage.key, remoteJid: groupJid }
                }
            }
        }))
        const allMessages = [...messages, ...reactions]
        const encoded = encodeGroupHistory(allMessages)
        const compressed = await deflateAsync(encoded) // official Android bundles are zlib-compressed
        const encrypted = encryptGroupHistory(compressed)
        const mediaKeyTimestamp = Math.floor(Date.now() / 1000)
        const uploaded = await this.sock.uploadGroupHistory(encrypted.encryptedFile, encrypted.fileEncSha256)
        if (!uploaded?.directPath) throw new Error('Group-history upload returned no direct path')

        const timestamps = allMessages.map(message => Number(message.messageTimestamp)).filter(timestamp => timestamp > 0)
        const oldestTimestamp = timestamps.length ? Math.min(...timestamps) : mediaKeyTimestamp
        const media = {
            mimetype: 'application/protobuf',
            fileSha256: encrypted.fileSha256,
            mediaKey: encrypted.mediaKey,
            fileEncSha256: encrypted.fileEncSha256,
            directPath: uploaded.directPath,
            mediaKeyTimestamp
        }
        const metadata = {
            historyReceivers: [targetJid],
            messageCount: messages.length,
            oldestMessageTimestampInWindow: oldestTimestamp
        }
        const result = await this.sock.sendGroupHistory(groupJid, targetJid, { media, metadata })
        return {
            ...result,
            group: groupJid,
            target: targetJid,
            messages: messages.length,
            reactions: reactions.length,
            media,
            metadata,
            encodedBytes: encoded.length,
            compressedBytes: compressed.length
        }
    }
}
exports.CFCBuilder = CFCBuilder
