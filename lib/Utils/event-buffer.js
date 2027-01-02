"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const events_1 = __importDefault(require("events"))
const Types_1 = require("../Types")
const generics_1 = require("./generics")
const messages_1 = require("./messages")
const process_message_1 = require("./process-message")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const due_events_1 = require("./due-events")
const { destroyedEmitters } = require("./inbound-decryption")
const WABinary_1 = require("../WABinary")
const { NO_MESSAGE_FOUND_ERROR_TEXT } = require("./decode-wa-message")
const { hasContent } = require("./message-fields")
const { stringifyMessageIdentity } = require("./message-identity")

const BUFFERABLE_EVENT = [
    'messaging-history.set',
    'chats.upsert',
    'chats.update',
    'chats.delete',
    'contacts.upsert',
    'contacts.update',
    'messages.upsert',
    'messages.update',
    'messages.delete',
    // 'messages.poll',
    'messages.reaction',
    'message-receipt.update',
    'groups.update',
]

const BUFFERABLE_EVENT_SET = new Set(BUFFERABLE_EVENT)

// #3590: the parts of the buffer that may hold something, so a flush only
// looks at those and an empty flush allocates nothing. A kind is marked
// before its events are added, so what was added before an error still
// goes out; cross-kind merges only touch kinds already marked by the
// event that put something there, or delete from them.
const DIRTY_BITS = {
    'messaging-history.set': 1 << 0,
    'chats.upsert': 1 << 1,
    'chats.update': 1 << 2,
    'chats.delete': 1 << 3,
    'contacts.upsert': 1 << 4,
    'contacts.update': 1 << 5,
    'messages.upsert': 1 << 6,
    'messages.update': 1 << 7,
    'messages.delete': 1 << 8,
    'messages.reaction': 1 << 9,
    'message-receipt.update': 1 << 10,
    'groups.update': 1 << 11
}
const DIRTY_ALL = (1 << 12) - 1
// #3590: buffers a `conditional` callback got; it can change any part of them
const shownData = new WeakSet()
const isConditionMet = (update, data) => {
    shownData.add(data)
    return update.conditional(data)
}

// #3562: whether `copy` only says a message could not be decrypted, while the held one was read or revoked
const isFailedCopyOf = (held, copy) => {
    const { remoteJid, participant, isViewOnce } = copy.key
    const error = copy.messageStubParameters?.[0]
    const hasSenders = WABinary_1.isJidGroup(remoteJid || '') || WABinary_1.isJidBroadcast(remoteJid || '')
    return copy.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT
        && !!error
        && error !== NO_MESSAGE_FOUND_ERROR_TEXT
        && !isViewOnce
        && !hasContent(copy.message)
        && (hasContent(held.message) || held.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.REVOKE)
        && (!hasSenders || held.key.participant === participant)
}

