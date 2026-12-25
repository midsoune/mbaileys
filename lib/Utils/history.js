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
const Defaults_1 = require("../Defaults")
const { isGroupStatusAddon } = require("./group-status")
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
    bufferArray.length = 0
    // decompress; release the compressed copy before decoding so the
    // compressed + inflated + decoded forms are not all held at once
    const inflated = await inflateHistory(buffer)
    buffer = null
    const syncData = WAProto_1.proto.HistorySync.decode(inflated)
    return syncData
}

// #3394: personal statuses that have not expired yet, from the
// INITIAL_STATUS_V3 chunk the phone sends on link. They used to be
// dropped here, so a freshly linked device never saw them. Group
// statuses and addons (reactions etc.) are not personal posts and
// stay out; `ignore` posts are kept but marked read, like WA Web.
const personalStatuses = (posts) => {
    const cutoff = generics_1.unixTimestampSeconds() - Defaults_1.STATUS_EXPIRY_SECONDS
    const unique = new Map()
    for (const post of posts || []) {
        const key = post?.key
        const participant = post?.participant || key?.participant
        const timestamp = generics_1.toNumber(post?.messageTimestamp)
        if (!key?.id || !Number.isFinite(timestamp) || timestamp <= cutoff
            || WABinary_1.jidDecode(participant || undefined)?.user === '0') {
            continue
        }
        const author = participant ? WABinary_1.jidNormalizedUser(participant) : ''
        if (!key.fromMe && (!WABinary_1.jidDecode(author)?.user
            || !(WABinary_1.isLidUser(author) || WABinary_1.isPnUser(author)
                || WABinary_1.isHostedLidUser?.(author) || WABinary_1.isHostedPnUser?.(author)))) {
            continue
        }
        const content = messages_1.normalizeMessageContent(post.message)
        if (!post.message || !content || !messages_1.getContentType(content) || isGroupStatusAddon(post.message)) {
            continue
        }
        const groupStatus = Object.values(content).some(value => {
            const context = value && typeof value === 'object' ? value.contextInfo : undefined
            return context?.isGroupStatus
                || context?.statusAttributions?.some(entry => entry.type === WAProto_1.proto.StatusAttribution.Type.GROUP_STATUS)
        })
        if (groupStatus) {
            continue
        }
        unique.set(`${key.fromMe ? 'me' : author}:${key.id}`, {
            ...post,
            statusKind: 'personal',
            participant: author || undefined,
            key: { ...key, remoteJid: WABinary_1.STORIES_JID, participant: author || undefined },
            userReceipt: key.fromMe
                ? post.userReceipt?.filter(receipt => generics_1.toNumber(receipt.readTimestamp) > 0)
                : undefined,
            ...(post.ignore ? { status: WAProto_1.proto.WebMessageInfo.Status.READ } : {})
        })
    }
    return [...unique.values()].sort((a, b) => generics_1.toNumber(a.messageTimestamp) - generics_1.toNumber(b.messageTimestamp))
}

const processHistoryMessage = (item, logger) => {
    const messages = []
    const contacts = []
    const chats = []
    const lidPnMappings = []
    let statuses

    logger?.trace?.({ progress: item.progress }, 'processing history of type ' + item.syncType?.toString())

    // Extract LID-PN mappings for all sync types
    for (const m of item.phoneNumberToLidMappings || []) {
        if (m.lidJid && m.pnJid) {
            lidPnMappings.push({ lid: m.lidJid, pn: m.pnJid })
        }
    }

    switch (item.syncType) {
        case WAProto_1.proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3:
            if (item.statusV3Messages?.length) {
                statuses = personalStatuses(item.statusV3Messages)
            }
            break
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
        // #3394: unexpired personal statuses from before linking,
        // oldest first; only present when the chunk carried any
        ...(statuses?.length ? { statuses } : {}),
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
    personalStatuses,
    downloadAndProcessHistorySyncNotification,
    getHistoryMsg
}