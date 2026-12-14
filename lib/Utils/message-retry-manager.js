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
        this.recentMessagesMap = new LRUCache_1.LRUCache({
            max,
            ...(ttl ? { ttl, ttlAutopurge: true } : {})
        })
        /**
         * Chat and message IDs of messages sent as group status addons. Kept apart from the recent message cache because
         * that entry is dropped after the first successful retry, while other recipient devices may
         * still ask for a resend that must carry `is_group_status` again.
         */
        this.groupStatusIds = new LRUCache_1.LRUCache({
            max: 1024,
            ttl: 15 * 60 * 1000,
            ttlAutopurge: true
        })
        this.sessionRecreateHistory = new LRUCache_1.LRUCache({
            ttl: RECREATE_SESSION_TIMEOUT * 2,
            ttlAutopurge: true
        })
        this.retryCounters = new LRUCache_1.LRUCache({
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
        if (options?.groupStatus) {
            this.groupStatusIds.set(keyStr, true)
        }
        this.logger.debug(`Added message to retry cache: ${to}/${id}`)
    }
    /**
     * Drop a message from the cache, e.g. once it is revoked, so a later retry
     * receipt cannot resend its content
     */
    deleteRecentMessage(to, id) {
        const keyStr = this.keyToString({ to, id })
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
    /** True when the message was sent as a group status, even after its cache entry was removed */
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
    markRetrySuccess(messageId) {
        this.statistics.successfulRetries++
        // Clean up retry counter for successful message
        this.retryCounters.delete(messageId)
        this.cancelPendingPhoneRequest(messageId)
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