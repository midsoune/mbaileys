"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const LRUCache_1 = require("lru-cache")
const { OnDemandLRU } = require("./bounded-lru")
const { stringifyMessageIdentity } = require("./message-identity")

// Default number of sent messages kept in memory for retry receipts. Matches whatsmeow's `recentMessagesSize` ring.
const DEFAULT_RECENT_MESSAGE_CACHE_SIZE = 256

// Timeout for session recreation - 1 hour
const RECREATE_SESSION_TIMEOUT = 60 * 60 * 1000 // 1 hour in milliseconds

const PHONE_REQUEST_DELAY = 3000

const MESSAGE_KEY_SEPARATOR = ':'
// Upstream #3125: group payloads handed over between sockets of one linked
// account, keyed by an opt-in scope object the caller reuses on reconnect.
const groupHandoffs = new WeakMap()
const isGroupEntry = ([key]) =>
    key.slice(0, key.lastIndexOf(MESSAGE_KEY_SEPARATOR)).endsWith('@g.us')

// Retry reason codes matching WhatsApp Web's Signal error codes (upstream #3113)
const RetryReason = {
    UnknownError: 0,
    SignalErrorNoSession: 1,
    SignalErrorInvalidKey: 2,
    SignalErrorInvalidMessage: 4,
    SignalErrorInvalidSignature: 5,
    SignalErrorFutureMessage: 6,
    SignalErrorBadMac: 7,
    SignalErrorInvalidSession: 8
}

