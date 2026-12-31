"use strict"

// Original #3604: finish an interrupted history sync after a restart.
// WhatsApp sends the chat history of a new login in chunks. The notification
// of a chunk is kept in the credentials (`creds.pendingHistoryMessages`)
// until the chunk is finished: the app has its `messaging-history.set`
// event, its message secrets are saved, and the phone got the history sync
// receipt. If the connection ends before that, the next login processes the
// chunk again (it can arrive twice), at most three starts in total, and it
// ends once a logout was sent. Notifications larger than 64 KiB, which have
// the history inside, are processed as before but not kept.
//
// Apps must save the credentials on every `creds.update`, as before, and a
// custom store must keep credential fields it doesn't know.

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const generics_1 = require("./generics")
const { whenEventSent } = require("./due-events")

// Largest notification that is kept. Only one with the history inside gets
// near it, and creds are saved often.
const MAX_KEPT_NOTIFICATION_BYTES = 64 * 1024

// How often a chunk is started, the first time included
const MAX_STARTS = 3

const { HISTORY_SYNC_NOTIFICATION } = WAProto_1.proto.Message.ProtocolMessage.Type

// A replacement socket can receive its first chunk while the previous one
// still saves its secrets.
const sessions = new WeakMap()

const sessionFor = (creds) => {
    let session = sessions.get(creds)
    if (!session) {
        session = {}
        sessions.set(creds, session)
    }
    return session
}

// The kept notification bytes, from whatever shape a creds store handed back
// (Buffer/Uint8Array, a byte array, base64, or a JSON-serialised Buffer).
const notificationBytes = (notification) => {
    if (notification instanceof Uint8Array) return notification
    if (Array.isArray(notification)) return Uint8Array.from(notification)
    if (typeof notification === 'string') return Buffer.from(notification, 'base64')
    if (notification?.type === 'Buffer' && Array.isArray(notification.data)) {
        return Uint8Array.from(notification.data)
    }
    if (notification?.type === 'Buffer' && typeof notification.data === 'string') {
        return Buffer.from(notification.data, 'base64')
    }
    return undefined
}

// Keeps the notification of every history chunk in the credentials until the
// app has the chunk and the phone knows. Context:
// { creds, ev, logger, secrets, shouldSync, isOwnJid, sendReceipt, upsert }
class PendingHistory {
    constructor(context) {
        this.context = context
        this.open = new Set()
        this.session = sessionFor(context.creds)
        this.isLoggedIn = false
        this.isCaughtUp = false
    }

    // Asks the app about a new notification and keeps it. Gives `undefined`
    // for any other message, `false` for a chunk the app doesn't want.
    receive({ key, message, messageTimestamp }) {
        const { creds, logger, shouldSync } = this.context
        // lazy: history.js reaches Defaults/libsignal, a top-level require
        // here would join that cycle
        const { getHistoryMsg } = require("./history")
        const notification = key.fromMe && message ? getHistoryMsg(message) : undefined
        if (!notification) return undefined
        try {
            const { PROCESSABLE_HISTORY_TYPES } = require("../Defaults")
            if ((typeof shouldSync === 'function' && !shouldSync(notification)) ||
                !PROCESSABLE_HISTORY_TYPES.includes(notification.syncType)) {
                return false
            }
        } catch (err) {
            logger.error({ err, msgId: key.id }, 'shouldSyncHistoryMessage failed, the history is not processed')
            return false
        }

        const id = key.id
        if (!this.isActive(this.session) || this.open.has(id)) return true
        const bytes = WAProto_1.proto.Message.HistorySyncNotification.encode(notification).finish()
        if (bytes.length > MAX_KEPT_NOTIFICATION_BYTES) return true
        const starts = (creds.pendingHistoryMessages?.find(entry => entry.key.id === id)?.starts ?? 0) + 1
        this.update(id, {
            key: { remoteJid: WABinary_1.jidNormalizedUser(key.remoteJid), fromMe: true, id },
            messageTimestamp: generics_1.toNumber(messageTimestamp),
            notification: Buffer.from(bytes),
            starts
        })
        return true
    }

    // Processes a chunk. It is finished in the background, as nothing else
    // depends on that.
    async process(msg, type, isResumed = false) {
        const { open, session } = this
        if (!this.isActive(session)) return
        const id = msg.key.id
        const isOpen = open.has(id)
        let isReported = false
        const chunk = {
            isResumed,
            hasReported: () => !!session.reported,
            assertActive: () => {
                if (!this.isActive(session)) {
                    throw new boom_1.Boom('Logged out', { statusCode: Types_1.DisconnectReason.loggedOut })
                }
            },
            onReported: (isConversationSync) => {
                isReported = true
                session.reported = session.reported || isConversationSync
                void this.finish(msg, session, isConversationSync)
            },
            onDuplicate: () => {
                // the first one finishes it, or did so already and the phone missed the receipt
                if (!isOpen) void this.finish(msg, session, false)
            },
            onFailed: () => {
                if (!isReported && !isOpen) open.delete(id)
            }
        }
        open.add(id)
        await this.context.upsert(msg, type, chunk)
    }

