"use strict"

const STORE_TYPE = 'baileys-message-security'
const STORE_ID = 'recent'
const MAX_ENTRIES = 5000
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const FLUSH_DELAY_MS = 250

const normalizeJid = jid => {
    if (typeof jid !== 'string' || !jid) return undefined
    return require('../WABinary').jidNormalizedUser(jid) || jid
}

// Message ids are only unique within a chat: every record is keyed by
// chat + id, so the same id in another chat can never overwrite (or
// satisfy) this chat's origin/sent record. A chat may be addressed by
// its PN or LID form, so origins are indexed under both forms.
const recordKey = (chat, id) => JSON.stringify([normalizeJid(chat) || null, id])

const hasIdentityMatch = (left, right) => {
    const normalizedLeft = left.filter(Boolean).map(normalizeJid)
    const normalizedRight = new Set(right.filter(Boolean).map(normalizeJid))
    return normalizedLeft.some(jid => normalizedRight.has(jid))
}

class MessageSecurityStore {
    #keys
    #logger
    #sent = new Map()
    #origins = new Map()
    #writeChain = Promise.resolve()
    #flushTimer

    constructor(keys, logger) {
        this.#keys = keys
        this.#logger = logger
        this.ready = this.#load()
    }

    async #load() {
        if (!this.#keys?.get) return
        try {
            const records = await this.#keys.get(STORE_TYPE, [STORE_ID])
            let state = records?.[STORE_ID]
            if (typeof state === 'string') state = JSON.parse(state)
            const now = Date.now()
            for (const [key, at] of Object.entries(state?.sent || {})) {
                if (typeof at !== 'number' || now - at > MAX_AGE_MS) continue
                // legacy entries were keyed by bare id (chat unknown): keep
                // them under a null chat until they expire, they can only
                // answer a chat-less hasSent() lookup
                let parsed
                try { parsed = JSON.parse(key) } catch { parsed = undefined }
                this.#sent.set(Array.isArray(parsed) ? key : recordKey(null, key), at)
            }
            for (const [key, entry] of Object.entries(state?.origins || {})) {
                if (entry && typeof entry.at === 'number' && now - entry.at <= MAX_AGE_MS &&
                    entry.chat && entry.author) {
                    // legacy entries were keyed by bare id: rekey from the
                    // chat recorded inside the entry itself
                    let parsed
                    try { parsed = JSON.parse(key) } catch { parsed = undefined }
                    const id = Array.isArray(parsed) ? parsed[1] : key
                    this.#indexOrigin(id, entry)
                }
            }
            this.#trim(this.#sent)
            this.#trim(this.#origins)
        } catch (error) {
            this.#logger?.warn?.({ err: error }, 'unable to load recent message-security metadata')
        }
    }