class MessageRetryManager {
    constructor(logger, maxMsgRetryCount, recentMessageCache = {}) {
        this.logger = logger
        let max = DEFAULT_RECENT_MESSAGE_CACHE_SIZE
        const { maxMessages, ttlMs } = recentMessageCache
        if (maxMessages !== undefined) {
            if (Number.isFinite(maxMessages) && maxMessages >= 1) {
                max = Math.floor(maxMessages)
            }
            else {
                logger.warn({ maxMessages }, 'invalid recentMessageCache.maxMessages, using the default')
            }
        }
        const ttl = ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs > 0 ? Math.ceil(ttlMs) : undefined
        // F10: eviction/expiry must also drop the id index, or it leaks one entry per message ever sent despite the payload cap.
        this.recentMessagesMap = new LRUCache_1.LRUCache({
            max,
            ...(ttl ? { ttl, ttlAutopurge: true } : {}),
            dispose: (_value, keyStr) => {
                const id = keyStr.slice(keyStr.lastIndexOf(MESSAGE_KEY_SEPARATOR) + 1)
                const keys = this.messageKeyIndex?.get(id)
                keys?.delete(keyStr)
                if (keys && !keys.size) this.messageKeyIndex.delete(id)
            }
        })
        // Chat and message IDs of messages sent as group status addons. Kept separately so retries can still carry
        // `is_group_status` after the cached payload is evicted. (#3124)
        this.groupStatusIds = new OnDemandLRU(5000, {
            ttl: 24 * 60 * 60 * 1000,
            ttlAutopurge: true
        })
        // Restricted retry audiences: chat+id -> array of intended recipient JIDs, or null when nobody but me may get a resend
        // (personalized SPR content cannot be resent from one stored copy).
        this.retryAudiences = new OnDemandLRU(1024, {
            ttl: 24 * 60 * 60 * 1000,
            ttlAutopurge: true
        })
        this.sessionRecreateHistory = new OnDemandLRU(5000, {
            ttl: RECREATE_SESSION_TIMEOUT * 2,
            ttlAutopurge: true
        })
        // #3305: base key of the session a message was retried under, saved at retry 2 and compared on later retries: the same
        // base key again means the session never advanced (broken), so the caller deletes it and fetches fresh pre-keys. Keyed by the
        this.baseKeys = new OnDemandLRU(1024, {
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true
        })
        this.retryCounters = new OnDemandLRU(10000, {
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true,
            updateAgeOnGet: true
        }) // 15 minutes TTL
        this.pendingPhoneRequests = {}
        this.maxMsgRetryCount = 5
        this.statistics = {
            totalRetries: 0,
            successfulRetries: 0,
            failedRetries: 0,
            mediaRetries: 0,
            sessionRecreations: 0,
            phoneRequests: 0
        }
        this.maxMsgRetryCount = maxMsgRetryCount
        this.messageKeyIndex = new Map()
        // Upstream #3125: restore group payloads from the previous socket of
        // the same linked account (opt-in via recentMessageCache.groupReconnectScope).
        this.groupScope = recentMessageCache.groupReconnectScope
        if (this.groupScope) {
            const previous = groupHandoffs.get(this.groupScope)
            if (previous) {
                const snapshot = 'active' in previous ? previous.active.snapshotGroups() : previous.snapshot
                this.recentMessagesMap.load(snapshot.messages)
                this.groupStatusIds.load(snapshot.status)
                for (const key of this.recentMessagesMap.keys()) {
                    this.indexRecentMessage(key.slice(key.lastIndexOf(MESSAGE_KEY_SEPARATOR) + 1), key)
                }
            }
            groupHandoffs.set(this.groupScope, { active: this })
        }
    }
    snapshotGroups() {
        return {
            messages: this.recentMessagesMap.dump().filter(isGroupEntry),
            status: this.groupStatusIds.dump().filter(isGroupEntry)
        }
    }
    // Add a recent message to the cache for retry handling
    addRecentMessage(to, id, message, options) {
        const key = { to, id }
        const keyStr = this.keyToString(key)
        this.recentMessagesMap.set(keyStr, {
            message,
            timestamp: Date.now(),
            ...(options?.groupStatus ? { groupStatus: true } : {})
        })
        if (options?.recipients !== undefined) {
            this.restrictRetry(to, id, options.recipients)
        }
        if (options?.groupStatus) {
            this.groupStatusIds.set(keyStr, true)
        }
        this.indexRecentMessage(id, keyStr)
        this.logger.debug(`Added message to retry cache: ${to}/${id}`)
    }
    // Drop a message from the cache, e.g. once it is revoked, so a later retry receipt cannot resend its content
    deleteRecentMessage(to, id) {
        const keyStr = this.keyToString({ to, id })
        // A revoke started on the previous socket may finish after its
        // replacement took the snapshot. (#3125)
        const handoff = this.groupScope && groupHandoffs.get(this.groupScope)
        if (handoff && 'snapshot' in handoff) {
            handoff.snapshot.messages = handoff.snapshot.messages.filter(([key]) => key !== keyStr)
        }
        else if (handoff && 'active' in handoff && handoff.active !== this) {
            handoff.active.deleteRecentMessage(to, id)
        }
        this.recentMessagesMap.delete(keyStr)
        const keys = this.messageKeyIndex?.get(id)
        keys?.delete(keyStr)
        if (keys && !keys.size) this.messageKeyIndex.delete(id)
    }
    // #3685: the same ID can be sent to several chats; the index keeps every
    // chat it was sent to, so a bare ID never evicts another chat's copy
    indexRecentMessage(id, keyStr) {
        const keys = this.messageKeyIndex.get(id) || new Set()
        keys.add(keyStr)
        this.messageKeyIndex.set(id, keys)
    }
    // A message named by its full identity object, or by a ready-made key
    // string as older callers pass. A bare ID string is its own bucket.
    retryKey(message) {
        return typeof message === 'string' ? message : stringifyMessageIdentity(message)
    }
    // Get a recent message from the cache
    getRecentMessage(to, id) {
        const key = { to, id }
        const keyStr = this.keyToString(key)
        return this.recentMessagesMap.get(keyStr)
    }
    // Record who may receive a retry resend of this message: an array of intended recipient JIDs, or null to refuse every
    // non-me requester.
    restrictRetry(to, id, recipients) {
        if (!to || !id) return
        this.retryAudiences.set(this.keyToString({ to, id }),
            Array.isArray(recipients) ? [...new Set(recipients.filter(Boolean))] : null)
    }
    // The restricted audience for a message: an array of JIDs, null for "nobody but me", or undefined when no restriction
    // was recorded.
    getRetryAudience(to, id) {
        return this.retryAudiences.get(this.keyToString({ to, id }))
    }
    // True when the message was sent as a group status, even after its cache entry was removed
    rememberGroupStatusMessage(to, id) {
        if (to && id) this.groupStatusIds.set(this.keyToString({ to, id }), true)
    }
    isGroupStatusMessage(to, id) {
        return this.groupStatusIds.has(this.keyToString({ to, id }))
    }
    // Check if a session should be recreated based on retry count and history
    shouldRecreateSession(jid, retryCount, hasSession) {
        // If we don't have a session, always recreate
        if (!hasSession) {
            this.sessionRecreateHistory.set(jid, Date.now())
            this.statistics.sessionRecreations++
            return {
                reason: "we don't have a Signal session with them",
                recreate: true
            }
        }
        // #3593: the first retry already means the recipient could not decrypt with the session we
        // have, and some recipients (bots addressed by @lid) never ask a second time, so waiting
        // for retryCount > 1 resends on the broken session and delivery never recovers. The
        // incoming path still gates on retryCount > 1 at its call site; recreation stays
        // rate-limited to once an hour per device below.
        const now = Date.now()
        const prevTime = this.sessionRecreateHistory.get(jid)
        // If no previous recreation or it's been more than an hour
        if (!prevTime || now - prevTime > RECREATE_SESSION_TIMEOUT) {
            this.sessionRecreateHistory.set(jid, now)
            this.statistics.sessionRecreations++
            return {
                reason: 'over an hour since last recreation',
                recreate: true
            }
        }
        return { reason: '', recreate: false }
    }
    // #3305: remember the session base key seen at retry 2 for addr+id
    saveBaseKey(addr, id, baseKey) {
        if (addr && id && baseKey?.length) {
            this.baseKeys.set(JSON.stringify([addr, id]), Uint8Array.from(baseKey))
        }
    }
    // #3305: true when the stored base key for addr+id is this one
    hasSameBaseKey(addr, id, baseKey) {
        const stored = this.baseKeys.get(JSON.stringify([addr, id]))
        if (!stored || !baseKey || stored.length !== baseKey.length) return false
        return Buffer.from(stored).equals(Buffer.from(baseKey))
    }
    // #3305: forget the stored base key for addr+id
    deleteBaseKey(addr, id) {
        this.baseKeys.delete(JSON.stringify([addr, id]))
    }
    // Increment retry counter for a message
    incrementRetryCount(message) {
        const key = this.retryKey(message)
        const next = (this.retryCounters.get(key) || 0) + 1
        this.retryCounters.set(key, next)
        this.statistics.totalRetries++
        return next
    }
    // Get retry count for a message
    getRetryCount(message) {
        return this.retryCounters.get(this.retryKey(message)) || 0
    }
    // Check if message has exceeded maximum retry attempts
    hasExceededMaxRetries(message) {
        return this.getRetryCount(message) >= this.maxMsgRetryCount
    }
    // Mark retry as successful
    markRetrySuccess(message, destination) {
        this.statistics.successfulRetries++
        // Clean up retry counter for successful message
        this.retryCounters.delete(this.retryKey(message))
        this.cancelPendingPhoneRequest(message)
        // Other devices (the contact's or ours) can request the same message
        // independently, so keep the payload cached for them (#3651); the
        // cache is bounded by maxMessages/ttlMs and cleared on revoke/end.
    }
    // Drop every cached copy of a message id, whatever chat it was sent to
    removeRecentMessage(messageId) {
        // #3685: a bare ID sent to more than one chat does not say which
        // copy to drop, so none is removed
        const keys = this.messageKeyIndex.get(messageId)
        if (keys?.size === 1) {
            const [keyStr] = keys
            this.recentMessagesMap.delete(keyStr)
            this.messageKeyIndex.delete(messageId)
        }
    }
    clear() {
        const handoff = this.groupScope && groupHandoffs.get(this.groupScope)
        if (this.groupScope && handoff && 'active' in handoff && handoff.active === this) {
            groupHandoffs.set(this.groupScope, { snapshot: this.snapshotGroups() })
        }
        this.recentMessagesMap.clear()
        this.retryAudiences.clear()
        this.messageKeyIndex.clear()
        this.sessionRecreateHistory.clear()
        this.retryCounters.clear()
        this.baseKeys.clear()
        for (const key of Object.keys(this.pendingPhoneRequests)) {
            this.cancelPendingPhoneRequestByKey(key)
        }
    }
    // Mark retry as failed
    markRetryFailed(messageId) {
        this.statistics.failedRetries++
        // Keep the exhausted counter (#3107): deleting it let a redelivery
        // of the same message start a fresh round of retries.
    }
    // Restore a durable retry count (e.g. from msgRetryCounterCache after a reconnect). Never lowers the in-memory count.
    // (#3107)
    restoreRetryCount(message, retryCount) {
        if (retryCount > this.getRetryCount(message)) {
            this.retryCounters.set(this.retryKey(message), retryCount)
        }
    }
    // Schedule a phone request with delay
    schedulePhoneRequest(message, callback, delay = PHONE_REQUEST_DELAY) {
        // Cancel any existing request for this message
        this.cancelPendingPhoneRequest(message)
        const messageId = typeof message === 'string' ? message : message?.id
        if (Object.keys(this.pendingPhoneRequests).length >= 1000) {
            this.logger.warn({ messageId }, 'too many pending phone requests, dropping')
            return
        }
        const key = this.retryKey(message)
        this.pendingPhoneRequests[key] = setTimeout(() => {
            delete this.pendingPhoneRequests[key]
            this.statistics.phoneRequests++
            callback()
        }, delay)
        this.logger.debug(`Scheduled phone request for message ${messageId} with ${delay}ms delay`)
    }
    // Cancel pending phone request
    cancelPendingPhoneRequest(message) {
        this.cancelPendingPhoneRequestByKey(this.retryKey(message))
    }
    cancelPendingPhoneRequestByKey(key) {
        const timeout = this.pendingPhoneRequests[key]
        if (timeout) {
            clearTimeout(timeout)
            delete this.pendingPhoneRequests[key]
            this.logger.debug(`Cancelled pending phone request for message ${key}`)
        }
    }
    keyToString(key) {
        return `${key.to}:${key.id}`
    }
}

module.exports = {
  DEFAULT_RECENT_MESSAGE_CACHE_SIZE,
  MessageRetryManager,
  RetryReason
}