// The event buffer logically consolidates different events into a single event making the data processing more
// efficient.
const makeEventBuffer = (logger) => {
    // #3659: rejections are handled here, also if the app turned on EventEmitter.captureRejections
    const ev = new events_1.default({ captureRejections: false })
    const historyCache = new Set()
    let data = makeBufferData()
    let dirtyMask = 0 // #3590
    // Initial-sync app state updates (pin, mute, archive, read) for chats history sync hasn't delivered yet.
    // Kept per chat in arrival order and across flushes, and applied on top of the chat once it arrives.
    const pendingChatUpdates = new Map()
    // updates, reactions and receipts merged into a buffered message, so a recovered copy of it can keep them
    let absorbedMessageChanges = new Map()
    // #3520: chats read while the buffer is on, with keys of messages that came after the read
    let readChats = new Map()
    // recovered messages that replaced a buffered one, by key, until the buffer is flushed
    let recoveredMessages = new Map()
    // #3291 single updates held back without merging, delivered in order after
    // the buffered ones: a cleared chat may still have messages in the buffer
    let singleEvents = []
    // #3380: the type of the last `messages.upsert`. Buffered messages have it too, because another type sends them out
    // first and nothing in the library changes the type of a buffered message.
    let lastUpsertType
    // #3382: the buffered messages that are being sent because a message of another type came
    let sendingUpserts
    // #3380: whether `singleEvents` has a cleared chat
    let isClearHeld = false
    let isBuffering = false
    // events emitted by listeners while a flush is delivering: queued so they keep their order after the flushed batch
    // instead of jumping ahead of it (or being appended to the old buffer and overwritten)
    let isFlushing = false
    let reentrantEvents = []
    // #3373: work whose events must still reach listeners (a message being decrypted as the connection ends) holds the
    // buffer; removing all listeners is delayed until the last hold is released.
    let holds = 0
    let holdWaiters = []
    const notifyHoldWaiters = () => {
        const waiters = holdWaiters
        holdWaiters = []
        for (const resolve of waiters) resolve()
    }
    let removeWhenReleased = false
    let removeTimeout = null
    const MAX_REMOVE_DELAY_MS = 5000
    const taps = new Set()
    let bufferTimeout = null
    let flushPendingTimeout = null // Add a specific timer for the debounced flush to prevent leak
    let bufferCount = 0
    let bufferedItems = 0 // F10: entries held, flush early past the cap
    const MAX_BUFFERED_ITEMS = 50000
    let bufferGeneration = 0 // #3339: stale buffered work must not touch a newer buffer
    // #3518: whether buffer() was called from outside, so only a flush from
    // outside or the time limit ends the buffer
    let isHeld = false
    let lastSent = 0
    // #3604: who waits for the events that are held right now
    let sentWaiters
    // CONNECTION STABILITY: Track all setTimeout handles created by createBufferedFunction so they can be cleared on
    // disconnect.
    let activeBufferedTimeouts = new Set()
    const MAX_HISTORY_CACHE_SIZE = 10000 // Limit the history cache size to prevent memory bloat
    const BUFFER_TIMEOUT_MS = 30000 // 30 seconds
    const FLUSH_INTERVAL_MS = 100 // #3518: how often buffered functions send their events at most

    // F1: one throwing listener must not lose the other events in the same map, nor the process() handlers registered after
    // the dispatcher. The first error is rethrown by emitEventMap once every listener has had the batch.
    let dispatchError
    // #3561: what listeners threw during send. Unset outside it, so a listener then fails as in any emitter.
    // #3590: the list is only made when a listener throws; inSend tells the two apart
    let listenerErrors
    let inSend = false
    // #3659: nobody waits for listeners, so an async one's rejection would end the process.
    // An app listening to 'error' gets it instead, as with EventEmitter.captureRejections.
    const reportRejection = (error, events) =>
        process.nextTick(() => {
            const context = { event: events.join(), events }
            const message = events.includes('creds.update')
                ? 'a listener of creds.update failed, the credentials may not be saved'
                : 'an async listener failed'
            const errorListeners = ev.rawListeners('error')
            if (!errorListeners.length) {
                logger.error({ err: error, ...context }, message)
                return
            }
            // The error handler itself is protected too: a sync throw or an
            // async rejection there is logged with the original context
            // (creds.update included), never an unhandled rejection.
            for (const listener of errorListeners) {
                try {
                    const result = Reflect.apply(listener, ev, [error, context])
                    if (typeof result?.then === 'function') {
                        result.then(undefined, (handlerError) =>
                            logger.error({ err: handlerError, originalError: error, ...context }, 'an error listener failed'))
                    }
                } catch (handlerError) {
                    logger.error({ err: handlerError, originalError: error, ...context }, 'an error listener failed')
                }
            }
        })
    const protect = (name, listener, beforeCall) => {
        const onRejected = (error) => reportRejection(error, [String(name)])
        function protectedListener(...args) {
            if (beforeCall && !beforeCall()) return
            try {
                const result = Reflect.apply(listener, this, args)
                if (typeof result?.then === 'function') result.then(undefined, onRejected)
            } catch (error) {
                if (!inSend) throw error
                ;(listenerErrors ??= []).push(error)
            }
        }
        // off/listeners know the listener by this, as for once
        return Object.assign(protectedListener, { listener })
    }
    const isPlainListener = (name, listener) => name === 'error' || typeof listener !== 'function'
    const dispatchEventMap = (map) => {
        for (const event in map) {
            try {
                ev.emit(event, map[event])
            } catch (err) {
                dispatchError ??= err
            }
        }
    }
    // Everything that goes to the app goes through here: every listener gets the
    // batch, the first error is thrown at the end, the others are logged.
    const emitEventMap = (map) => {
        const outer = listenerErrors
        const outerInSend = inSend
        listenerErrors = undefined
        inSend = true
        let result
        let mine
        try {
            result = ev.emit('event', map)
        } finally {
            mine = listenerErrors
            listenerErrors = outer
            inSend = outerInSend
        }
        if (dispatchError) {
            ;(mine ??= []).push(dispatchError)
            dispatchError = undefined
        }
        if (mine) {
            for (const err of mine.slice(1)) logger.error({ err }, 'another listener failed too')
            throw mine[0]
        }
        return result
    }
    ev.on('event', dispatchEventMap)
    // #3590: mark the kind before append, so what it added before an
    // error (or a conditional callback flushing) still goes out
    const hold = (event, evData) => {
        dirtyMask |= DIRTY_BITS[event]
        append(data, historyCache, pendingChatUpdates, absorbedMessageChanges, recoveredMessages, readChats, event, evData, logger)
    }
    function buffer() {
        // #3339: re-entering cancels a pending flush of the previous buffer
        if (flushPendingTimeout) {
            clearTimeout(flushPendingTimeout)
            flushPendingTimeout = null
        }
        if (!isBuffering) {
            logger.debug('Event buffer activated')
            isBuffering = true
            bufferCount++

            // Auto-flush after a timeout to prevent infinite buffering
            if (bufferTimeout) {
                clearTimeout(bufferTimeout)
            }

            bufferTimeout = setTimeout(() => {
                if (isBuffering) {
                    logger.warn('Buffer timeout reached, auto-flushing')
                    flushFromTimer()
                }
            }, BUFFER_TIMEOUT_MS)
        }
        else {
            bufferCount++
        }
    }
    function flush() {
        if (!isBuffering || isFlushing) {
            return false
        }

        logger.debug({ bufferCount }, 'Flushing event buffer')
        isBuffering = false
        bufferCount = 0
        bufferedItems = 0
        bufferGeneration++
        isHeld = false

        if (bufferTimeout) {
            clearTimeout(bufferTimeout)
            bufferTimeout = null
        }

        if (flushPendingTimeout) {
            clearTimeout(flushPendingTimeout)
            flushPendingTimeout = null
        }

        // Trim (not clear) the history cache to its cap, oldest first
        while (historyCache.size > MAX_HISTORY_CACHE_SIZE) {
            historyCache.delete(historyCache.values().next().value)
        }

        // #3382: a listener that is getting them right now flushed, so don't send them again
        removeSentUpserts()

        // #3590: a conditional callback got the whole buffer and may have changed any part of it
        if (shownData.has(data)) dirtyMask = DIRTY_ALL
        let conditionalChatUpdatesLeft = 0
        for (const updates of pendingChatUpdates.values()) {
            conditionalChatUpdatesLeft += updates.length
        }
        // #3590: nothing held, so no new buffer and no scan of the kinds.
        // The side maps are empty whenever nothing was held (they only fill
        // alongside a held event); if that ever changes, fall through.
        if (!dirtyMask && !singleEvents.length &&
            !absorbedMessageChanges.size && !readChats.size && !recoveredMessages.size) {
            logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events')
            return true
        }
        const flushedMask = dirtyMask
        dirtyMask = 0

        // Detach ALL state before emitting: a listener that emits (or starts a new buffer and emits) during delivery must land
        // in the new buffer / reentrant queue, never in the batch being flushed where the reset below used to overwrite and lose it.
        // #3590: with only single events held, the empty buffer is kept as is
        const flushedData = data
        if (flushedMask) data = makeBufferData()
        absorbedMessageChanges = new Map()
        // #3520: a count above 0 adds to the one the app has, so a read goes
        // out before the messages that came after it
        const reads = []
        for (const id of readChats.keys()) {
            if ((flushedData.chatUpdates[id]?.unreadCount ?? 0) > 0) reads.push({ id, unreadCount: 0 })
        }
        readChats = new Map()
        recoveredMessages = new Map()
        const pendingSingleEvents = singleEvents
        singleEvents = []
        isClearHeld = false
        const consolidatedData = consolidateEvents(flushedData, flushedMask)
        // #3518: a flush without events is no reason for the next ones to wait
        if (consolidatedData || pendingSingleEvents.length) lastSent = Date.now()
        // A throwing listener must not lose the rest of the batch: deliver
        // everything, then rethrow the first error.
        let firstError
        const deliver = (map) => {
            try {
                emitEventMap(map)
            } catch (err) {
                firstError ??= err
            }
        }
        isFlushing = true
        try {
            if (reads.length) {
                deliver({ 'chats.update': reads })
            }
            if (consolidatedData) {
                deliver(consolidatedData)
            }
            for (const update of pendingSingleEvents) {
                deliver(update)
            }
            // events listeners emitted during delivery, in arrival order;
            // delivering one may queue more, so drain until empty
            while (reentrantEvents.length) {
                const queued = reentrantEvents
                reentrantEvents = []
                for (const [event, evData] of queued) {
                    // a listener may have started a new buffer meanwhile:
                    // then these belong in it, not delivered directly
                    if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {
                        hold(event, evData)
                    } else {
                        deliver({ [event]: evData })
                    }
                }
            }
        } finally {
            isFlushing = false
            reentrantEvents = []
            const waiters = sentWaiters
            sentWaiters = undefined
            if (waiters) for (const onSent of waiters) onSent()
        }
        logger.trace({ conditionalChatUpdatesLeft }, 'released buffered events')
        if (firstError) throw firstError
        return true
    }
    // Timer-driven flushes have no caller to throw to: a listener error there must be logged, not kill the process.
    // Direct flush() still throws (callers/tests rely on it).
    function flushFromTimer() {
        try { flush() } catch (err) { logger.error({ err }, 'error flushing event buffer from timer') }
    }
    // #3382: takes the messages that are being sent out of the buffer, unless something replaced them
    function removeSentUpserts() {
        for (const key in sendingUpserts) {
            if (data.messageUpserts[key] === sendingUpserts[key]) delete data.messageUpserts[key]
        }
    }
    const api = {
        process(handler) {
            const listener = (map) => {
                const events = Object.keys(map)
                try {
                    const result = handler(map)
                    if (typeof result?.then === 'function') {
                        result.then(undefined, (err) => reportRejection(err, events))
                    }
                } catch (err) { dispatchError ??= err }
            }
            ev.on('event', listener)
            return () => {
                ev.off('event', listener)
            }
        },
        // #3334: see each event when it is emitted, even while a buffer
        // holds it back from the listeners
        tap(handler) {
            if (taps.size >= 100) throw new Error('too many event taps')
            taps.add(handler)
            return () => {
                taps.delete(handler)
            }
        },
        emit(event, evData) {
            // #3378: a listener would save this socket's older login data
            // over that of the next socket
            if (removeWhenReleased && event === 'creds.update') {
                return false
            }
            for (const tap of taps) {
                try { tap({ [event]: evData }) } catch (err) { logger.error({ err }, 'error in event tap') }
            }
            // F10: bound what one buffer can hold; flushing early keeps
            // order and drops nothing, it only ends consolidation sooner.
            if (isBuffering && !isFlushing && BUFFERABLE_EVENT_SET.has(event)) {
                bufferedItems += Array.isArray(evData) ? evData.length
                    : Array.isArray(evData?.messages) ? evData.messages.length
                    : Array.isArray(evData?.chats) ? evData.chats.length + (evData.contacts?.length || 0) + (evData.messages?.length || 0)
                    : 1
                if (bufferedItems > MAX_BUFFERED_ITEMS) {
                    try { flush() } catch (err) { logger.error({ err }, 'error flushing full event buffer') }
                }
            }
            // Emitted by a listener while flush() is delivering and no new buffer has been started: queue behind the flushed batch
            // so ordering is preserved and nothing is overwritten/lost.
            if (isFlushing && !isBuffering) {
                if (reentrantEvents.length >= 10000) throw new Error('too many reentrant events during flush')
                reentrantEvents.push([event, evData])
                return true
            }
            // Messages the phone sent back for a request (placeholder resend) carry its requestId. They go out at once as their own
            // event, so they keep the requestId and never mix with buffered messages.
            if (event === 'messages.upsert' && evData.requestId) {
                for (const message of evData.messages) {
                    const key = stringifyMessageKey(message.key)
                    // keep what reached the buffered placeholder after it, but not its own content
                    const absorbed = absorbedMessageChanges.get(key)
                    if (absorbed) {
                        Object.assign(message, absorbed.update)
                        for (const reaction of absorbed.reactions) messages_1.updateMessageWithReaction(message, reaction)
                        for (const receipt of absorbed.receipts) messages_1.updateMessageWithReceipt(message, receipt)
                        absorbedMessageChanges.delete(key)
                    }

                    // an update still waiting for the message (e.g. a revoke) is newer, so it goes last
                    const pendingUpdate = data.messageUpdates[key]
                    if (pendingUpdate) {
                        Object.assign(message, pendingUpdate.update)
                        delete data.messageUpdates[key]
                    }

                    // the buffered placeholder is superseded, don't deliver it after the recovered message.
                    // Its unread increment stays, now for the recovered message, so a read of it must still undo that.
                    if (data.messageUpserts[key]) {
                        recoveredMessages.set(key, message)
                        delete data.messageUpserts[key]
                    }

                    delete data.historySets.messages[key]
                }

                return emitEventMap({ [event]: evData })
            }

            // Check if this is a messages.upsert with a different type than what's buffered
            // If so, flush the buffered messages first to avoid type overshadowing
            if (event === 'messages.upsert') {
                const { type, messages } = evData
                if (sendingUpserts) {
                    // #3382: a listener added these while buffered messages are sent. They go out at once, as the buffer holds one type
                    // only. Those that replace a message in the buffered history still do.
                    const isInHistory = ({ key }) => !!data.historySets.messages[stringifyMessageKey(key)]
                    const inHistory = messages.filter(isInHistory)
                    if (!inHistory.length) return emitEventMap({ [event]: evData })

                    const others = messages.filter(message => !isInHistory(message))
                    hold(event, { type, messages: inHistory })
                    return others.length ? emitEventMap({ [event]: { type, messages: others } }) : true
                }

                if (type !== lastUpsertType) {
                    const existingUpserts = Object.values(data.messageUpserts)
                    if (existingUpserts.length > 0) {
                        const bufferedType = existingUpserts[0].type
                        logger.debug({ bufferedType, newType: type }, 'messages.upsert type mismatch, emitting buffered messages')
                        sendingUpserts = { ...data.messageUpserts }
                        try {
                            // Emit the buffered messages with their correct type.
                            // #3561: a listener failing on them must not lose the new message.
                            try {
                            emitEventMap({
                                'messages.upsert': {
                                    messages: existingUpserts.map(m => m.message),
                                    type: bufferedType
                                }
                            })
                            } catch (err) {
                                logger.error({ err }, 'a listener failed on held messages')
                            }
                            removeSentUpserts()
                        }
                        finally {
                            sendingUpserts = undefined
                        }
                    }

                    lastUpsertType = type
                }
            }

            // #3291: a clear can keep starred messages, so a star changed after
            // it must not be delivered before it
            const isStarAfterClear =
                event === 'messages.update' &&
                isClearHeld &&
                evData.some(({ update }) => typeof update.starred === 'boolean')
            if (isBuffering && (event === 'chats.clear' || isStarAfterClear)) {
                singleEvents.push({ [event]: evData })
                isClearHeld = isClearHeld || event === 'chats.clear'
                return true
            }

            // #3464: a sync chunk for another peer-data request must not merge
            // into the buffered one (peerDataRequestSessionId/isLatest would mix)
            if (isBuffering && event === 'messaging-history.set' && !data.historySets.empty) {
                const incomingIsSyncChunk = evData.syncType !== undefined && evData.syncType !== null
                const bufferedIsSyncChunk = data.historySets.syncType !== undefined && data.historySets.syncType !== null
                if (incomingIsSyncChunk && bufferedIsSyncChunk &&
                    (data.historySets.peerDataRequestSessionId ?? null) !== (evData.peerDataRequestSessionId ?? null)) {
                    emitEventMap({ 'messaging-history.set': buildHistorySetEvent(data.historySets) })
                    data.historySets = makeBufferData().historySets
                }
            }
            if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {
                hold(event, evData)
                return true
            }
            return emitEventMap({ [event]: evData })
        },
        isBuffering() {
            return isBuffering
        },
        buffer() {
            // #3518: what only waits for the delay after a function goes out
            // now, or its timer would end this buffer too. #3493: a listener
            // that throws on those must not stop the caller holding this one.
            if (flushPendingTimeout) flushFromTimer()
            buffer()
            isHeld = true
        },
        // #3493: whether buffer() was called from outside (initial sync), as
        // opposed to a buffered function whose events are only due shortly
        isBufferHeld() {
            return isHeld
        },
        flush,
        createBufferedFunction(work) {
            return async (...args) => {
                buffer()
                const generation = bufferGeneration
                try {
                    return await work(...args)
                }
                finally {
                    // #3518/#3339: a flush came while this function ran, and others are running now. Theirs are due too, or functions that
                    // always overlap would hold the events back until the time limit
                    const isCounted = generation === bufferGeneration
                    if (isCounted) bufferCount = Math.max(0, bufferCount - 1)
                    const isDue = isCounted ? bufferCount === 0 : isBuffering && !isHeld
                    // Only schedule ONE timeout, not 10,000
                    if (isDue && !flushPendingTimeout) {
                        // at once after a quiet time, or together with what
                        // else comes when events were sent just before
                        const wait = lastSent + FLUSH_INTERVAL_MS - Date.now()
                        // the clock can be set back
                        flushPendingTimeout = setTimeout(() => {
                            flushPendingTimeout = null
                            flushFromTimer()
                        }, Math.min(Math.max(wait, 0), FLUSH_INTERVAL_MS))
                    }
                }
            }
        },
        hold() {
            holds++
            let isHeld = true
            return () => {
                if (!isHeld) {
                    return
                }
                isHeld = false
                // holds is 0 when the #3378 delay cap already ran out
                if (!holds || --holds) {
                    if (!holds) notifyHoldWaiters()
                    return
                }
                notifyHoldWaiters()
                if (!removeWhenReleased) {
                    return
                }
                removeWhenReleased = false
                clearTimeout(removeTimeout)
                removeTimeout = null
                try {
                    flush()
                }
                catch (err) {
                    logger.error({ err }, 'error in releasing buffered events')
                }
                finally {
                    this.removeAllListeners()
                }
            }
        },
        // #3414: settles when held work is done, or after timeoutMs
        waitForHeldEvents(timeoutMs) {
            if (!holds) return Promise.resolve(true)
            return new Promise(resolve => {
                const timer = setTimeout(() => resolve(false), timeoutMs)
                timer.unref?.()
                holdWaiters.push(() => { clearTimeout(timer); resolve(true) })
            })
        },
        on: (name, listener) => { ev.on(name, isPlainListener(name, listener) ? listener : protect(name, listener)); return api },
        addListener: (name, listener) => { ev.on(name, isPlainListener(name, listener) ? listener : protect(name, listener)); return api },
        once: (name, listener) => {
            if (isPlainListener(name, listener)) { ev.once(name, listener); return api }
            let isCalled = false
            const protectedListener = protect(name, listener, () => {
                if (isCalled) return false
                ev.off(name, protectedListener)
                return (isCalled = true)
            })
            ev.on(name, protectedListener)
            return api
        },
        off: (...args) => ev.off(...args),
        listenerCount: (...args) => ev.listenerCount(...args),
        listeners: (...args) => ev.listeners(...args),
        rawListeners: (...args) => ev.rawListeners(...args),
        eventNames: (...args) => ev.eventNames(...args),
        removeAllListeners: (...args) => {
            if (holds && args.length === 0) {
                if (!removeWhenReleased) {
                    removeWhenReleased = true
                    // #3378: hung work must not keep the listeners (and
                    // this socket's stale creds) alive past the cap
                    removeTimeout = setTimeout(() => {
                        logger.warn({ holds }, 'messages took too long after the socket ended, dropping their events')
                        holds = 0
                        notifyHoldWaiters()
                        api.removeAllListeners()
                    }, MAX_REMOVE_DELAY_MS)
                    removeTimeout.unref?.()
                }
                return ev
            }
            if (args.length > 0) {
                // Removing one event's listeners must not wipe the whole buffered state (or the internal dispatcher): only a full
                // teardown (no argument) does that.
                const result = ev.removeAllListeners(...args)
                if (args[0] === 'event' && !ev.listeners('event').includes(dispatchEventMap)) {
                    ev.on('event', dispatchEventMap)
                }
                return result
            }
            removeWhenReleased = false
            clearTimeout(removeTimeout)
            removeTimeout = null
            // #3604: held events are dropped with the listeners, their waiters are not released
            sentWaiters = undefined
            // #3564: nobody listens to this socket any more
            destroyedEmitters.add(api)
            // CONNECTION STABILITY: When all listeners are removed (on disconnect), also clear all pending timers and buffered data.
            if (bufferTimeout) {
                clearTimeout(bufferTimeout)
                bufferTimeout = null
            }

            if (flushPendingTimeout) {
                clearTimeout(flushPendingTimeout)
                flushPendingTimeout = null
            }

            for (const t of activeBufferedTimeouts) {
                clearTimeout(t)
            }
            activeBufferedTimeouts.clear()

            isBuffering = false
            bufferCount = 0
            bufferedItems = 0
            bufferGeneration++
            isHeld = false
            historyCache.clear()
            pendingChatUpdates.clear()
            singleEvents = []
            isClearHeld = false
            data = makeBufferData()
            dirtyMask = 0
            absorbedMessageChanges = new Map()
            readChats = new Map()
            recoveredMessages = new Map()
            reentrantEvents = []

            const result = ev.removeAllListeners(...args)
            // keep the internal dispatcher so a reused buffer still works
            ev.on('event', dispatchEventMap)
            return result
        },
    }
    // #3518: send now what only waits for the short delay
    due_events_1.registerDueEvents(api, () => {
        if (flushPendingTimeout && bufferCount === 0) flushFromTimer()
    }, () => (isBuffering ? new Promise(resolve => (sentWaiters ??= []).push(resolve)) : undefined))
    return api
}