    #trim(map) {
        while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value)
    }

    #indexOrigin(id, entry) {
        for (const chat of [entry.chat, entry.chatAlt]) {
            if (!chat) continue
            const key = recordKey(chat, id)
            this.#origins.delete(key)
            this.#origins.set(key, entry)
        }
        this.#trim(this.#origins)
    }

    #rememberOrigin(id, chat, chatAlt, author, authorAlt, fromMe) {
        if (!id || !chat || !author) return
        this.#indexOrigin(id, {
            chat: normalizeJid(chat),
            chatAlt: normalizeJid(chatAlt),
            author: normalizeJid(author),
            authorAlt: normalizeJid(authorAlt),
            fromMe: !!fromMe,
            at: Date.now()
        })
    }

    #scheduleFlush() {
        if (!this.#keys?.set || this.#flushTimer) return
        this.#flushTimer = setTimeout(() => {
            this.#flushTimer = undefined
            this.#persist().catch(error =>
                this.#logger?.warn?.({ err: error }, 'unable to persist message-security metadata')
            )
        }, FLUSH_DELAY_MS)
        this.#flushTimer.unref?.()
    }

    async #persist() {
        if (!this.#keys?.set) return
        await this.ready
        const state = {
            version: 2,
            sent: Object.fromEntries(this.#sent),
            origins: Object.fromEntries(this.#origins)
        }
        this.#writeChain = this.#writeChain.catch(() => undefined).then(() =>
            this.#keys.set({ [STORE_TYPE]: { [STORE_ID]: JSON.stringify(state) } })
        )
        return this.#writeChain
    }

    async flush() {
        if (this.#flushTimer) {
            clearTimeout(this.#flushTimer)
            this.#flushTimer = undefined
        }
        await this.#persist()
    }

    async recordSent(id, chat, author, chatAlt, authorAlt) {
        if (!id) return
        await this.ready
        for (const form of [chat, chatAlt]) {
            if (!form) continue
            const key = recordKey(form, id)
            this.#sent.delete(key)
            this.#sent.set(key, Date.now())
        }
        if (!chat && !chatAlt) this.#sent.set(recordKey(null, id), Date.now())
        this.#trim(this.#sent)
        this.#rememberOrigin(id, chat, chatAlt, author, authorAlt, true)
        this.#scheduleFlush()
    }

    async hasSent(id, chat, chatAlt) {
        await this.ready
        if (chat || chatAlt) {
            return [chat, chatAlt].some(form => form && this.#sent.has(recordKey(form, id)))
        }
        // chat-less lookup (legacy callers): any chat's record answers,
        // plus legacy bare-id records loaded from an older store
        for (const key of this.#sent.keys()) {
            try { if (JSON.parse(key)[1] === id) return true } catch { /* not a record key */ }
        }
        return false
    }

    async rememberMessage(message, me) {
        await this.ready
        const key = message?.key
        const content = require('./messages').normalizeMessageContent(message?.message)
        if (!key?.id || !key.remoteJid || !content || content.protocolMessage ||
            content.reactionMessage || content.pollUpdateMessage) return
        const author = key.participant || (key.fromMe ? me?.id : key.remoteJid)
        const authorAlt = key.participantAlt || (key.fromMe ? me?.lid : key.remoteJidAlt)
        this.#rememberOrigin(key.id, key.remoteJid, key.remoteJidAlt, author, authorAlt, key.fromMe)
        if (key.fromMe) {
            for (const form of [key.remoteJid, key.remoteJidAlt]) {
                if (!form) continue
                const sentKey = recordKey(form, key.id)
                this.#sent.delete(sentKey)
                this.#sent.set(sentKey, Date.now())
            }
            this.#trim(this.#sent)
        }
        this.#scheduleFlush()
    }

    async isEditAuthorized(targetId, message, me) {
        return (await this.checkEditAuthorization(targetId, message, me)) === true
    }

    async checkEditAuthorization(targetId, message, me) {
        await this.ready
        const key = message?.key
        if (!key?.remoteJid) return undefined
        // only this chat's record for the id counts: an origin recorded
        // for the same id in another chat must not authorize this edit
        const origin = this.#origins.get(recordKey(key.remoteJid, targetId)) ||
            (key.remoteJidAlt ? this.#origins.get(recordKey(key.remoteJidAlt, targetId)) : undefined)
        if (!origin) return undefined
        if (!hasIdentityMatch(
            [origin.chat, origin.chatAlt],
            [key.remoteJid, key.remoteJidAlt]
        )) return false

        const originAuthors = [origin.author, origin.authorAlt]
        if (origin.fromMe) originAuthors.push(me?.id, me?.lid)
        const editAuthor = key.participant || (key.fromMe ? me?.id : key.remoteJid)
        const editAuthors = [editAuthor, key.participantAlt, key.remoteJidAlt]
        if (key.fromMe) editAuthors.push(me?.id, me?.lid)
        return hasIdentityMatch(originAuthors, editAuthors)
    }
}

const findUnknownReceiptIds = async (ids, store, chat, chatAlt) => {
    if (!store) return []
    const unknown = []
    for (const id of new Set(ids.filter(Boolean))) {
        if (!(await store.hasSent(id, chat, chatAlt))) unknown.push(id)
    }
    return unknown
}

module.exports = { MessageSecurityStore, findUnknownReceiptIds }
