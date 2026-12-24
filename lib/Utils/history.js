"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const util_1 = require("util")
const zlib_1 = require("zlib")
const WAProto_1 = require("../../WAProto")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const generics_1 = require("./generics")
const messages_1 = require("./messages")
const messages_media_1 = require("./messages-media")
const { normalizeStickerList } = require("./stickers")
const inflatePromise = util_1.promisify(zlib_1.inflate)
// Bound both the download and the inflated history so a crafted sync
// payload cannot exhaust memory (zip bomb). Full history syncs are large,
// hence the generous but finite caps.
const MAX_HISTORY_DOWNLOAD_BYTES = 128 * 1024 * 1024
const MAX_HISTORY_INFLATED_BYTES = 256 * 1024 * 1024
const inflateHistory = (buffer) => inflatePromise(buffer, { maxOutputLength: MAX_HISTORY_INFLATED_BYTES })

const extractPnFromMessages = (messages) => {
    for (const msgItem of messages) {
        const message = msgItem.message
        // Only extract from outgoing messages (fromMe: true) in 1:1 chats
        // because userReceipt.userJid is the recipient's JID
        if (!message?.key?.fromMe || !message.userReceipt?.length) {
            continue
        }

        const userJid = message.userReceipt[0]?.userJid
        if (userJid && (WABinary_1.isPnUser?.(userJid) || WABinary_1.isHostedPnUser?.(userJid) || WABinary_1.isJidUser?.(userJid))) {
            return userJid
        }
    }

    return undefined
}

const downloadHistory = async (msg, options) => {
    const stream = await messages_media_1.downloadContentFromMessage(msg, 'md-msg-hist', { options })
    const bufferArray = []
    let downloaded = 0
    for await (const chunk of stream) {
        downloaded += chunk.length
        if (downloaded > MAX_HISTORY_DOWNLOAD_BYTES) {
            stream.destroy()
            throw new Error('history sync download exceeds the size limit')
        }
        bufferArray.push(chunk)
    }
    let buffer = Buffer.concat(bufferArray)
    // decompress buffer
    buffer = await inflateHistory(buffer)
    const syncData = WAProto_1.proto.HistorySync.decode(buffer)
    return syncData
}

const processHistoryMessage = (item, logger) => {
    const messages = []
    const contacts = []
    const chats = []
    const lidPnMappings = []

    logger?.trace?.({ progress: item.progress }, 'processing history of type ' + item.syncType?.toString())

    // Extract LID-PN mappings for all sync types
    for (const m of item.phoneNumberToLidMappings || []) {
        if (m.lidJid && m.pnJid) {
            lidPnMappings.push({ lid: m.lidJid, pn: m.pnJid })
        }
    }

    switch (item.syncType) {
        case WAProto_1.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP:
        case WAProto_1.proto.HistorySync.HistorySyncType.RECENT:
        
        case WAProto_1.proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND:
        case WAProto_1.proto.HistorySync.HistorySyncType.FULL:
        case WAProto_1.proto.HistorySync.HistorySyncType.ON_DEMAND:
            for (const chat of item.conversations || []) {
                contacts.push({
                    id: chat.id,
                    name: chat.displayName || chat.name || chat.username || undefined,
                    lid: chat.lidJid || chat.accountLid || undefined,
                    phoneNumber: chat.pnJid || undefined
                })

                const chatId = chat.id
                const isLid = WABinary_1.isLidUser?.(chatId) || WABinary_1.isHostedLidUser?.(chatId)
                const isPn = WABinary_1.isPnUser?.(chatId) || WABinary_1.isHostedPnUser?.(chatId) || WABinary_1.isJidUser?.(chatId)
                if (isLid && chat.pnJid) {
                    lidPnMappings.push({ lid: chatId, pn: chat.pnJid })
                } else if (isPn && chat.lidJid) {
                    lidPnMappings.push({ lid: chat.lidJid, pn: chatId })
                } else if (isLid && !chat.pnJid) {
                    // Fallback: extract PN from userReceipt in messages when pnJid is missing
                    const pnFromReceipt = extractPnFromMessages(chat.messages || [])
                    if (pnFromReceipt) {
                        lidPnMappings.push({ lid: chatId, pn: pnFromReceipt })
                    }
                }

                const msgs = chat.messages || []
                delete chat.messages
                for (const item of msgs) {
                    const message = item.message
                    messages.push(message)
                    if (!chat.messages?.length) {
                        // keep only the most recent message in the chat array
                        chat.messages = [{ message }]
                    }
                    if (!message.key.fromMe && !chat.lastMessageRecvTimestamp) {
                        chat.lastMessageRecvTimestamp = generics_1.toNumber(message.messageTimestamp)
                    }
                    if ((message.messageStubType === Types_1.WAMessageStubType.BIZ_PRIVACY_MODE_TO_BSP
                        || message.messageStubType === Types_1.WAMessageStubType.BIZ_PRIVACY_MODE_TO_FB)
                        && message.messageStubParameters?.[0]) {
                        contacts.push({
                            id: message.key.participant || message.key.remoteJid,
                            verifiedName: message.messageStubParameters?.[0]
                        })
                    }
                }
                chats.push({ ...chat })
            }
            break
        case WAProto_1.proto.HistorySync.HistorySyncType.PUSH_NAME:
            for (const c of item.pushnames) {
                contacts.push({ id: c.id, notify: c.pushname })
            }
            break
    }
    return {
        chats,
        contacts,
        messages,
        // Stickers of the account: recent (sent) and favorite. They arrive
        // with the pairing history and with a SEND_RECENT_STICKER_BOOTSTRAP
        // answer (NON_BLOCKING_DATA); favorites also sync live in app-state.
        recentStickers: normalizeStickerList(item.recentStickers),
        favoriteStickers: normalizeStickerList(item.favoriteStickers, { isFavorite: true }),
        lidPnMappings,
        syncType: item.syncType,
        progress: item.progress,
        peerDataRequestSessionId: item.peerDataRequestSessionId,
        nctSalt: item.nctSalt ? new Uint8Array(item.nctSalt) : undefined
    }
}

const downloadAndProcessHistorySyncNotification = async (msg, options, logger) => {
    let historyMsg
    if (msg.initialHistBootstrapInlinePayload) {
        if (msg.initialHistBootstrapInlinePayload.length > MAX_HISTORY_DOWNLOAD_BYTES) {
            throw new Error('history sync payload exceeds the size limit')
        }
        historyMsg = WAProto_1.proto.HistorySync.decode(await inflateHistory(msg.initialHistBootstrapInlinePayload))
    } else {
        historyMsg = await downloadHistory(msg, options)
    }
    return processHistoryMessage(historyMsg, logger)
}

const getHistoryMsg = (message) => {
    const normalizedContent = !!message ? messages_1.normalizeMessageContent(message) : undefined
    const anyHistoryMsg = normalizedContent?.protocolMessage?.historySyncNotification
    return anyHistoryMsg
}

module.exports = {
    downloadHistory,
    processHistoryMessage,
    downloadAndProcessHistorySyncNotification,
    getHistoryMsg
}