const makeBufferData = () => {
    return {
        historySets: {
            chats: {},
            messages: {},
            contacts: {},
            isLatest: false,
            empty: true
        },
        chatUpserts: {},
        chatUpdates: {},
        chatDeletes: new Set(),
        contactUpserts: {},
        contactUpdates: {},
        messageUpserts: {},
        messageUpdates: {},
        // messagePollings: {},
        messageReactions: {},
        messageDeletes: {},
        messageReceipts: {},
        groupUpdates: {}
    }
}

// #3584: helpers reused across append calls instead of recreated per event
function absorbedChanges(absorbedMessageChanges, key) {
    let changes = absorbedMessageChanges.get(key)
    if (!changes) {
        changes = { update: {}, reactions: [], receipts: [] }
        absorbedMessageChanges.set(key, changes)
    }
    return changes
}
function supersedePendingChatUpdates(pendingChatUpdates, chatId, update) {
    const pending = pendingChatUpdates.get(chatId)
    if (!pending?.length) return
    const latest = pending[pending.length - 1]
    for (const [field, value] of Object.entries(update)) {
        if (['id', 'unreadCount', 'messages', 'conversationTimestamp', 'conditional'].includes(field)) continue
        for (const queued of pending) {
            if (field in queued) queued[field] = value
        }
        latest[field] = value
    }
}

