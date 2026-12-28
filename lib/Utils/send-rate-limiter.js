"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")

/**
 * F25: optional send rate limiting (token bucket, global + per chat).
 *
 * Nothing throttled sendMessage/relayMessage, so one buggy plugin loop
 * could spam at full speed until WhatsApp banned the number. Opt in
 * with config.sendRateLimit:
 *
 *   sendRateLimit: {
 *     ratePerSecond: 5,        // global sustained rate
 *     burst: 10,               // global burst (default: ratePerSecond)
 *     perChatRatePerSecond: 1, // optional per-chat sustained rate
 *     perChatBurst: 3,         // optional per-chat burst
 *     maxQueue: 100            // queued sends beyond this reject 429
 *                              // instead of piling up unboundedly
 *   }
 *
 * acquire(chatKey) resolves when a token is available in both buckets.
 * Queued waiters are FIFO. Timers are unref'd: a queued send alone
 * must not keep the process alive.
 */
const makeBucket = (ratePerSecond, burst) => ({
    rate: ratePerSecond,
    capacity: burst,
    tokens: burst,
    lastRefill: Date.now()
})

const refill = (bucket, now) => {
    const elapsed = (now - bucket.lastRefill) / 1000
    if (elapsed > 0) {
        bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsed * bucket.rate)
        bucket.lastRefill = now
    }
}

const waitMsFor = (bucket, now) => {
    refill(bucket, now)
    return bucket.tokens >= 1 ? 0 : Math.ceil((1 - bucket.tokens) / bucket.rate * 1000)
}

const validateRate = (value, name) => {
    if (value === undefined || value === null) return undefined
    if (!Number.isFinite(value) || value <= 0) {
        throw new boom_1.Boom(`sendRateLimit.${name} must be a positive number`, { statusCode: 400 })
    }
    return value
}

const makeSendRateLimiter = (options) => {
    if (!options || typeof options !== 'object') {
        return null
    }
    const rate = validateRate(options.ratePerSecond ?? options.maxPerSecond, 'ratePerSecond')
    const perChatRate = validateRate(options.perChatRatePerSecond, 'perChatRatePerSecond')
    if (!rate && !perChatRate) {
        throw new boom_1.Boom(
            'sendRateLimit requires ratePerSecond and/or perChatRatePerSecond',
            { statusCode: 400 })
    }
    const burst = validateRate(options.burst, 'burst') ?? rate
    const perChatBurst = validateRate(options.perChatBurst, 'perChatBurst') ?? perChatRate
    const maxQueue = options.maxQueue === undefined ? 100 : options.maxQueue
    if (!Number.isInteger(maxQueue) || maxQueue < 0) {
        throw new boom_1.Boom('sendRateLimit.maxQueue must be a non-negative integer', { statusCode: 400 })
    }

    const globalBucket = rate ? makeBucket(rate, Math.max(1, burst)) : null
    const chatBuckets = new Map()
    const MAX_CHAT_BUCKETS = 10000
    const queue = []
    let timer = null

    const chatBucket = (key) => {
        let bucket = chatBuckets.get(key)
        if (!bucket) {
            if (chatBuckets.size >= MAX_CHAT_BUCKETS) {
                // evict oldest; a returning chat starts with a full
                // bucket, bounded by the global bucket anyway
                chatBuckets.delete(chatBuckets.keys().next().value)
            }
            bucket = makeBucket(perChatRate, Math.max(1, perChatBurst))
            chatBuckets.set(key, bucket)
        }
        return bucket
    }

    const tryTake = (chatKey) => {
        const now = Date.now()
        const buckets = []
        if (globalBucket) buckets.push(globalBucket)
        if (perChatRate && chatKey) buckets.push(chatBucket(chatKey))
        let wait = 0
        for (const bucket of buckets) {
            wait = Math.max(wait, waitMsFor(bucket, now))
        }
        if (wait > 0) return wait
        for (const bucket of buckets) bucket.tokens -= 1
        return 0
    }

    const pump = () => {
        timer = null
        while (queue.length) {
            const head = queue[0]
            const wait = tryTake(head.chatKey)
            if (wait > 0) {
                timer = setTimeout(pump, wait)
                timer.unref?.()
                return
            }
            queue.shift()
            head.resolve()
        }
    }

    return {
        acquire(chatKey) {
            // fast path only when nobody is queued (FIFO fairness)
            if (!queue.length && tryTake(chatKey) === 0) {
                return Promise.resolve()
            }
            if (queue.length >= maxQueue) {
                return Promise.reject(new boom_1.Boom(
                    'send rate limit queue is full; slow down or raise sendRateLimit.maxQueue',
                    { statusCode: 429 }))
            }
            return new Promise((resolve) => {
                queue.push({ chatKey, resolve })
                if (!timer) pump()
            })
        },
        get queued() {
            return queue.length
        }
    }
}

exports.makeSendRateLimiter = makeSendRateLimiter
