"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const LRUCache_1 = require("lru-cache")

/**
 * Default number of sent messages kept in memory for retry receipts. Matches
 * whatsmeow's `recentMessagesSize` ring.
 */
const DEFAULT_RECENT_MESSAGE_CACHE_SIZE = 256

/** Timeout for session recreation - 1 hour */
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
        // F10: eviction/expiry must also drop the id index, or it leaks
        // one entry per message ever sent despite the payload cap.
        // messageKeyIndex is created below; dispose only fires later.
        this.recentMessagesMap = new LRUCache_1.LRUCache({
            max,
            ...(ttl ? { ttl, ttlAutopurge: true } : {}),
            dispose: (_value, keyStr) => {
                const id = keyStr.slice(keyStr.lastIndexOf(MESSAGE_KEY_SEPARATOR) + 1)
                if (this.messageKeyIndex?.get(id) === keyStr) {
                    this.messageKeyIndex.delete(id)
                }
            }
        })
        /**
         * Chat and message IDs of messages sent as group status addons. Kept separately so retries can still
         * carry `is_group_status` after the cached payload is evicted. (#3124)
         */
        this.groupStatusIds = new LRUCache_1.LRUCache({
            max: 5000,
            ttl: 24 * 60 * 60 * 1000,
            ttlAutopurge: true
        })
        /**
         * Restricted retry audiences: chat+id -> array of intended
         * recipient JIDs, or null when nobody but me may get a resend
         * (personalized SPR content cannot be resent from one stored
         * copy). Kept apart from the payload cache so the restriction
         * survives payload eviction and a successful retry.
         */
        this.retryAudiences = new LRUCache_1.LRUCache({
            max: 1024,
            ttl: 24 * 60 * 60 * 1000,
            ttlAutopurge: true
        })
        this.sessionRecreateHistory = new LRUCache_1.LRUCache({
            max: 5000,
            ttl: RECREATE_SESSION_TIMEOUT * 2,
            ttlAutopurge: true
        })
        /**
         * #3305: base key of the session a message was retried under,
         * saved at retry 2 and compared on later retries: the same base
         * key again means the session never advanced (broken), so the
         * caller deletes it and fetches fresh pre-keys. Keyed by the
         * canonical (LID) signal address + message id.
         */
        this.baseKeys = new LRUCache_1.LRUCache({
            max: 1024,
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true
        })
        this.retryCounters = new LRUCache_1.LRUCache({
            max: 10000,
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
                    this.messageKeyIndex.set(key.slice(key.lastIndexOf(MESSAGE_KEY_SEPARATOR) + 1), key)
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
    /**
     * Add a recent message to the cache for retry handling
     */
    addRecentMessage(to, id, message, options) {
        const key = { to, id }
        const keyStr = this.keyToString(key)
        // Add new message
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
        this.messageKeyIndex.set(id, keyStr)
        this.logger.debug(`Added message to retry cache: ${to}/${id}`)
    }
    /**
     * Drop a message from the cache, e.g. once it is revoked, so a later retry
     * receipt cannot resend its content
     */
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
        if (this.messageKeyIndex?.get(id) === keyStr) {
            this.messageKeyIndex.delete(id)
        }
    }
    /**
     * Get a recent message from the cache
     */
    getRecentMessage(to, id) {
        const key = { to, id }
        const keyStr = this.keyToString(key)
        return this.recentMessagesMap.get(keyStr)
    }
    /**
     * Record who may receive a retry resend of this message: an array of
     * intended recipient JIDs, or null to refuse every non-me requester.
     */
    restrictRetry(to, id, recipients) {
        if (!to || !id) return
        this.retryAudiences.set(this.keyToString({ to, id }),
            Array.isArray(recipients) ? [...new Set(recipients.filter(Boolean))] : null)
    }
    /**
     * The restricted audience for a message: an array of JIDs, null for
     * "nobody but me", or undefined when no restriction was recorded.
     */
    getRetryAudience(to, id) {
        return this.retryAudiences.get(this.keyToString({ to, id }))
    }
    /** True when the message was sent as a group status, even after its cache entry was removed */
    rememberGroupStatusMessage(to, id) {
        if (to && id) this.groupStatusIds.set(this.keyToString({ to, id }), true)
    }
    isGroupStatusMessage(to, id) {
        return this.groupStatusIds.has(this.keyToString({ to, id }))
    }
    /**
     * Check if a session should be recreated based on retry count and history
     */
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
        // Only consider recreation if retry count > 1
        if (retryCount < 2) {
            return { reason: '', recreate: false }
        }
        const now = Date.now()
        const prevTime = this.sessionRecreateHistory.get(jid)
        // If no previous recreation or it's been more than an hour
        if (!prevTime || now - prevTime > RECREATE_SESSION_TIMEOUT) {
            this.sessionRecreateHistory.set(jid, now)
            this.statistics.sessionRecreations++
            return {
                reason: 'retry count > 1 and over an hour since last recreation',
                recreate: true
            }
        }
        return { reason: '', recreate: false }
    }
    /** #3305: remember the session base key seen at retry 2 for addr+id */
    saveBaseKey(addr, id, baseKey) {
        if (addr && id && baseKey?.length) {
            this.baseKeys.set(`${addr}:${id}`, Uint8Array.from(baseKey))
        }
    }
    /** #3305: true when the stored base key for addr+id is this one */
    hasSameBaseKey(addr, id, baseKey) {
        const stored = this.baseKeys.get(`${addr}:${id}`)
        if (!stored || !baseKey || stored.length !== baseKey.length) return false
        return Buffer.from(stored).equals(Buffer.from(baseKey))
    }
    /** #3305: forget the stored base key for addr+id */
    deleteBaseKey(addr, id) {
        this.baseKeys.delete(`${addr}:${id}`)
    }
    /**
     * Increment retry counter for a message
     */
    incrementRetryCount(messageId) {
        this.retryCounters.set(messageId, (this.retryCounters.get(messageId) || 0) + 1)
        this.statistics.totalRetries++
        return this.retryCounters.get(messageId)
    }
    /**
     * Get retry count for a message
     */
    getRetryCount(messageId) {
        return this.retryCounters.get(messageId) || 0
    }
    /**
     * Check if message has exceeded maximum retry attempts
     */
    hasExceededMaxRetries(messageId) {
        return this.getRetryCount(messageId) >= this.maxMsgRetryCount
    }
    /**
     * Mark retry as successful
     */
    markRetrySuccess(messageId, destination) {
        this.statistics.successfulRetries++
        // Clean up retry counter for successful message
        this.retryCounters.delete(messageId)
        this.cancelPendingPhoneRequest(messageId)
        // Other devices in a group can request the same message
        // independently, so keep the group payload cached. (#3124)
        if (destination === undefined) {
            this.removeRecentMessage(messageId)
        }
        else if (!destination.endsWith('@g.us')) {
            this.deleteRecentMessage(destination, messageId)
        }
    }
    /** Drop every cached copy of a message id, whatever chat it was sent to */
    removeRecentMessage(messageId) {
        const keyStr = this.messageKeyIndex.get(messageId)
        if (keyStr) {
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
        for (const messageId of Object.keys(this.pendingPhoneRequests)) {
            this.cancelPendingPhoneRequest(messageId)
        }
    }
    /**
     * Mark retry as failed
     */
    markRetryFailed(messageId) {
        this.statistics.failedRetries++
        // Keep the exhausted counter (#3107): deleting it let a redelivery
        // of the same message start a fresh round of retries.
    }
    /**
     * Restore a durable retry count (e.g. from msgRetryCounterCache after a
     * reconnect). Never lowers the in-memory count. (#3107)
     */
    restoreRetryCount(messageId, retryCount) {
        if (retryCount > this.getRetryCount(messageId)) {
            this.retryCounters.set(messageId, retryCount)
        }
    }
    /**
     * Schedule a phone request with delay
     */
    schedulePhoneRequest(messageId, callback, delay = PHONE_REQUEST_DELAY) {
        // Cancel any existing request for this message
        this.cancelPendingPhoneRequest(messageId)
        if (Object.keys(this.pendingPhoneRequests).length >= 1000) {
            this.logger.warn({ messageId }, 'too many pending phone requests, dropping')
            return
        }
        this.pendingPhoneRequests[messageId] = setTimeout(() => {
            delete this.pendingPhoneRequests[messageId]
            this.statistics.phoneRequests++
            callback()
        }, delay)
        this.logger.debug(`Scheduled phone request for message ${messageId} with ${delay}ms delay`)
    }
    /**
     * Cancel pending phone request
     */
    cancelPendingPhoneRequest(messageId) {
        const timeout = this.pendingPhoneRequests[messageId]
        if (timeout) {
            clearTimeout(timeout)
            delete this.pendingPhoneRequests[messageId]
            this.logger.debug(`Cancelled pending phone request for message ${messageId}`)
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