    // Goes on after a login with what was left, one chunk at a time.
    async resume() {
        if (!this.isLoggedIn || !this.isCaughtUp) return
        this.isCaughtUp = false
        const { creds, isOwnJid, logger } = this.context
        const { open, session } = this
        for (const entry of [...(creds.pendingHistoryMessages ?? [])]) {
            if (!this.isActive(session) || !this.isLoggedIn) return
            const id = entry.key.id
            // finished or started again meanwhile
            if (open.has(id) || !creds.pendingHistoryMessages?.includes(entry)) continue
            const { key, messageTimestamp, notification, starts } = entry
            try {
                if (!isOwnJid(key.remoteJid)) throw new Error('it belongs to another account')
                // only the receipt for the phone is missing
                if (creds.processedHistoryMessages?.some(other => other.key.id === id)) {
                    void this.finish(entry, session, false)
                    continue
                }

                if (starts >= MAX_STARTS) throw new Error('it was started too often')
                const bytes = notificationBytes(notification)
                if (!bytes?.length) throw new Error('its notification is missing')
                const historySyncNotification =
                    WAProto_1.proto.Message.HistorySyncNotification.decode(bytes)
                const message = { protocolMessage: { type: HISTORY_SYNC_NOTIFICATION, historySyncNotification } }
                const msg = { key: { ...key }, messageTimestamp, message }
                this.update(id, { ...entry, starts: starts + 1 })
                await this.process(msg, 'append', true).catch(err =>
                    logger.error({ err, msgId: id }, 'failed to process a history chunk again')
                )
            } catch (err) {
                logger.warn({ err, msgId: id }, 'dropped a history notification')
                this.update(id)
            }
        }
    }

    onLogin() {
        this.isLoggedIn = true
        if (!this.isActive(this.session)) {
            this.open = new Set()
            this.session = sessionFor(this.context.creds)
        }

        void this.resume()
    }

    // Can come before `onLogin`. Earlier would be too early: what is sent
    // again comes first.
    onCaughtUp() {
        this.isCaughtUp = true
        void this.resume()
    }

    onConnectionEnd(isLogout) {
        this.isLoggedIn = this.isCaughtUp = false
        if (isLogout) this.clear(this.session)
    }

    // Everything goes on until the logout was sent, so there is nothing to
    // undo when that fails.
    async logout(send) {
        const { session } = this
        await send()
        this.clear(session)
    }

    isActive(session) {
        return sessions.get(this.context.creds) === session
    }

    clear(session) {
        const { creds } = this.context
        if (!this.isActive(session)) return
        sessions.delete(creds)
        if (creds.pendingHistoryMessages?.length) this.emit({ pendingHistoryMessages: [] })
    }

    // Confirms a chunk once the app has its event and its secrets are
    // saved. Never throws.
    async finish(msg, session, isConversationSync) {
        const { creds, ev, logger, secrets, sendReceipt } = this.context
        const { key, messageTimestamp } = msg
        const id = key.id
        await Promise.all([whenEventSent(ev), secrets.whenSaved()])
        if (!this.isActive(session)) return
        const isConfirmed =
            this.isLoggedIn &&
            (await sendReceipt(msg).then(
                () => true,
                (error) => {
                    logger.error({ error, msgId: id }, 'failed to send history sync receipt')
                    return false
                }
            ))
        if (!this.isActive(session)) return
        this.open.delete(id)
        const processed = isConversationSync && {
            processedHistoryMessages: [...(creds.processedHistoryMessages || []), { key, messageTimestamp }]
        }
        // without a receipt the entry stays, and the next login sends it
        if (isConfirmed) this.update(id, undefined, processed)
        else if (processed) this.emit(processed)
    }

    // Replaces or removes the entry of a chunk. Reads and changes the list
    // at once, so chunks can't undo each other.
    update(id, entry, processed) {
        const { pendingHistoryMessages: old = [] } = this.context.creds
        const list = old.filter(other => other.key.id !== id)
        if (entry) list.push(entry)
        const isChanged = !!entry || list.length !== old.length
        if (isChanged || processed) {
            this.emit({ ...processed, ...(isChanged && { pendingHistoryMessages: list }) })
        }
    }

    emit(update) {
        try {
            this.context.ev.emit('creds.update', update)
        } catch (err) {
            this.context.logger.error({ err }, 'a listener failed on the credentials')
        }
    }
}

module.exports = {
    MAX_KEPT_NOTIFICATION_BYTES,
    PendingHistory
}
