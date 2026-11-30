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
            for (const [id, at] of Object.entries(state?.sent || {})) {
                if (typeof at === 'number' && now - at <= MAX_AGE_MS) this.#sent.set(id, at)
            }
            for (const [id, entry] of Object.entries(state?.origins || {})) {
                if (entry && typeof entry.at === 'number' && now - entry.at <= MAX_AGE_MS &&
                    entry.chat && entry.author) {
                    this.#origins.set(id, entry)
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

    #rememberOrigin(id, chat, chatAlt, author, authorAlt, fromMe) {
        if (!id || !chat || !author) return
        this.#origins.delete(id)
        this.#origins.set(id, {
            chat: normalizeJid(chat),
            chatAlt: normalizeJid(chatAlt),
            author: normalizeJid(author),
            authorAlt: normalizeJid(authorAlt),
            fromMe: !!fromMe,
            at: Date.now()
        })
        this.#trim(this.#origins)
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
            version: 1,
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
        this.#sent.delete(id)
        this.#sent.set(id, Date.now())
        this.#trim(this.#sent)
        this.#rememberOrigin(id, chat, chatAlt, author, authorAlt, true)
        this.#scheduleFlush()
    }

    async hasSent(id) {
        await this.ready
        return this.#sent.has(id)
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
            this.#sent.delete(key.id)
            this.#sent.set(key.id, Date.now())
            this.#trim(this.#sent)
        }
        this.#scheduleFlush()
    }

    async isEditAuthorized(targetId, message, me) {
        return (await this.checkEditAuthorization(targetId, message, me)) === true
    }

    async checkEditAuthorization(targetId, message, me) {
        await this.ready
        const origin = this.#origins.get(targetId)
        const key = message?.key
        if (!origin || !key?.remoteJid) return undefined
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

const findUnknownReceiptIds = async (ids, store) => {
    if (!store) return []
    const unknown = []
    for (const id of new Set(ids.filter(Boolean))) {
        if (!(await store.hasSent(id))) unknown.push(id)
    }
    return unknown
}

module.exports = { MessageSecurityStore, findUnknownReceiptIds }