function append(data, historyCache, pendingChatUpdates, absorbedMessageChanges, recoveredMessages, readChats, event, eventData, logger) {
    var _a, _b, _c
    // bound the dedupe cache during a single huge history sync too,
    // not only at flush time; oldest entries go first
    if (historyCache.size > 20000) {
        for (const key of historyCache) {
            if (historyCache.size <= 10000) break
            historyCache.delete(key)
        }
    }
    switch (event) {
        case 'messaging-history.set':
            // #3286: asked for to get the current state, so chats and messages
            // from an earlier sync are sent again
            const isRecentSnapshot = eventData.syncType === WAProto_1.proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
            for (const chat of eventData.chats) {
                const existingChat = data.historySets.chats[chat.id]
                if (existingChat) {
                    existingChat.endOfHistoryTransferType = chat.endOfHistoryTransferType
                }
                if (!existingChat && (isRecentSnapshot || !historyCache.has(chat.id))) {
                    data.historySets.chats[chat.id] = chat
                    historyCache.add(chat.id)
                    absorbingChatUpdate(chat)
                }
            }
            for (const contact of eventData.contacts) {
                const existingContact = data.historySets.contacts[contact.id]
                if (existingContact) {
                    Object.assign(existingContact, generics_1.trimUndefined(contact))
                }
                else {
                    const historyContactId = `c:${contact.id}`
                    const hasAnyName = contact.notify || contact.name || contact.verifiedName
                    if (!historyCache.has(historyContactId) || hasAnyName) {
                        data.historySets.contacts[contact.id] = contact
                        historyCache.add(historyContactId)
                    }
                }
                // A history contact is a newer snapshot than a contact update buffered before it. Absorb that update underneath the
                // snapshot, keeping update-only fields, so a later upsert cannot reapply the older values over the snapshot.
                const historyContact = data.historySets.contacts[contact.id]
                const priorUpdate = data.contactUpdates[contact.id]
                if (historyContact && priorUpdate) {
                    delete data.contactUpdates[contact.id]
                    Object.assign(historyContact, generics_1.trimUndefined(priorUpdate), { ...generics_1.trimUndefined(historyContact) })
                }
            }
            for (const message of eventData.messages) {
                const key = stringifyMessageKey(message.key)
                const existingMsg = data.historySets.messages[key]
                // one waiting in messages.upsert goes out there, a second copy
                // would miss its later updates
                const isSeen = isRecentSnapshot ? !!data.messageUpserts[key] : historyCache.has(key)
                if (!existingMsg && !isSeen) {
                    data.historySets.messages[key] = message
                    historyCache.add(key)
                }
            }
            if (eventData.lidPnMappings?.length) {
                const merged = new Map((data.historySets.lidPnMappings || []).map(m => [`${m.lid}:${m.pn}`, m]))
                for (const mapping of eventData.lidPnMappings) {
                    const key = `${mapping.lid}:${mapping.pn}`
                    merged.delete(key)
                    merged.set(key, mapping)
                }
                data.historySets.lidPnMappings = [...merged.values()]
            }
            // #3394: history statuses must survive buffering like the
            // rest of the chunk, deduped by author + message id
            if (eventData.statuses?.length) {
                for (const post of eventData.statuses) {
                    const key = `status:${post.key?.fromMe ? 'me' : post.key?.participant}:${post.key?.id}`
                    if (historyCache.has(key)) {
                        continue
                    }
                    historyCache.add(key)
                    ;(data.historySets.statuses ??= []).push(post)
                }
            }
            if (eventData.recentStickers?.length) data.historySets.recentStickers = eventData.recentStickers
            if (eventData.favoriteStickers?.length) data.historySets.favoriteStickers = eventData.favoriteStickers
            data.historySets.empty = false
            const prevSyncType = data.historySets.syncType
            data.historySets.syncType = eventData.syncType ?? prevSyncType
            data.historySets.progress = eventData.progress
            data.historySets.peerDataRequestSessionId = eventData.peerDataRequestSessionId
            // #3640: a sync chunk without isLatest is an on-demand answer; imported history has no syncType
            if (eventData.syncType !== undefined && eventData.syncType !== null && eventData.isLatest === undefined &&
                (prevSyncType ?? null) === null && !explicitHistoryIsLatest.has(data.historySets)) {
                explicitHistoryIsLatest.set(data.historySets, undefined)
            }
            // #3464: ON_DEMAND chunks carry isLatest undefined; keep it undefined
            if (eventData.isLatest !== undefined) {
                const next = eventData.isLatest || Boolean(explicitHistoryIsLatest.get(data.historySets))
                explicitHistoryIsLatest.set(data.historySets, next)
                data.historySets.isLatest = next
            }
            break
        case 'chats.upsert':
            for (const chat of eventData) {
                let upsert = data.chatUpserts[chat.id]
                if (!upsert) {
                    upsert = data.historySets.chats[chat.id]
                    if (upsert) {
                        logger.debug({ chatId: chat.id }, 'absorbed chat upsert in chat set')
                    }
                }
                if (upsert) {
                    upsert = concatChats(upsert, chat)
                }
                else {
                    upsert = chat
                    data.chatUpserts[chat.id] = upsert
                }
                absorbingChatUpdate(upsert)
                if (data.chatDeletes.has(chat.id)) {
                    data.chatDeletes.delete(chat.id)
                }
            }
            break
        case 'chats.update':
            for (const update of eventData) {
                const chatId = update.id
                const conditionMatches = update.conditional ? isConditionMet(update, data) : true
                if (conditionMatches) {
                    delete update.conditional
                    supersedePendingChatUpdates(pendingChatUpdates, chatId, update)
                    // #3527: the chat has been updated, so ignore any existing chat delete.
                    data.chatDeletes.delete(chatId)
                    // if there is an existing upsert, merge the update into it
                    const upsert = data.historySets.chats[chatId] || data.chatUpserts[chatId]
                    if (upsert) {
                        applyChatUpdate(chatId, upsert, update)
                    }
                    else {
                        // merge the update into the existing update
                        const chatUpdate = data.chatUpdates[chatId] || {}
                        data.chatUpdates[chatId] = applyChatUpdate(chatId, chatUpdate, update)
                    }
                }
                else if (conditionMatches === undefined) {
                    // condition yet to be fulfilled, queue it so later updates for the same chat don't replace it
                    const pending = pendingChatUpdates.get(chatId)
                    if (pending) {
                        pending.push(update)
                        // bound per-chat growth from a flood of conditional updates
                        if (pending.length > 100) pending.splice(0, pending.length - 100)
                    }
                    else {
                        // bound total chats held across flushes, oldest first
                        while (pendingChatUpdates.size >= 10000) {
                            pendingChatUpdates.delete(pendingChatUpdates.keys().next().value)
                        }
                        pendingChatUpdates.set(chatId, [update])
                    }
                }
                // otherwise -- condition not met, update is invalid
            }
            break
        case 'chats.delete':
            for (const chatId of eventData) {
                if (!data.chatDeletes.has(chatId)) {
                    data.chatDeletes.add(chatId)
                }
                // remove any prior updates & upserts
                if (data.chatUpdates[chatId]) {
                    delete data.chatUpdates[chatId]
                }
                pendingChatUpdates.delete(chatId)
                readChats.delete(chatId)
                if (data.chatUpserts[chatId]) {
                    delete data.chatUpserts[chatId]
                }
                if (data.historySets.chats[chatId]) {
                    delete data.historySets.chats[chatId]
                }
            }
            break
        case 'contacts.upsert':
            for (const contact of eventData) {
                let upsert = data.contactUpserts[contact.id]
                if (!upsert) {
                    upsert = data.historySets.contacts[contact.id]
                    if (upsert) {
                        logger.debug({ contactId: contact.id }, 'absorbed contact upsert in contact set')
                    }
                }
                if (upsert) {
                    upsert = Object.assign(upsert, generics_1.trimUndefined(contact))
                }
                else {
                    upsert = contact
                    data.contactUpserts[contact.id] = upsert
                }
                if (data.contactUpdates[contact.id]) {
                    // Merge the earlier update into the stored upsert object.
                    const priorUpdate = data.contactUpdates[contact.id]
                    delete data.contactUpdates[contact.id]
                    Object.assign(upsert, generics_1.trimUndefined(priorUpdate), generics_1.trimUndefined({ ...contact }))
                }
            }
            break
        case 'contacts.update':
            const contactUpdates = eventData
            for (const update of contactUpdates) {
                const id = update.id
                // merge into prior upsert
                const upsert = data.historySets.contacts[id] || data.contactUpserts[id]
                if (upsert) {
                    Object.assign(upsert, update)
                }
                else {
                    // merge into prior update
                    const contactUpdate = data.contactUpdates[id] || {}
                    data.contactUpdates[id] = Object.assign(contactUpdate, update)
                }
            }
            break
        case 'messages.upsert':
            const { messages, type } = eventData
            for (let message of messages) {
                const key = stringifyMessageKey(message.key)
                // #3520: messages that came after a read of their chat
                if (readChats.size) readChats.get(message.key.remoteJid)?.add(key)
                let existing = (_a = data.messageUpserts[key]) === null || _a === void 0 ? void 0 : _a.message
                if (!existing) {
                    existing = data.historySets.messages[key]
                    if (existing) {
                        logger.debug({ messageId: key }, 'absorbed message upsert in message set')
                    }
                }
                // #3562: a copy that failed to decrypt must not replace the readable held one
                if (existing && isFailedCopyOf(existing, message)) {
                    message = existing
                    absorbedChanges(absorbedMessageChanges, key).keptMessage = existing
                }
                else if (existing) {
                    message.messageTimestamp = existing.messageTimestamp
                }
                if (data.messageUpdates[key]) {
                    logger.debug('absorbed prior message update in message upsert')
                    Object.assign(message, data.messageUpdates[key].update)
                    Object.assign(absorbedChanges(absorbedMessageChanges, key).update, data.messageUpdates[key].update)
                    delete data.messageUpdates[key]
                }
                if (data.historySets.messages[key]) {
                    data.historySets.messages[key] = message
                }
                else {
                    data.messageUpserts[key] = {
                        message,
                        type: type === 'notify' || ((_b = data.messageUpserts[key]) === null || _b === void 0 ? void 0 : _b.type) === 'notify'
                            ? 'notify'
                            : type
                    }
                }
            }
            break
        case 'messages.update':
            const msgUpdates = eventData
            for (const { key, update } of msgUpdates) {
                const keyStr = stringifyMessageKey(key)
                const existing = data.historySets.messages[keyStr] || ((_c = data.messageUpserts[keyStr]) === null || _c === void 0 ? void 0 : _c.message)
                if (existing) {
                    Object.assign(existing, update)
                    const changes = absorbedChanges(absorbedMessageChanges, keyStr)
                    Object.assign(changes.update, update)
                    // if the message was received & read by us the chat counter must have been incremented so we need to decrement it, only
                    // once (#3520)
                    // #3562: after a failed copy, whether it was counted/read before is not known
                    if (update.status === Types_1.WAMessageStatus.READ && !key.fromMe && !changes.isOffCount && changes.keptMessage !== existing) {
                        changes.isOffCount = decrementChatReadCounterIfMsgDidUnread(existing)
                    }
                }
                else {
                    const recovered = recoveredMessages.get(keyStr)
                    // its unread increment can be undone once
                    if (recovered
                        && update.status === Types_1.WAMessageStatus.READ
                        && !key.fromMe
                        && decrementChatReadCounterIfMsgDidUnread(recovered)) {
                        recoveredMessages.delete(keyStr)
                    }
                    const msgUpdate = data.messageUpdates[keyStr] || { key, update: {} }
                    Object.assign(msgUpdate.update, update)
                    data.messageUpdates[keyStr] = msgUpdate
                }
            }
            break
        case 'messages.delete':
            const deleteData = eventData
            if ('keys' in deleteData) {
                const { keys } = deleteData
                for (const key of keys) {
                    const keyStr = stringifyMessageKey(key)
                    if (!data.messageDeletes[keyStr]) {
                        data.messageDeletes[keyStr] = key
                    }
                    if (data.messageUpserts[keyStr]) {
                        delete data.messageUpserts[keyStr]
                    }
                    if (data.messageUpdates[keyStr]) {
                        delete data.messageUpdates[keyStr]
                    }
                    // purge every buffered trace, or the deleted message
                    // is still delivered via history/reactions/receipts
                    delete data.historySets.messages[keyStr]
                    delete data.messageReactions[keyStr]
                    delete data.messageReceipts[keyStr]
                    recoveredMessages.delete(keyStr)
                    absorbedMessageChanges.delete(keyStr)
                }
            }
            else {
                // TODO: add support
            }
            break
        // case 'messages.poll': const pollUpdates = eventData for(const { vote, pollUpdateMessageKey } of pollUpdates) { const
        // keyStr = stringifyMessageKey(pollUpdateMessageKey) const existing = data.messagePollings[keyStr] if(existing) {…
        case 'messages.reaction':
            const reactions = eventData
            for (const { key, reaction } of reactions) {
                const keyStr = stringifyMessageKey(key)
                const existing = data.messageUpserts[keyStr]
                if (existing) {
                    messages_1.updateMessageWithReaction(existing.message, reaction)
                    absorbedChanges(absorbedMessageChanges, keyStr).reactions.push(reaction)
                }
                else {
                    data.messageReactions[keyStr] = data.messageReactions[keyStr]
                        || { key, reactions: [] }
                    messages_1.updateMessageWithReaction(data.messageReactions[keyStr], reaction)
                }
            }
            break
        case 'message-receipt.update':
            const receipts = eventData
            for (const { key, receipt } of receipts) {
                const keyStr = stringifyMessageKey(key)
                const existing = data.messageUpserts[keyStr]
                if (existing) {
                    messages_1.updateMessageWithReceipt(existing.message, receipt)
                    absorbedChanges(absorbedMessageChanges, keyStr).receipts.push(receipt)
                }
                else {
                    data.messageReceipts[keyStr] = data.messageReceipts[keyStr]
                        || { key, userReceipt: [] }
                    messages_1.updateMessageWithReceipt(data.messageReceipts[keyStr], receipt)
                }
            }
            break
        case 'groups.update':
            const groupUpdates = eventData
            for (const update of groupUpdates) {
                const id = update.id
                const groupUpdate = data.groupUpdates[id] || {}
                // Merge like contacts: a later stub always carries author fields that may be undefined, and those must not erase values
                // an earlier update in the same window provided.
                data.groupUpdates[id] = Object.assign(groupUpdate, generics_1.trimUndefined(update))
            }
            break
        default:
            throw new Error(`"${event}" cannot be buffered`)
    }
    // App state is the source of truth for a chat's settings, so its updates go on top of what history sync says about the
    // chat: the queued initial-sync ones first, in the order they arrived, then the live ones
    function absorbingChatUpdate(existing) {
        const chatId = existing.id || ''
        const pending = pendingChatUpdates.get(chatId)
        if (pending) {
            const remaining = []
            for (const update of pending) {
                const conditionMatches = update.conditional ? isConditionMet(update, data) : true
                if (conditionMatches) {
                    delete update.conditional
                    logger.debug({ chatId }, 'absorbed chat update in existing chat')
                    concatChats(existing, update)
                    // #3527: the chat came again and took the waiting setting, keep it
                    data.chatDeletes.delete(chatId)
                }
                else if (conditionMatches === false) {
                    logger.debug({ chatId }, 'chat update condition fail, removing')
                }
                else {
                    remaining.push(update)
                }
            }
            if (remaining.length) {
                pendingChatUpdates.set(chatId, remaining)
            }
            else {
                pendingChatUpdates.delete(chatId)
            }
        }
        const update = data.chatUpdates[chatId]
        if (update) {
            logger.debug({ chatId }, 'absorbed chat update in existing chat')
            // #3520: the chat was read while buffered
            if (readChats.has(chatId)) existing.unreadCount = 0
            // history may already have a newer last message than the buffered one
            const olderMessage = !!update.conversationTimestamp
                && !!existing.conversationTimestamp
                && generics_1.toNumber(update.conversationTimestamp) < generics_1.toNumber(existing.conversationTimestamp)
            if (olderMessage) {
                const rest = { ...update }
                delete rest.messages
                delete rest.conversationTimestamp
                concatChats(existing, rest)
            }
            else {
                concatChats(existing, update)
            }
            delete data.chatUpdates[chatId]
        }
    }
    // #3520: messages add to the unread count of a chat, but a read (0) starts it again
    function applyChatUpdate(chatId, chat, update) {
        if (update.unreadCount === 0) {
            chat.unreadCount = 0
            readChats.set(chatId, new Set())
        }
        return concatChats(chat, update)
    }
    function decrementChatReadCounterIfMsgDidUnread(message) {
        // decrement chat unread counter
        // if the message has already been marked read by us
        const chatId = message.key.remoteJid
        const chat = data.chatUpdates[chatId] || data.chatUpserts[chatId]
        const sinceRead = readChats.get(chatId)
        // #3520: the read of the chat already took this message off the count
        if (sinceRead && !sinceRead.has(stringifyMessageKey(message.key))) return false
        if (process_message_1.isRealMessage(message, '')
            && process_message_1.shouldIncrementChatUnread(message)
            && typeof (chat?.unreadCount) === 'number'
            && chat.unreadCount > 0) {
            logger.debug({ chatId: chat.id }, 'decrementing chat counter')
            chat.unreadCount -= 1
            if (chat.unreadCount === 0 && !sinceRead) {
                delete chat.unreadCount
            }
            return true
        }
        return false
    }
}
// #3464: whether an explicit isLatest was seen for a buffered history set
const explicitHistoryIsLatest = new WeakMap()
function buildHistorySetEvent(historySets) {
    return {
        chats: Object.values(historySets.chats),
        messages: Object.values(historySets.messages),
        contacts: Object.values(historySets.contacts),
        syncType: historySets.syncType,
        progress: historySets.progress,
        isLatest: explicitHistoryIsLatest.has(historySets) ? explicitHistoryIsLatest.get(historySets) : false,
        peerDataRequestSessionId: historySets.peerDataRequestSessionId,
        lidPnMappings: historySets.lidPnMappings,
        // some may have expired while the buffer was held (#3394)
        ...(historySets.statuses ? {
            statuses: historySets.statuses
                .filter(post => generics_1.toNumber(post.messageTimestamp) > generics_1.unixTimestampSeconds() - Defaults_1.STATUS_EXPIRY_SECONDS)
                .sort((a, b) => generics_1.toNumber(a.messageTimestamp) - generics_1.toNumber(b.messageTimestamp))
        } : {}),
        recentStickers: historySets.recentStickers || [],
        favoriteStickers: historySets.favoriteStickers || []
    }
}
// #3590: only the kinds the mask marks are looked at; undefined when none held anything
function consolidateEvents(data, dirtyMask) {
    const map = {}
    let hasAny = false
    if ((dirtyMask & DIRTY_BITS['messaging-history.set']) && !data.historySets.empty) {
        hasAny = true
        map['messaging-history.set'] = buildHistorySetEvent(data.historySets)
    }
    const addList = (bit, event, list) => {
        if ((dirtyMask & bit) && list.length) {
            hasAny = true
            map[event] = list
        }
    }
    // Object.values on an unmarked kind is the work being skipped, so each
    // list is only built when its kind is marked
    if (dirtyMask & DIRTY_BITS['chats.upsert']) addList(DIRTY_BITS['chats.upsert'], 'chats.upsert', Object.values(data.chatUpserts))
    if (dirtyMask & DIRTY_BITS['chats.update']) addList(DIRTY_BITS['chats.update'], 'chats.update', Object.values(data.chatUpdates))
    if ((dirtyMask & DIRTY_BITS['chats.delete']) && data.chatDeletes.size) {
        hasAny = true
        map['chats.delete'] = Array.from(data.chatDeletes)
    }
    if (dirtyMask & DIRTY_BITS['messages.upsert']) {
        const messageUpsertList = Object.values(data.messageUpserts)
        if (messageUpsertList.length) {
            hasAny = true
            map['messages.upsert'] = {
                messages: messageUpsertList.map(m => m.message),
                type: messageUpsertList[0].type
            }
        }
    }
    if (dirtyMask & DIRTY_BITS['messages.update']) addList(DIRTY_BITS['messages.update'], 'messages.update', Object.values(data.messageUpdates))
    if (dirtyMask & DIRTY_BITS['messages.delete']) {
        const messageDeleteList = Object.values(data.messageDeletes)
        if (messageDeleteList.length) {
            hasAny = true
            map['messages.delete'] = { keys: messageDeleteList }
        }
    }
    if (dirtyMask & DIRTY_BITS['messages.reaction']) {
        const list = Object.values(data.messageReactions).flatMap(({ key, reactions }) => reactions.map(reaction => ({ key, reaction })))
        addList(DIRTY_BITS['messages.reaction'], 'messages.reaction', list)
    }
    if (dirtyMask & DIRTY_BITS['message-receipt.update']) {
        const list = Object.values(data.messageReceipts).flatMap(({ key, userReceipt }) => userReceipt.map(receipt => ({ key, receipt })))
        addList(DIRTY_BITS['message-receipt.update'], 'message-receipt.update', list)
    }
    if (dirtyMask & DIRTY_BITS['contacts.upsert']) addList(DIRTY_BITS['contacts.upsert'], 'contacts.upsert', Object.values(data.contactUpserts))
    if (dirtyMask & DIRTY_BITS['contacts.update']) addList(DIRTY_BITS['contacts.update'], 'contacts.update', Object.values(data.contactUpdates))
    if (dirtyMask & DIRTY_BITS['groups.update']) addList(DIRTY_BITS['groups.update'], 'groups.update', Object.values(data.groupUpdates))
    return hasAny ? map : undefined
}
function concatChats(a, b) {
    if (b.unreadCount === null && // neutralize unread counter
        a.unreadCount < 0) {
        a.unreadCount = undefined
        b.unreadCount = undefined
    }
    if (typeof a.unreadCount === 'number' && typeof b.unreadCount === 'number') {
        b = { ...b }
        // positive adds; zero is a read reset and replaces (#3537)
        if (b.unreadCount > 0) {
            b.unreadCount = b.unreadCount + Math.max(a.unreadCount, 0)
        }
    }
    return Object.assign(a, b)
}
// #3684: participant included -- the same sender-chosen ID from another
// participant is another message, not a copy of this one
const stringifyMessageKey = (key) => stringifyMessageIdentity(key)

module.exports = {
    makeEventBuffer
}