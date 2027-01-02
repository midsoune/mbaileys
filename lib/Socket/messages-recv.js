"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const node_cache_1 = __importDefault(require("@cacheable/node-cache"))
const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const groups_1 = require("./groups")
const make_mutex_1 = require("../Utils/make-mutex")
const messages_send_1 = require("./messages-send")
const receipt_1 = require("./receipt")
const { parseRemovedRecentStickers, buildStickerReuploadRequest, isStickerUrlExpired, mergeReuploadedStickers } = require("../Utils/stickers")
const { getFirstSync } = require("../Utils/first-sync-settings")
const { makeNonAdminMessageCheck } = require("../Utils/admin-only-groups")
const { flushEvents } = require("../Utils/flush-events")
const { nextTurn } = require("../Utils/map-yielding")
const { makeOfflineNodeProcessor } = require("../Utils/offline-node-processor")
const { destroyedEmitters } = require("../Utils/inbound-decryption")
const { PendingHistory } = require("../Utils/pending-history")
const { OnDemandLRU } = require("../Utils/bounded-lru")
const { deviceCacheKey } = require("./device-cache")
const { AsyncLocalStorage } = require("async_hooks")
const emitOutsideTransaction = AsyncLocalStorage.snapshot()

// WAWebPostMessageHighRetryCountMetric.MAX_RETRY (#3301)
const MAX_WIRE_RETRY_COUNT = 5

// WASmaxInMdPasskeyRequestOptionsMixin (1..4096) & WASmaxMdPasskeyPrologueRequestNotificationRPC (dbsc 32)
const MAX_PASSKEY_REQUEST_OPTIONS_BYTES = 4096
const DBSC_REGISTRATION_BYTES = 32
const validatePasskeyPrologueRequest = (node) => {
    if (node.attrs.from !== WABinary_1.S_WHATSAPP_NET && node.attrs.from !== 's.whatsapp.net') {
        return 'invalid sender'
    }
    if (node.content !== undefined && !Array.isArray(node.content)) {
        return 'expected child elements'
    }
    const optionsNodes = WABinary_1.getBinaryNodeChildren(node, 'passkey_request_options')
    if (optionsNodes.length > 1) return 'multiple passkey_request_options children'
    if (optionsNodes[0]) {
        const { content } = optionsNodes[0]
        if (!(content instanceof Uint8Array) || content.length < 1 || content.length > MAX_PASSKEY_REQUEST_OPTIONS_BYTES) {
            return 'invalid passkey_request_options'
        }
    }
    const dbscNodes = WABinary_1.getBinaryNodeChildren(node, 'dbsc_registration')
    if (dbscNodes.length > 1) return 'multiple dbsc_registration children'
    if (dbscNodes[0]) {
        const { content } = dbscNodes[0]
        if (!(content instanceof Uint8Array) || content.length !== DBSC_REGISTRATION_BYTES) {
            return 'invalid dbsc_registration'
        }
    }
    return undefined
}
// Pairing-code logins set creds.me and creds.registered before pair-success completes
const isSessionPaired = (creds) => Boolean(creds.account || creds.signalIdentities?.length || (creds.me && !creds.pairingCode))

const makeMessagesRecvSocket = (config) => {
    const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation } = config
    // both spellings: the historical typo in Defaults and the correct one;
    // the correct spelling wins when both are set
    const showSecondTick = config.showSecondTick ?? config.showSecendTick ?? false
    // Upstream Baileys 7.1.1 PR #2999: channel posts share the wire ID within a channel, so the send side tracks outstanding
    // publish/mutation ACKs here and the server IDs they carry.
    const pendingNewsletterAcks = new Map()
    const newsletterServerIds = new OnDemandLRU(1024)
    // Direct messages that were sent again to devices they missed (#3483)
    const sentToMissedDevices = new OnDemandLRU(1024)
    const sock = messages_send_1.makeMessagesSocket(config, pendingNewsletterAcks, newsletterServerIds, sentToMissedDevices)
    const { ev, authState, ws, processingMutex, signalRepository, query, upsertMessage, upsertInboundMessage, resyncAppState, onUnexpectedError, assertSessions, sendNode, relayMessage, forgetGroupSenderKey, learnUsernames, getKnownUsername, sendReceipt, uploadPreKeys, groupMetadata, messageRetryManager, sendPeerDataOperationMessage, messageSecurityStore, scheduledMessageCache, messageSecretStore, fetchAccountReachoutTimelock, learnLIDMappings, fetchDefaultDisappearingMode, userDevicesCache, deviceLookups } = sock
    const isBlockedNonAdminMessage = makeNonAdminMessageCheck(config, signalRepository.lidMapping, logger)
    // WABinary.areJidsSameUser compares only the numeric user part, so undefined===undefined was true and a LID equalled a
    // phone number with the same digits.
    const areJidsSameUser = (jid1, jid2) => {
        const normalize = (jid) => {
            if (typeof jid !== 'string' || !jid) return undefined
            const decoded = WABinary_1.jidDecode(jid)
            if (!decoded?.user || !decoded.server) return undefined
            const server = decoded.server === 'c.us' || decoded.server === 'hosted'
                ? 's.whatsapp.net'
                : decoded.server === 'hosted.lid' ? 'lid' : decoded.server
            return `${decoded.user}@${server}`
        }
        const a = normalize(jid1)
        return !!a && a === normalize(jid2)
    }
    // #3604: history chunks are kept in the credentials until finished, so
    // an interrupted sync goes on after the next login
    const sendHistoryReceipt = ({ key }) =>
        sendReceipt(WABinary_1.jidNormalizedUser(key.remoteJid), undefined, [key.id], 'hist_sync')
    const pendingHistory = new PendingHistory({
        creds: authState.creds,
        ev,
        logger,
        secrets: messageSecretStore,
        shouldSync: config.shouldSyncHistoryMessage,
        isOwnJid: (jid) => areJidsSameUser(jid, authState.creds.me?.id) || areJidsSameUser(jid, authState.creds.me?.lid),
        sendReceipt: sendHistoryReceipt,
        upsert: upsertInboundMessage
    })
    // #3564: messages being handled, those left for the next socket, and
    // whether the last connection ended with a logout (the server never
    // sends again what came up to then, so those decryptions finish)
    const handledMessages = { open: 0, stopped: 0 }
    const activeInbounds = new Set()
    let isLoggedOut = false
    // bundles being imported or imported by this socket, so a redelivered bundle is not imported twice automatically
    const importedGroupHistoryBundles = new OnDemandLRU(256)
    let groupHistoryImportsActive = 0
    const groupHistoryImportWaiters = []
    // #3305 fallback base-key cache for repeated retries when messageRetryManager is disabled
    const fallbackBaseKeys = new OnDemandLRU(1024, {
        ttl: 15 * 60 * 1000,
        ttlAutopurge: true
    })
    const saveRetryBaseKey = (addr, id, baseKey) => {
        if (typeof messageRetryManager?.saveBaseKey === 'function') {
            messageRetryManager.saveBaseKey(addr, id, baseKey)
        } else if (addr && id && baseKey?.length) {
            fallbackBaseKeys.set(`${addr}:${id}`, Uint8Array.from(baseKey))
        }
    }
    const hasSameRetryBaseKey = (addr, id, baseKey) => {
        if (typeof messageRetryManager?.hasSameBaseKey === 'function') {
            return messageRetryManager.hasSameBaseKey(addr, id, baseKey)
        }
        const stored = fallbackBaseKeys.get(`${addr}:${id}`)
        return !!stored && !!baseKey && stored.length === baseKey.length &&
            Buffer.from(stored).equals(Buffer.from(baseKey))
    }
    const deleteRetryBaseKey = (addr, id) => {
        if (typeof messageRetryManager?.deleteBaseKey === 'function') {
            messageRetryManager.deleteBaseKey(addr, id)
        } else {
            fallbackBaseKeys.delete(`${addr}:${id}`)
        }
    }
    // Downloads a received MessageHistoryBundle, decodes it and emits its messages with `messaging-history.set`. Each
    // message carries `groupHistoryIndividualMessageInfo.bundleMessageKey` = the bundle's key.
    const importGroupHistoryBundle = async (message) => {
        if (!message || typeof message !== 'object' || !message.key?.id || !message.key?.remoteJid) {
            throw new boom_1.Boom('importGroupHistoryBundle requires a message with key.id and key.remoteJid', { statusCode: 400 })
        }
        const bundle = Utils_1.normalizeMessageContent(message.message)?.messageHistoryBundle
        if (!bundle) {
            throw new boom_1.Boom('message is not a group history bundle', { statusCode: 400 })
        }
        const groupJid = message.key.remoteJid
        if (!groupJid || !WABinary_1.isJidGroup(groupJid) || message.key.fromMe) {
            throw new boom_1.Boom('only bundles received from others in a group can be imported', { statusCode: 400 })
        }
        const meId = authState.creds.me?.id
        const meLid = authState.creds.me?.lid
        if (!meId && !meLid) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }
        if (!Utils_1.isGroupHistoryReceiver(bundle.messageHistoryMetadata, [meId, meLid])) {
            throw new boom_1.Boom('this bundle is not addressed to me', { statusCode: 403 })
        }
        // WAWebGroupHistoryUtils.isGroupHistoryBundleExpired: a bundle without a timestamp counts as expired.
        const sentAt = Utils_1.toNumber(message.messageTimestamp)
        const nowSeconds = Utils_1.unixTimestampSeconds()
        if (!(sentAt > 0) || sentAt > nowSeconds + 300 ||
            sentAt + Utils_1.GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS < nowSeconds) {
            throw new boom_1.Boom('group history bundle expired', { statusCode: 410 })
        }
        const history = await Utils_1.downloadGroupHistoryBundle(bundle)
        const messages = Utils_1.processGroupHistoryBundle(message, history, { meId, meLid })
        // imported messages skip processMessage, so their secrets (poll votes, edits, ...) are stored here
        for (const m of messages) {
            // imported history never went through stanza decoding: stamp the
            // fallback (own-account unknown device = false, fork boolean)
            Utils_1.markFromThis(m, authState.creds.me)
            messageSecurityStore?.rememberMessage(m, authState.creds.me)
        }
        logger.info({ bundle: message.key.id, group: groupJid, count: messages.length }, 'imported group history bundle')
        if (messages.length) {
            ev.emit('messaging-history.set', { chats: [], contacts: [], messages })
        }
        return messages
    }
    const maybeAutoImportGroupHistory = (msg) => {
        const bundle = Utils_1.normalizeMessageContent(msg.message)?.messageHistoryBundle
        const bundleId = msg.key.id
        if (!config.autoImportGroupHistory || !bundle || msg.key.fromMe || !bundleId) {
            return
        }
        const meId = authState.creds.me?.id
        const meLid = authState.creds.me?.lid
        if ((!meId && !meLid) || !Utils_1.isGroupHistoryReceiver(bundle.messageHistoryMetadata, [meId, meLid])) {
            return
        }
        const sentAt = Utils_1.toNumber(msg.messageTimestamp)
        if (!(sentAt > 0) || sentAt > Utils_1.unixTimestampSeconds() + 300) {
            return
        }
        const dedupeKey = `${msg.key.remoteJid}:${bundleId}`
        if (importedGroupHistoryBundles.has(dedupeKey)) {
            return
        }
        // marked before the import so a concurrent redelivery is skipped; a failed import is unmarked so it can be retried
        // each attempt has its own marker, so a failing attempt never unmarks a newer one for the same bundle
        const attempt = Symbol(dedupeKey)
        importedGroupHistoryBundles.set(dedupeKey, attempt)
        if (groupHistoryImportsActive + groupHistoryImportWaiters.length >= 100) {
            importedGroupHistoryBundles.delete(dedupeKey)
            logger.warn({ msgId: bundleId }, 'skipping auto-import of group history bundle, import queue full')
            return
        }
        // the fork has no runDetached: a void promise with a logged catch
        void (async () => {
            if (groupHistoryImportsActive >= 2) {
                await new Promise(resolve => groupHistoryImportWaiters.push(resolve))
            }
            groupHistoryImportsActive++
            try {
                await importGroupHistoryBundle(msg)
            }
            catch (err) {
                if (importedGroupHistoryBundles.peek(dedupeKey) === attempt) {
                    importedGroupHistoryBundles.delete(dedupeKey)
                }
                throw err
            }
        })().catch(err => logger.error({ err, msgId: bundleId }, 'failed to auto-import group history bundle'))
            .finally(() => { groupHistoryImportsActive--; groupHistoryImportWaiters.shift()?.() })
    }

    // this mutex ensures that each retryRequest will wait for the previous one to finish
    const retryMutex = make_mutex_1.makeMutex()

    const msgRetryCache = config.msgRetryCounterCache || new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.MSG_RETRY,
        useClones: false
    })

    // Retry quotas are per direction + chat + participant + id: message ids are only unique within a chat, and an inbound
    // decrypt-failure retry must not consume the quota for resending our own message (or the reverse) when chat, participant and…
    // #3685: full identity (direction + chat + participant + id + fromMe),
    // device suffixes dropped so one author on two devices shares one quota
    const retryCounterKey = (direction, remoteJid, participant, id, fromMe) =>
        JSON.stringify([direction, WABinary_1.jidNormalizedUser(remoteJid) || '', WABinary_1.jidNormalizedUser(participant) || '', id || '', fromMe ? 1 : 0])


    const placeholderResendCache = config.placeholderResendCache || new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.MSG_RETRY,
        useClones: false
    })

    const callOfferCache = new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.CALL_OFFER,
        useClones: false
    })

    // Per-call-id lock so call events for one call are cached and emitted in the order they arrive, even when an offer
    // awaits its mapping write.
    const callMutex = make_mutex_1.makeKeyedMutex()
    const lidMigrationMutex = make_mutex_1.makeKeyedMutex()
    // Serializes the cache/emit section of handleCall across concurrent invocations, in invocation order: live stanzas
    // invoke handleCall synchronously on arrival, offline ones in queue order.
    let callOrderChain = Promise.resolve()
    let callChainPending = 0
    // NodeCache maxKeys throws when full; evict oldest instead so a flood cannot crash the handler.
    const setBoundedCache = async (cache, key, value, maxKeys, ttl) => {
        try {
            const keys = typeof cache.keys === 'function' ? await cache.keys() : []
            if (Array.isArray(keys) && keys.length >= maxKeys && !keys.includes(key)) {
                await cache.del(keys[0])
            }
            await cache.set(key, value, ttl)
        } catch { /* cache is best-effort */ }
    }

    // Call stanza handler (upstream PR #3039, ported for baileys-voip): a plugin registers a handler that sees every <call>
    // stanza before Baileys processes it and may take over the stanza's ack.
    let callStanzaHandler
    const setCallStanzaHandler = (handler) => {
        if (handler !== undefined && handler !== null && typeof handler !== 'function') {
            throw new TypeError('setCallStanzaHandler requires a function, or undefined/null to remove it')
        }
        callStanzaHandler = handler || undefined
    }
    // Handler decisions for call stanzas that processNode passed on to handleCall. The handler runs when a stanza arrives,
    // so a live stanza cannot reach it before an earlier offline one that is still queued.
    const callHandlerAcks = new WeakMap()
    // Offline calls that wait in the ordered chain; later ones wait behind
    // them, so the events of a call keep their order (#3388).
    const queuedCalls = new Set()
    // Call stanzas whose event went out. The server sends a stanza again when it got no ack before the connection ended
    // (#3387).
    const emittedCallStanzas = new OnDemandLRU(1024)
    // A handler that never settles must not block the stanza ack (and, for offline stanzas, the whole queue behind it)
    // forever: if it has not claimed the ack within this window, Baileys acks the stanza itself.
    const CALL_STANZA_HANDLER_TIMEOUT_MS = 5000
    // Runs the registered handler, if any; resolves with true when the
    // handler owns the ack (decision object with ack === 'handled').
    const runCallStanzaHandler = (node) => {
        const handler = callStanzaHandler
        if (!handler) {
            return undefined
        }
        const handled = (decision) => !!decision && typeof decision === 'object' && decision.ack === 'handled'
        const failed = (err) => {
            logger.error({ err, node: WABinary_1.binaryNodeToString(node) }, 'call stanza handler failed')
            return false
        }
        let decision
        try {
            decision = Promise.resolve(handler(node)).then(handled, failed)
        } catch (err) {
            return Promise.resolve(failed(err))
        }
        let timer
        const timedOut = new Promise(resolve => {
            timer = setTimeout(() => {
                logger.warn({ node: WABinary_1.binaryNodeToString(node) }, 'call stanza handler did not claim the ack in time, acking from Baileys')
                resolve(false)
            }, CALL_STANZA_HANDLER_TIMEOUT_MS)
            timer.unref?.()
        })
        return Promise.race([decision, timedOut]).finally(() => clearTimeout(timer))
    }

    // Upstream WABinary exports these; the fork only has them as locals in
    // Utils/jid-plotting, so define them here (same endsWith semantics).
    const isHostedLidUser = (jid) => jid?.endsWith('@hosted.lid')
    const isHostedPnUser = (jid) => jid?.endsWith('@hosted')
    // #3651: retry lookups use the chat JID without device, hosted domains mapped to the plain user chat
    const normalizeRetryChatJid = (jid) => {
        if (isHostedLidUser(jid)) {
            const user = WABinary_1.jidDecode(jid)?.user
            return user ? WABinary_1.jidEncode(user, 'lid') : jid
        }
        if (isHostedPnUser(jid)) {
            const user = WABinary_1.jidDecode(jid)?.user
            return user ? WABinary_1.jidEncode(user, 's.whatsapp.net') : jid
        }
        if (WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid)) {
            return WABinary_1.jidNormalizedUser(jid)
        }
        return jid
    }

    // Placeholder resend guards (#3142): the phone never answers a resend for these unavailable types, nor for messages
    // older than 14 days.
    const EXCLUDED_PLACEHOLDER_UNAVAILABLE_TYPES = new Set([
        'sender_drop',
        'bot_unavailable_fanout',
        'hosted_unavailable_fanout',
        'view_once_unavailable_fanout'
    ])
    const isExcludedPlaceholderNode = (node) => {
        const unavailable = WABinary_1.getBinaryNodeChild(node, 'unavailable')?.attrs
        return !!unavailable && (EXCLUDED_PLACEHOLDER_UNAVAILABLE_TYPES.has(unavailable.type) || unavailable.hosted === 'true')
    }
    const PLACEHOLDER_MAX_AGE_SECONDS = 14 * 24 * 60 * 60
    const isPlaceholderTooOld = (timestamp) => {
        let ts = Utils_1.toNumber(timestamp)
        if (ts > 1e11) ts = Math.floor(ts / 1000) // milliseconds, not seconds
        return ts > 0 && Utils_1.unixTimestampSeconds() - ts > PLACEHOLDER_MAX_AGE_SECONDS
    }
    // #3686: message ids are only unique within a chat and author: key
    // placeholder dedupe by the full identity, not by id alone. The phone's
    // answer can omit the participant, so a claim is also indexed under the
    // author-less alias; the answer uses it only when one candidate waits.
    const placeholderCacheKey = (key) => Utils_1.stringifyMessageIdentity(key)
    const indexPlaceholderClaim = (indexKey, cacheKey) => {
        const existing = placeholderResendCache.get(indexKey)
        const candidates = Array.isArray(existing) ? existing : []
        if (!candidates.includes(cacheKey)) {
            // at most 64 remembered requests per index (#3691)
            placeholderResendCache.set(indexKey, [...candidates, cacheKey].slice(-64))
        }
    }
    const unindexPlaceholderClaim = (indexKey, cacheKey) => {
        const candidates = placeholderResendCache.get(indexKey)
        if (Array.isArray(candidates)) {
            const rest = candidates.filter(candidate => candidate !== cacheKey)
            if (rest.length) placeholderResendCache.set(indexKey, rest)
            else placeholderResendCache.del(indexKey)
        }
    }
    const claimPlaceholder = (key, cacheKey) => {
        placeholderResendCache.set(cacheKey, { key: { ...key } })
        indexPlaceholderClaim(Utils_1.messageIdentityWithoutAuthor(key), cacheKey)
        indexPlaceholderClaim(Utils_1.messageIdentityById(key), cacheKey)
    }
    const deletePlaceholderClaim = (key, cacheKey) => {
        placeholderResendCache.del(cacheKey)
        unindexPlaceholderClaim(Utils_1.messageIdentityWithoutAuthor(key), cacheKey)
        unindexPlaceholderClaim(Utils_1.messageIdentityById(key), cacheKey)
    }
    // #3691: a waiting claim for this message under its other address
    // (LID claim, PN copy, or the reverse), found through the ID index.
    const findPlaceholderClaim = (key, includeDone = false) => {
        const candidates = placeholderResendCache.get(Utils_1.messageIdentityById(key))
        if (!Array.isArray(candidates)) return undefined
        for (const cacheKey of candidates) {
            const value = placeholderResendCache.get(cacheKey)
            if (value && typeof value === 'object' && (includeDone || !value.done) && value.key
                && Utils_1.isSameMessageIdentity(value.key, key) === true) {
                return { cacheKey, value }
            }
        }
        return undefined
    }

    // view-once can wrap any content (viewOnceMessage/V2/V2Extension, also nested in ephemeral/edited wrappers, which
    // normalizeMessageContent unwraps and drops the wrapper) or flag image/video/audio/extended-text.
    const isViewOnceContent = (message, depth = 0) => {
        if (!message || typeof message !== 'object' || depth > 6) return false
        if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true
        for (const type of ['imageMessage', 'videoMessage', 'audioMessage', 'extendedTextMessage', 'documentMessage', 'stickerMessage']) {
            if (message[type]?.viewOnce) return true
        }
        for (const [key, value] of Object.entries(message)) {
            if (key === 'contextInfo' || key === 'messageContextInfo') continue
            if (value && typeof value === 'object' && value.message && isViewOnceContent(value.message, depth + 1)) return true
        }
        return false
    }

    const normalizePnJid = pn => {
        if (!pn || typeof pn !== 'string') return undefined
        if (WABinary_1.isPnUser(pn) || isHostedPnUser(pn)) return WABinary_1.jidNormalizedUser(pn)
        return /^\d+$/.test(pn) ? `${pn}@s.whatsapp.net` : undefined
    }

    // A missing/failed LID<->PN mapping (hosted accounts included) must never
    // kill stanza processing: fall back to the addressing we were given.
    const getJidPair = async (jid, pn, chatJid) => {
        const knownPn = normalizePnJid(pn)
        if (WABinary_1.isLidUser(jid) || isHostedLidUser(jid)) {
            const lid = WABinary_1.jidNormalizedUser(jid)
            let mappedPn = knownPn
            if (!mappedPn) {
                try {
                    mappedPn = normalizePnJid(await signalRepository.lidMapping.getPNForLID(lid))
                } catch (err) {
                    logger.debug({ err, lid }, 'no PN mapping for LID, keeping LID addressing')
                }
            }
            if (mappedPn) {
                return { jid: mappedPn, lid }
            }
            if (typeof config.LidToJid === 'function') {
                try {
                    const resolvedJid = config.LidToJid(lid, chatJid)
                    if (resolvedJid && typeof resolvedJid.then === 'function') {
                        throw new TypeError('LidToJid must be synchronous')
                    }
                    const resolvedPn = normalizePnJid(resolvedJid)
                    if (resolvedPn) {
                        return { jid: resolvedPn, lid }
                    }
                } catch (err) {
                    logger.warn({ err, lid }, 'LidToJid failed, keeping LID addressing')
                }
            }
            return { jid: lid, lid: undefined }
        }
        if (WABinary_1.isJidUser(jid) || isHostedPnUser(jid)) {
            let lid
            try {
                lid = await signalRepository.lidMapping.getLIDForPN(jid)
            } catch (err) {
                logger.debug({ err, jid }, 'no LID mapping for PN, keeping PN addressing')
            }
            return {
                jid: WABinary_1.jidNormalizedUser(jid),
                lid: (WABinary_1.isLidUser(lid) || isHostedLidUser(lid)) ? WABinary_1.jidNormalizedUser(lid) : undefined
            }
        }
        return { jid, lid: undefined }
    }

    // Debounce identity-change session refreshes per JID to avoid bursts
    const identityAssertDebounce = new node_cache_1.default({ stdTTL: 5, useClones: false })

    let sendActiveReceipts = false

    const sendMessageAck = async (node, errorCode) => {
        const { tag, attrs, content } = node || {}
        if (typeof tag !== 'string' || !tag || !attrs || typeof attrs !== 'object' ||
            typeof attrs.id !== 'string' || !attrs.id || typeof attrs.from !== 'string' || !attrs.from) {
            throw new boom_1.Boom('sendMessageAck requires a node with tag, attrs.id and attrs.from', { statusCode: 400 })
        }
        if (errorCode !== undefined && errorCode !== null && !Number.isFinite(Number(errorCode))) {
            throw new boom_1.Boom('sendMessageAck errorCode must be numeric', { statusCode: 400 })
        }
        const stanza = {
            tag: 'ack',
            attrs: {
                id: attrs.id,
                to: attrs.from,
                class: tag
            }
        }

        if (!!errorCode) {
            stanza.attrs.error = errorCode.toString()
        }

        if (!!attrs.participant) {
            stanza.attrs.participant = attrs.participant
        }

        if (!!attrs.recipient) {
            stanza.attrs.recipient = attrs.recipient
        }

        if (!!attrs.type && (tag !== 'message' || WABinary_1.getBinaryNodeChild({ tag, attrs, content }, 'unavailable') || errorCode !== 0)) {
            stanza.attrs.type = attrs.type
        }

        if (tag === 'call' && !stanza.attrs.type) {
            const inner = WABinary_1.getAllBinaryNodeChildren({ tag, attrs, content })[0]
            if (inner?.tag) {
                stanza.attrs.type = inner.tag
            }
        }
        
        if (tag === 'message' && WABinary_1.getBinaryNodeChild({ tag, attrs, content }, 'unavailable')) {
            stanza.attrs.from = authState.creds.me?.id
        }

        logger.debug({ recv: { tag, attrs }, sent: stanza.attrs }, 'sent ack')
        await sendNode(stanza)
    }


    // Highest positive integer `count` on an incoming `<enc>` child, or 0 when absent. (#3301)
    const getIncomingEncRetryCount = (node) => {
        let maxCount = 0
        for (const enc of WABinary_1.getBinaryNodeChildren(node, 'enc')) {
            const parsed = Number(enc.attrs?.count)
            if (Number.isInteger(parsed) && parsed > maxCount) {
                maxCount = parsed
            }
        }
        return maxCount
    }

    // Tells a slow retry receipt that its connection is gone, even if the socket has connected again since (#3384)
    let endedConnections = 0
    ev.on('connection.update', ({ connection }) => {
        if (connection === 'close') {
            endedConnections += 1
        }
    })

    // Resolves to false when no receipt was sent: the retry limit was reached, or the connection ended while a key was
    // saved.
    // #3664: a cache that fails must not stop the retry receipt
    const readRetryCount = async (key) => {
        try {
            return (await msgRetryCache.get(key)) || 0
        } catch (error) {
            logger.warn({ error, key }, 'failed to read the retry count')
            return 0
        }
    }

    const sendRetryRequest = async (node, forceIncludeKeys = false, decodedStatusKind, retryReason) => {
        if (!node || typeof node !== 'object' || !node.attrs?.id || !node.attrs?.from) {
            throw new boom_1.Boom('sendRetryRequest requires a message node with attrs.id and attrs.from', { statusCode: 400 })
        }
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }
        const { fullMessage } = Utils_1.decodeMessageNode(node, authState.creds.me?.id, authState.creds.me?.lid || '')
        fullMessage.statusKind = decodedStatusKind ?? fullMessage.statusKind
        const { key: msgKey } = fullMessage
        const msgId = msgKey.id

        // keep the incremented count local (#3149): re-reading the cache could
        // miss (evicted/custom cache) and report a wrong count in the receipt
        const counterKey = retryCounterKey('in', msgKey?.remoteJid, msgKey?.participant, msgId, msgKey?.fromMe)
        // #3301: a resent message carries the count of the request it answers; continue from it (WAWebHandleMsgSendReceipt) so
        // losing our own count (e.g. a restart) does not start a new round of retry requests.
        const incomingEncRetryCount = getIncomingEncRetryCount(node)
        let retryCount
        if (messageRetryManager) {
            // Restore the durable count so the limit survives a reconnect (#3107)
            const stored = await readRetryCount(counterKey)
            messageRetryManager.restoreRetryCount(counterKey, Math.max(stored, incomingEncRetryCount))
            // Check if we've exceeded max retries using the new system
            if (messageRetryManager.hasExceededMaxRetries(counterKey)) {
                logger.debug({ msgId }, 'reached retry limit with new retry manager')
                // persist the exhausted count (#3301): it may have come only from the incoming <enc count>, and losing it on the next
                // restart would start a new round of requests
                await setBoundedCache(msgRetryCache, counterKey, messageRetryManager.getRetryCount(counterKey), 10000)
                messageRetryManager.markRetryFailed(counterKey)
                return false
            }

            // Increment retry count using new system
            retryCount = messageRetryManager.incrementRetryCount(counterKey)

            // Use the new retry count for the rest of the logic
            await setBoundedCache(msgRetryCache, counterKey, retryCount, 100000)
        }
        else {
            // Fallback to old system
            retryCount = Math.max(await readRetryCount(counterKey), incomingEncRetryCount)

            if (retryCount >= maxMsgRetryCount) {
                // Keep the exhausted counter (#3107): clearing it let a redelivery start a fresh round of retries. Persist it too
                // (#3301): it may have come only from the incoming <enc count>.
                await setBoundedCache(msgRetryCache, counterKey, retryCount, 100000)
                logger.debug({ retryCount, msgId }, 'reached retry limit')
                return false
            }

            retryCount += 1
            await setBoundedCache(msgRetryCache, counterKey, retryCount, 100000)
        }

        const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds
        // F17: the session that failed to decrypt belongs to the AUTHOR.
        const authorJid = msgKey.participant || node.attrs.participant || node.attrs.from
        const authorAltJid = msgKey.participantAlt || node.attrs.participant_pn || node.attrs.participant_lid
        const fromJid = authorJid

        // Check if we should recreate the session
        let shouldRecreateSession = false
        let recreateReason = ''

        if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
            try {
                // Check if we have a session with this JID
                const sessionId = signalRepository.jidToSignalProtocolAddress(fromJid)
                const hasSession = await signalRepository.validateSession(fromJid)
                const result = messageRetryManager.shouldRecreateSession(fromJid, retryCount, hasSession.exists)

                shouldRecreateSession = result.recreate
                recreateReason = result.reason

                if (shouldRecreateSession) {
                    logger.info({ fromJid, retryCount, reason: recreateReason }, 'recreating session for retry')
                    // Delete existing session to force recreation, in both addressing forms: the row may sit under the author's PN or LID
                    // form whichever this stanza used
                    const deletions = { [sessionId]: null }
                    if (authorAltJid && authorAltJid !== authorJid) {
                        try {
                            deletions[signalRepository.jidToSignalProtocolAddress(authorAltJid)] = null
                        } catch { }
                    }
                    if (typeof signalRepository.deleteSession === 'function') {
                        await signalRepository.deleteSession(
                            [authorJid, authorAltJid].filter(Boolean))
                    }
                    else {
                        await authState.keys.set({ session: deletions })
                    }
                    forceIncludeKeys = true
                }
            }
            catch (error) {
                logger.warn({ error, fromJid }, 'failed to check session recreation')
            }
        }

        if (retryCount === 1 && !isExcludedPlaceholderNode(node) && !isPlaceholderTooOld(fullMessage.messageTimestamp)) {
            const placeholderOptions = {
                unavailableType: WABinary_1.getBinaryNodeChild(node, 'unavailable')?.attrs?.type,
                hosted: WABinary_1.getBinaryNodeChild(node, 'unavailable')?.attrs?.hosted === 'true',
                messageTimestamp: fullMessage.messageTimestamp
            }
            // Use new retry manager for phone requests if available
            if (messageRetryManager) {
                // Schedule phone request with delay (like whatsmeow)
                messageRetryManager.schedulePhoneRequest(counterKey, async () => {
                    try {
                        const resendId = await requestPlaceholderResend(msgKey, placeholderOptions)
                        logger.debug(`sendRetryRequest: requested placeholder resend for message ${resendId} (scheduled)`)
                    }
                    catch (error) {
                        logger.warn({ error, msgId }, 'failed to send scheduled phone request');
                    }
                })
            }
            else {
                // requestPlaceholderResend waits 5s before asking the phone; awaiting it here held the retry receipt (and its mutex) for
                // that long, so run it detached with a logged catch
                void requestPlaceholderResend(msgKey, placeholderOptions)
                    .then(resendId => logger.debug(`sendRetryRequest: requested placeholder resend for message ${resendId}`))
                    .catch(error => logger.warn({ error, msgId }, 'failed to request placeholder resend'))
            }
        }

        const deviceIdentity = Utils_1.encodeSignedDeviceIdentity(account, true)
        const includeKeys = retryCount > 1 || forceIncludeKeys || shouldRecreateSession
        let keysNode
        // without a connection there is nothing to prepare, the send below rejects
        if (includeKeys && ws.isOpen !== false) {
            const connection = endedConnections
            try {
                // Resolves when the pre-key is saved. A key that is sent but not saved makes the resent message unreadable.
                keysNode = await authState.keys.transaction(async () => {
                    // always a new key (#3397): the unconfirmed ones may
                    // be in an upload, and a one-time key must have one reader
                    const { creds, keys } = authState
                    const { uploadedUpdate, preKeys } = await Utils_1.getNextPreKeys(
                        { creds: { ...creds, firstUnuploadedPreKeyId: creds.nextPreKeyId }, keys },
                        1
                    )
                    const [keyId] = Object.keys(preKeys)
                    const key = preKeys[+keyId]
                    const node = {
                        tag: 'keys',
                        attrs: {},
                        content: [
                            { tag: 'type', attrs: {}, content: Buffer.from(Defaults_1.KEY_BUNDLE_TYPE) },
                            { tag: 'identity', attrs: {}, content: identityKey.public },
                            Utils_1.xmppPreKey(key, +keyId),
                            Utils_1.xmppSignedPreKey(signedPreKey),
                            { tag: 'device-identity', attrs: {}, content: deviceIdentity }
                        ]
                    }
                    // handout to a peer counts as uploaded: emit uploadedUpdate (not update) so this one-time pre-key is never re-offered in
                    // a later retry receipt
                    emitOutsideTransaction(() => ev.emit('creds.update', uploadedUpdate))
                    return node
                }, authState?.creds?.me?.id || 'sendRetryRequest')
            } catch (err) {
                // #3664: the sender can still resend, as for a first retry receipt, which has no keys
                keysNode = undefined
                logger.error({ err, msgId }, 'failed to prepare the pre-key, sending the retry receipt without keys')
            }

            if (ws.isOpen === false || connection !== endedConnections) {
                logger.warn({ msgId }, 'connection ended while saving the pre-key, retry receipt not sent')
                return false
            }
        }

        const receipt = {
            tag: 'receipt',
            attrs: {
                id: msgId,
                type: 'retry',
                to: node.attrs.from,
                ...(fullMessage.statusKind ? { class: 'status' } : {})
            },
            content: [
                {
                    tag: 'retry',
                    attrs: {
                        count: retryCount.toString(),
                        id: node.attrs.id,
                        t: node.attrs.t,
                        v: '1',
                        // left out when unknown, like WA Web
                        ...(retryReason !== undefined ? { error: retryReason.toString() } : {})
                    }
                },
                {
                    tag: 'registration',
                    attrs: {},
                    content: Utils_1.encodeBigEndian(authState.creds.registrationId)
                },
                ...(keysNode ? [keysNode] : [])
            ]
        }

        if (node.attrs.recipient) {
            receipt.attrs.recipient = node.attrs.recipient
        }

        if (node.attrs.participant) {
            receipt.attrs.participant = node.attrs.participant
        }

        await sendNode(receipt)
        logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt')
        return true
    }

    // Mirrors WAWeb/Handle/PreKeyLow.js: skip a re-issued notification with the same stanza id.
    const inFlightPreKeyLow = new Set()

    const handleEncryptNotification = async (node) => {
        const from = node.attrs.from
        if (from === WABinary_1.S_WHATSAPP_NET) {
            const stanzaId = node.attrs.id
            if (stanzaId && inFlightPreKeyLow.has(stanzaId)) {
                return
            }
            const countChild = WABinary_1.getBinaryNodeChild(node, 'count')
            // WA Web (WAWebHandlePreKeyLow) only refills one-time pre-keys when <count> is present
            if (!countChild) {
                logger.debug({ node }, 'encrypt notification without <count>, nothing to upload')
                return
            }
            const count = +countChild.attrs.value
            // WA Web (WAWebHandlePreKeyLow) uploads on any <count> without reading the value:
            // the server decides when the pool is low. The batch matches WAWebUploadPreKeysJob.
            // During the unconfirmed-upload pause the request is not acted on: the keys are
            // checked when the pause ends (#3450).
            const wait = Utils_1.getPreKeyUploadWait(authState.creds)
            if (wait) {
                logger.debug({ count, wait }, 'recv pre-key count, but the last upload got no confirmation yet')
                return
            }
            logger.debug({ count }, 'recv pre-key count, uploading pre-keys')
            if (stanzaId) {
                inFlightPreKeyLow.add(stanzaId)
            }
            // a full batch takes a while to generate and upload; run it outside the notification
            // lock so other notifications, and the ack of this one, do not wait for it
            Utils_1.runDetached(async () => {
                try {
                    await uploadPreKeys(Defaults_1.INITIAL_PREKEY_COUNT)
                }
                finally {
                    if (stanzaId) {
                        inFlightPreKeyLow.delete(stanzaId)
                    }
                }
            }, logger, { op: 'preKeyLow.uploadPreKeys', stanzaId })
        }
        else {
            const result = await Utils_1.handleIdentityChange(node, {
                meId: authState.creds.me?.id,
                meLid: authState.creds.me?.lid,
                validateSession: signalRepository.validateSession,
                assertSessions,
                debounceCache: identityAssertDebounce,
                logger
            })

            if (result.action === 'no_identity_node') {
                logger.info({ node }, 'unknown encrypt notification')
            }
        }
    }

    const handleGroupNotification = async (fullNode, child, msg) => {
        const actingParticipant = await getJidPair(
            fullNode.attrs.participant,
            fullNode.attrs.participant_pn,
            fullNode.attrs.from
        )
        const affectedNode = WABinary_1.getBinaryNodeChild(child, 'participant')
        const affectedParticipant = await getJidPair(
            affectedNode?.attrs?.jid || fullNode.attrs.participant,
            affectedNode?.attrs?.phone_number || fullNode.attrs.participant_pn,
            fullNode.attrs.from
        )
        const actingParticipantPn = actingParticipant.jid
        const actingParticipantLid = actingParticipant.lid || actingParticipant.jid
        const affectedParticipantPn = affectedParticipant.jid
        const affectedParticipantLid = affectedParticipant.lid || affectedParticipant.jid
        // #3395 group events: fork author convention (PN in author,
        // LID in authorLid) on top of the original event shapes
        const groupId = WABinary_1.jidNormalizedUser(fullNode.attrs.from)
        const groupTimestamp = Number(fullNode.attrs.t) || undefined
        const authorFields = {
            ...(actingParticipantPn ? { author: actingParticipantPn, authorPn: actingParticipantPn } : {}),
            ...(actingParticipant.lid ? { authorLid: actingParticipant.lid } : {}),
            ...(fullNode.attrs.participant_username ? { authorUsername: fullNode.attrs.participant_username } : {})
        }
        const emitGroupUpdate = (change) => ev.emit('groups.update', [{ id: groupId, ...authorFields, ...change }])
        const handledNoStub = () => Object.defineProperty(msg, '__handledNoStub', { value: true })

        switch (child?.tag) {
            case 'create':
                const metadata = groups_1.extractGroupMetadata(child)
                const ownerPair = await getJidPair(metadata.owner || metadata.ownerPn, metadata.ownerPn, metadata.id)
                if (metadata.owner || metadata.ownerPn) {
                    metadata.owner = ownerPair.jid
                    metadata.ownerPn = ownerPair.jid
                    metadata.ownerLid = ownerPair.lid || metadata.ownerLid
                }
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CREATE
                msg.messageStubParameters = [metadata.subject]
                msg.key = {
                    participant: metadata.owner || ownerPair.jid,
                    participantAlt: metadata.ownerLid
                }
                ev.emit('chats.upsert', [{
                    id: metadata.id,
                    name: metadata.subject,
                    conversationTimestamp: metadata.creation,
                }])
                // #3524: settings that waited for this group chat go out now
                getFirstSync(ev)?.addChats([{ id: metadata.id }])
                ev.emit('groups.upsert', [{
                    ...metadata,
                    author: actingParticipantPn,
                    authorPn: actingParticipantPn,
                    authorLid: actingParticipant.lid
                }])
                break
            case 'delete':
                msg.messageStubType = Types_1.WAMessageStubType.COMMUNITY_PARENT_GROUP_DELETED
                msg.messageStubParameters = [affectedParticipantPn, 'delete']
                // #3395: WhatsApp deleted the group/community
                ev.emit('groups.delete', {
                    id: groupId,
                    ...(child.attrs?.reason ? { reason: child.attrs.reason } : {}),
                    ...authorFields,
                    timestamp: groupTimestamp
                })
                break
            case 'reports':
                // #3395: a member reported a message to the admins;
                // read them with groupFetchAdminReports/groupAdminReports
                ev.emit('group.admin-report', { id: groupId, timestamp: groupTimestamp })
                handledNoStub()
                break
            case 'revoke':
                // #3395: an admin cancelled a private (v4) invite
                for (const { attrs } of WABinary_1.getBinaryNodeChildren(child, 'participant')) {
                    if (attrs.jid && attrs.expiration) {
                        ev.emit('group.invite-revoked', {
                            id: groupId,
                            participant: attrs.jid,
                            expiration: Number(attrs.expiration),
                            ...authorFields
                        })
                    }
                }
                handledNoStub()
                break
            case 'groups_dirty': {
                // #3395: these groups changed, WhatsApp did not say how;
                // re-read them (groupMetadataBatch) if you keep a cache
                const jids = [...new Set(WABinary_1.getBinaryNodeChildren(child, 'group')
                    .map(group => group.attrs.jid)
                    .filter(jid => jid && WABinary_1.isJidGroup(jid) && !shouldIgnoreJid(jid))
                    .map(jid => WABinary_1.jidNormalizedUser(jid)))]
                if (jids.length) {
                    ev.emit('groups.dirty', jids)
                }
                handledNoStub()
                break
            }
            case 'membership_approval_request':
                // #3395: this account asked to join and waits for approval
                ev.emit('group.membership-request', {
                    id: groupId,
                    ...(child.attrs?.request_method ? { method: child.attrs.request_method } : {}),
                    ...(WABinary_1.isJidGroup(child.attrs?.parent_group_jid)
                        ? { parentGroupJid: WABinary_1.jidNormalizedUser(child.attrs.parent_group_jid) }
                        : {}),
                    timestamp: groupTimestamp
                })
                handledNoStub()
                break
            case 'no_frequently_forwarded':
            case 'frequently_forwarded_ok':
                emitGroupUpdate({ noFrequentlyForwarded: child.tag === 'no_frequently_forwarded' })
                handledNoStub()
                break
            case 'allow_non_admin_sub_group_creation':
            case 'not_allow_non_admin_sub_group_creation':
                emitGroupUpdate({ allowNonAdminSubGroupCreation: child.tag === 'allow_non_admin_sub_group_creation' })
                handledNoStub()
                break
            case 'growth_locked':
                if (child.attrs?.type && child.attrs?.expiration) {
                    emitGroupUpdate({ growthLock: { type: child.attrs.type, expiration: Number(child.attrs.expiration) } })
                }
                handledNoStub()
                break
            case 'growth_unlocked':
                emitGroupUpdate({ growthLock: null })
                handledNoStub()
                break
            case 'auto_add_disabled':
                emitGroupUpdate({ autoAddDisabled: true })
                handledNoStub()
                break
            case 'group_safety_check':
                emitGroupUpdate({ groupSafetyCheck: true })
                handledNoStub()
                break
            case 'missing_participant_identification':
                emitGroupUpdate({ missingParticipantIdentification: true })
                handledNoStub()
                break
            case 'member_link_mode': {
                const linkMode = child.content?.toString()
                if (linkMode === 'admin_link' || linkMode === 'all_member_link') {
                    emitGroupUpdate({ memberLinkMode: linkMode })
                }
                handledNoStub()
                break
            }
            case 'ephemeral':
            case 'not_ephemeral':
                emitGroupUpdate({
                    ephemeralDuration: +(child.attrs.expiration || 0),
                    ...(child.attrs.trigger ? { ephemeralTrigger: Number(child.attrs.trigger) } : {})
                })
                msg.message = {
                    protocolMessage: {
                        type: WAProto_1.proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
                        ephemeralExpiration: +(child.attrs.expiration || 0)
                    }
                }
                break
            case 'modify': {
                const changed = await Promise.all(WABinary_1.getBinaryNodeChildren(child, 'participant').map(async ({ attrs }) => {
                    const pair = await getJidPair(attrs.jid, attrs.phone_number, fullNode.attrs.from)
                    return {
                        id: attrs.jid,
                        phoneNumber: WABinary_1.isLidUser(attrs.jid) && WABinary_1.isPnUser(attrs.phone_number)
                            ? attrs.phone_number
                            : (pair.jid !== attrs.jid ? pair.jid : undefined),
                        lid: WABinary_1.isPnUser(attrs.jid) && WABinary_1.isLidUser(attrs.lid)
                            ? attrs.lid
                            : (pair.lid || undefined),
                        username: attrs.participant_username || attrs.username || undefined
                    }
                }))
                msg.messageStubParameters = changed.map(a => JSON.stringify(a))
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER
                break
            }
            case 'promote':
            case 'demote':
            case 'remove':
            case 'add':
            case 'leave':
                const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`
                msg.messageStubType = Types_1.WAMessageStubType[stubType]

                const participants = await Promise.all(WABinary_1.getBinaryNodeChildren(child, 'participant').map(async ({ attrs }) => {
                    const pair = await getJidPair(attrs.jid, attrs.phone_number, fullNode.attrs.from)
                    const explicitLid = WABinary_1.isLidUser(attrs.lid) ? attrs.lid : undefined
                    return {
                        id: pair.jid,
                        phoneNumber: pair.jid !== attrs.jid ? pair.jid : undefined,
                        lid: pair.lid || explicitLid,
                        admin: attrs.type || null,
                        notify: attrs.notify
                    }
                }))

                if (participants.length === 1 &&
                    // if recv. "remove" message and sender removed themselves
                    // mark as left
                    (areJidsSameUser(participants[0].id, actingParticipantLid) ||
                        areJidsSameUser(participants[0].id, actingParticipantPn)) &&
                    child.tag === 'remove') {
                    msg.messageStubType = Types_1.WAMessageStubType.GROUP_PARTICIPANT_LEAVE
                }

                msg.messageStubParameters = participants.map(a => JSON.stringify(a))
                break
            case 'subject':
                if (child.attrs.s_o || child.attrs.s_t) {
                    emitGroupUpdate({
                        subject: child.attrs.subject,
                        // #3492: WhatsApp can leave the owner out; an empty field would erase the one the app has. A new owner does clear the
                        // former one's number and username.
                        ...(child.attrs.s_o
                            ? {
                                subjectOwner: child.attrs.s_o,
                                subjectOwnerPn: child.attrs.s_o_pn,
                                subjectOwnerUsername: child.attrs.s_o_username
                            }
                            : {}),
                        ...(child.attrs.s_t ? { subjectTime: Number(child.attrs.s_t) } : {})
                    })
                }
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_SUBJECT
                msg.messageStubParameters = [child.attrs.subject]
                break
            case 'description':
                const description = WABinary_1.getBinaryNodeChild(child, 'delete')
                    ? undefined
                    : WABinary_1.getBinaryNodeChild(child, 'body')?.content?.toString()
                if (child.attrs.id) {
                    emitGroupUpdate({
                        desc: description,
                        descId: child.attrs.id,
                        descTime: groupTimestamp,
                        descOwner: actingParticipantPn,
                        descOwnerPn: actingParticipantPn,
                        descOwnerLid: actingParticipant.lid,
                        descOwnerUsername: fullNode.attrs.participant_username
                    })
                }
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_DESCRIPTION
                msg.messageStubParameters = description ? [description] : undefined
                break
            case 'announcement':
            case 'not_announcement':
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_ANNOUNCE
                msg.messageStubParameters = [(child.tag === 'announcement') ? 'on' : 'off']
                break
            case 'locked':
            case 'unlocked':
                if (child.attrs.threshold) {
                    emitGroupUpdate({ restrict: child.tag === 'locked', restrictThreshold: child.attrs.threshold })
                }
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_RESTRICT
                msg.messageStubParameters = [(child.tag === 'locked') ? 'on' : 'off']
                break
            case 'suspended':
            case 'unsuspended':
                // #3194: WA Web updates metadata only, no system message
                ev.emit('groups.update', [{
                    id: fullNode.attrs.from,
                    suspended: child.tag === 'suspended',
                    ...(actingParticipantPn ? { author: actingParticipantPn, authorPn: actingParticipantPn } : {}),
                    ...(actingParticipant.lid ? { authorLid: actingParticipant.lid } : {})
                }])
                Object.defineProperty(msg, '__handledNoStub', { value: true })
                break
            case 'invite':
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_INVITE_LINK
                msg.messageStubParameters = [child.attrs.code]
                break
            case 'member_add_mode':
                const addMode = child.content
                if (addMode) {
                    msg.messageStubType = Types_1.WAMessageStubType.GROUP_MEMBER_ADD_MODE
                    msg.messageStubParameters = [addMode.toString()]
                }
                break
            case 'membership_approval_mode':
                const approvalMode = WABinary_1.getBinaryNodeChild(child, 'group_join')
                if (approvalMode && child.attrs.triggered) {
                    emitGroupUpdate({ joinApprovalMode: approvalMode.attrs.state === 'on', joinApprovalTrigger: child.attrs.triggered })
                }
                if (approvalMode) {
                    msg.messageStubType = Types_1.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE
                    msg.messageStubParameters = [approvalMode.attrs.state]
                }
                break
            case 'created_membership_requests':
            case 'revoked_membership_requests': {
                // #3395: applicants can ride in <requested_user> children (several at once), older stanzas use <participant>, and a
                // childless creation means the actor applied themselves.
                const created = child.tag === 'created_membership_requests'
                const requested = created ? WABinary_1.getBinaryNodeChildren(child, 'requested_user') : []
                let entries = requested.length ? requested : WABinary_1.getBinaryNodeChildren(child, 'participant')
                if (created && !entries.length && !(Array.isArray(child.content) && child.content.length)) {
                    entries = [{ tag: 'requested_user', attrs: { jid: fullNode.attrs.participant, phone_number: fullNode.attrs.participant_pn } }]
                }
                const applicants = []
                for (const { attrs } of entries) {
                    if (!attrs.jid) {
                        continue
                    }
                    const pair = await getJidPair(attrs.jid, attrs.phone_number, fullNode.attrs.from)
                    applicants.push({
                        lid: pair.lid || (WABinary_1.isLidUser(attrs.jid) ? WABinary_1.jidNormalizedUser(attrs.jid) : undefined),
                        pn: pair.jid,
                        username: attrs.username || attrs.participant_username || undefined,
                        parentGroupJid: WABinary_1.isJidGroup(child.attrs.parent_group_jid)
                            ? WABinary_1.jidNormalizedUser(child.attrs.parent_group_jid)
                            : undefined,
                        suppressSystemMessage: child.attrs.suppress_sys_msg === undefined
                            ? undefined
                            : child.attrs.suppress_sys_msg === 'true'
                    })
                }
                if (!applicants.length) {
                    applicants.push({ lid: affectedParticipant.lid, pn: affectedParticipantPn })
                }
                const actionFor = (applicant) => created
                    ? 'created'
                    : (areJidsSameUser(applicant.lid, actingParticipantLid) || areJidsSameUser(applicant.pn, actingParticipantPn))
                        ? 'revoked'
                        : 'rejected'
                msg.messageStubType = Types_1.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
                msg.messageStubParameters = [
                    JSON.stringify(applicants[0]),
                    actionFor(applicants[0]),
                    created ? child.attrs.request_method : undefined
                ]
                // the stub carries one applicant (process-message emits group.join-request for it); extra applicants would be lost, so
                // emit their join-request directly
                for (const applicant of applicants.slice(1)) {
                    ev.emit('group.join-request', {
                        id: groupId,
                        ...authorFields,
                        participant: applicant.lid,
                        participantPn: applicant.pn,
                        participantUsername: applicant.username,
                        parentGroupJid: applicant.parentGroupJid,
                        suppressSystemMessage: applicant.suppressSystemMessage,
                        action: actionFor(applicant),
                        method: created ? child.attrs.request_method : undefined
                    })
                }
                break
            }
            case 'link':
            case 'unlink':
                const type = child.attrs?.unlink_type || child.attrs?.link_type
                const stubMap = {
                    parent_group: Types_1.WAMessageStubType[`COMMUNITY_${child.tag.toUpperCase()}_PARENT_GROUP`],
                    sibling_group: Types_1.WAMessageStubType[`COMMUNITY_${child.tag.toUpperCase()}_SIBLING_GROUP`],
                    sub_group: Types_1.WAMessageStubType[`COMMUNITY_${child.tag.toUpperCase()}_SUB_GROUP`]
                }
                const groups = WABinary_1.getBinaryNodeChildren(child, 'group')
                    .map(g => g.attrs?.jid || g.attrs?.subject || '')
                    .filter(x => x)
                msg.messageStubType = stubMap?.[type] || Types_1.WAMessageStubType[`COMMUNITY_${child.tag.toUpperCase()}_PARENT_GROUP`]
                msg.messageStubParameters = [affectedParticipantPn, child.tag, groups]
                // #3395 structured link/unlink event; direction says what
                // `groups` are to this group
                if (['parent_group', 'sub_group', 'sibling_group'].includes(type)) {
                    const linked = WABinary_1.getBinaryNodeChildren(child, 'group')
                        .filter(g => g.attrs?.jid && WABinary_1.isJidGroup(g.attrs.jid))
                        .map(g => ({
                            id: WABinary_1.jidNormalizedUser(g.attrs.jid),
                            subject: g.attrs.subject,
                            subjectTime: g.attrs.s_t ? Number(g.attrs.s_t) : undefined,
                            hiddenGroup: type !== 'parent_group' && child.tag === 'link'
                                ? !!WABinary_1.getBinaryNodeChild(g, 'hidden_group')
                                : undefined
                        }))
                    if (type === 'parent_group' && (linked.length || child.tag === 'unlink')) {
                        const parent = child.tag === 'link' ? linked[0] : undefined
                        emitGroupUpdate({ linkedParent: parent?.id, linkedParentSubject: parent?.subject })
                    }
                    ev.emit('community.groups.update', {
                        id: groupId,
                        action: child.tag,
                        direction: type,
                        groups: linked,
                        ...(child.attrs.unlink_reason ? { reason: child.attrs.unlink_reason } : {}),
                        ...authorFields,
                        timestamp: groupTimestamp
                    })
                }
                break
            case 'linked_group_promote':
            case 'linked_group_demote': {
                const stubtype = `COMMUNITY_PARTICIPANT_${child.tag.split('_')[2].toUpperCase()}`
                const linkedParticipants = await Promise.all(WABinary_1.getBinaryNodeChildren(child, 'participant')
                    .filter(p => p.attrs.jid)
                    .map(async p => {
                        const pair = await getJidPair(p.attrs.jid, p.attrs.phone_number, fullNode.attrs.from)
                        return {
                            id: pair.jid,
                            phoneNumber: pair.jid !== p.attrs.jid ? pair.jid : undefined,
                            lid: pair.lid || (WABinary_1.isLidUser(p.attrs.lid) ? p.attrs.lid : undefined),
                            username: p.attrs.participant_username || p.attrs.username || undefined,
                            admin: p.attrs.type || null
                        }
                    }))
                msg.messageStubType = Types_1.WAMessageStubType[stubtype]
                msg.messageStubParameters = linkedParticipants.map(p => p.id)
                // #3395: role change inside a linked group
                if (linkedParticipants.length) {
                    ev.emit('community-participants.update', {
                        id: groupId,
                        ...(WABinary_1.isJidGroup(child.attrs.jid)
                            ? { linkedGroupJid: WABinary_1.jidNormalizedUser(child.attrs.jid) }
                            : {}),
                        ...authorFields,
                        action: child.tag === 'linked_group_promote' ? 'promote' : 'demote',
                        participants: linkedParticipants
                    })
                }
                break
            }
            case 'created_sub_group_suggestion':
                msg.messageStubType = Types_1.WAMessageStubType.SUGGESTED_SUBGROUP_ANNOUNCE
                msg.messageStubParameters = [affectedParticipantPn, 'add']
                break
            case 'revoked_sub_group_suggestions':
                const res = WABinary_1.getBinaryNodeChildren(child, 'sub_group_suggestions')[0]
                const reason = res?.attrs?.reason
                if (reason === 'approved') msg.messageStubType = Types_1.WAMessageStubType.GROUP_CREATE
                else msg.messageStubType = Types_1.WAMessageStubType.GENERIC_NOTIFICATION
                msg.messageStubParameters = [affectedParticipantPn, reason]
                break
            default:
                logger.warn({ tag: child?.tag, from: fullNode.attrs.from }, 'Unhandled group node')
                msg.messageStubType = Types_1.WAMessageStubType.GENERIC_NOTIFICATION
                msg.messageStubParameters = [child?.tag || 'unknown']
                break
        }
        // a handled-looking child that produced neither stub nor message
        // (e.g. member_add_mode without content) must not vanish silently
        if (!msg.messageStubType && !msg.message && !msg.__handledNoStub) {
            logger.warn({ tag: child?.tag, from: fullNode.attrs.from }, 'group notification produced no stub, emitting generic')
            msg.messageStubType = Types_1.WAMessageStubType.GENERIC_NOTIFICATION
            msg.messageStubParameters = [child?.tag || 'unknown']
        }
        // stub parameters are strings on the wire: nested arrays/objects (link/unlink group lists) rendered as [object Object],
        // and undefined entries broke proto conversion
        if (Array.isArray(msg.messageStubParameters)) {
            msg.messageStubParameters = msg.messageStubParameters
                .filter(v => v !== undefined && v !== null)
                .map(v => typeof v === 'object' ? JSON.stringify(v) : String(v))
        }
        // notify on a w:gp2 notification is the author's push name; for a join
        // request it is the only name an admin sees
        const notify = fullNode.attrs.notify
        if (notify && (msg.messageStubType || msg.message)) {
            msg.pushName = notify
        }
    }

    const handleNewsletterNotification = (id, node) => {
        Utils_1.emitNewsletterLiveUpdate(ev, node, id)
        const messages = WABinary_1.getBinaryNodeChild(node, 'messages')
        const message = WABinary_1.getBinaryNodeChild(node, 'message')
        const serverId = node.attrs.server_id

        const reactionsList = WABinary_1.getBinaryNodeChild(node, 'reactions')
        const viewsList = WABinary_1.getBinaryNodeChild(node, 'views_count')

        if (reactionsList) {
            const reactions = WABinary_1.getBinaryNodeChildren(reactionsList, 'reaction')

            if (reactions.length === 0) {
                ev.emit('newsletter.reaction', {
                    id,
                    newsletter_server_id: serverId,
                    reaction: {
                        removed: true
                    }
                })
            }

            reactions.forEach(item => {
                ev.emit('newsletter.reaction', {
                    id,
                    newsletter_server_id: serverId,
                    reaction: {
                        code: item.attrs?.code,
                        count: Number.isFinite(+item.attrs?.count) ? +item.attrs.count : 0
                    }
                })
            })
        }

        // views_count is a single node carrying the count in its attrs,
        // not a list of nodes
        if (viewsList) {
            ev.emit('newsletter.view', {
                id,
                newsletter_server_id: serverId,
                count: Number.isFinite(+viewsList.attrs?.count) ? +viewsList.attrs.count : 0
            })
        }
    }

    // A scheduled message arrives early as a `conditionalRevealMessage`, and its key comes later in a reveal notification
    // (WAWebConditionalRevealPreProcessor, #3163). If the key already came, the message is decrypted now.
    const preProcessScheduledMessage = async (node, msg) => {
        const scheduled = Utils_1.normalizeMessageContent(msg.message)?.conditionalRevealMessage
        const revealKeyId = scheduled?.revealKeyId
        if (!scheduled || !revealKeyId || !scheduled.encIv?.length || !scheduled.encPayload?.length) return
        try {
            const outerMessageSecret = msg.message?.messageContextInfo?.messageSecret
            const meta = Utils_1.parseScheduledMessageMeta(node)
            const stanzaMeta = meta?.revealKeyId === revealKeyId ? meta : undefined
            // a key in the stanza means you scheduled it from your phone: it is shown once it is posted
            if (!stanzaMeta?.revealKey) {
                const orphanKey = await scheduledMessageCache.get(Utils_1.orphanRevealKeyCacheKey(revealKeyId))
                if (orphanKey) {
                    try {
                        msg.message = Utils_1.decryptConditionalRevealMessage(
                            scheduled,
                            Buffer.from(orphanKey, 'base64'),
                            outerMessageSecret
                        )
                        await scheduledMessageCache.del(Utils_1.orphanRevealKeyCacheKey(revealKeyId))
                        logger.debug({ key: msg.key }, 'revealed scheduled message with a key that arrived first')
                        return
                    } catch (error) {
                        logger.warn({ error, key: msg.key }, 'failed to decrypt scheduled message with an early reveal key')
                    }
                }
            }
            const pending = {
                key: {
                    remoteJid: msg.key.remoteJid,
                    remoteJidAlt: msg.key.remoteJidAlt,
                    fromMe: msg.key.fromMe,
                    id: msg.key.id,
                    participant: msg.key.participant,
                    participantAlt: msg.key.participantAlt
                },
                pushName: msg.pushName,
                verifiedBizName: msg.verifiedBizName,
                encIv: Buffer.from(scheduled.encIv).toString('base64'),
                encPayload: Buffer.from(scheduled.encPayload).toString('base64'),
                ...(outerMessageSecret?.length
                    ? { outerMessageSecret: Buffer.from(outerMessageSecret).toString('base64') }
                    : {}),
                ...(stanzaMeta?.revealKey ? { revealKey: Buffer.from(stanzaMeta.revealKey).toString('base64') } : {}),
                scheduledTimestamp: stanzaMeta?.scheduledTimestamp || 0
            }
            if (scheduled.encPayload.length > 64 * 1024 * 1024) {
                logger.warn({ key: msg.key }, 'scheduled message payload too large, not caching')
                return
            }
            await setBoundedCache(scheduledMessageCache, Utils_1.pendingScheduledMessageCacheKey(revealKeyId), pending, 10000, Utils_1.scheduledMessageRetentionSeconds())
        } catch (error) {
            logger.warn({ error, key: msg.key }, 'failed to process scheduled message')
        }
    }

    // Decrypts a held scheduled message and emits it with its original key, at its scheduled time
    const revealScheduledMessage = async (revealKeyId, pending, revealKey, timestamp) => {
        let message
        try {
            message = Utils_1.decryptConditionalRevealMessage(
                { encIv: Buffer.from(pending.encIv, 'base64'), encPayload: Buffer.from(pending.encPayload, 'base64') },
                revealKey,
                pending.outerMessageSecret ? Buffer.from(pending.outerMessageSecret, 'base64') : undefined
            )
        } catch (error) {
            // WA Web drops a record it can't decrypt
            logger.warn({ error, key: pending.key }, 'failed to decrypt scheduled message')
            await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
            return
        }
        const revealed = {
            key: pending.key,
            message,
            messageTimestamp: timestamp || Utils_1.unixTimestampSeconds(),
            ...(pending.pushName ? { pushName: pending.pushName } : {}),
            ...(pending.verifiedBizName ? { verifiedBizName: pending.verifiedBizName } : {})
        }
        // no processingMutex here: the only callers run inside handleNotification, which already holds it, and the mutex is not
        // re-entrant (re-acquiring it deadlocked the notification queue)
        Utils_1.cleanMessage(revealed, authState.creds.me?.id, authState.creds.me?.lid || '')
        await upsertMessage(revealed, 'notify')
        await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
    }

    // WA Web compares users by LID, since one side can be a phone number
    const isSameScheduledMessageChat = async (notificationChat, pendingChat) => {
        if (!pendingChat) return true
        if (!notificationChat) return false
        const a = WABinary_1.jidNormalizedUser(notificationChat)
        const b = WABinary_1.jidNormalizedUser(pendingChat)
        if (a === b) return true
        const isUser = (jid) => WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid)
        if (!isUser(a) || !isUser(b)) return false
        const toLid = async (jid) => {
            if (WABinary_1.isLidUser(jid)) return jid
            try {
                return await signalRepository.lidMapping.getLIDForPN(jid)
            } catch (err) {
                logger.debug({ err, jid }, 'no LID mapping for scheduled-message chat compare')
                return undefined
            }
        }
        const [lidA, lidB] = await Promise.all([toLid(a), toLid(b)])
        return !!lidA && !!lidB && WABinary_1.jidNormalizedUser(lidA) === WABinary_1.jidNormalizedUser(lidB)
    }

    // WAWebScheduledMsgRevealNotificationHandler: the key arrives for someone else's scheduled message
    const handleScheduledMessageReveal = async (data) => {
        const payload = data?.xwa2_notify_scheduled_message_reveal
        const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined
        const revealKey = typeof payload?.rk === 'string' ? Utils_1.decodeScheduledMessageRevealKey(payload.rk) : undefined
        if (!revealKeyId || !revealKey) {
            logger.warn('scheduled message reveal notification missing rkid or a valid rk')
            return
        }
        const pending = await scheduledMessageCache.get(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
        if (!pending) {
            // the key can come before the message
            await scheduledMessageCache.set(Utils_1.orphanRevealKeyCacheKey(revealKeyId), Buffer.from(revealKey).toString('base64'), Utils_1.scheduledMessageRetentionSeconds())
            return
        }
        // your own scheduled messages are shown by the post notification
        if (pending.revealKey) return
        if (pending.key.fromMe) {
            await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
            return
        }
        const notificationChat = typeof payload?.chat_jid === 'string' ? payload.chat_jid : undefined
        if (!(await isSameScheduledMessageChat(notificationChat, pending.key.remoteJid ?? undefined))) {
            logger.warn({ key: pending.key }, 'scheduled message reveal is for another chat, ignoring')
            return
        }
        await revealScheduledMessage(
            revealKeyId,
            pending,
            revealKey,
            Utils_1.toNumber(Number(payload?.st) || 0) || pending.scheduledTimestamp
        )
    }

    // WAWebScheduledMsgPostNotificationHandler: a message you scheduled from your phone was posted, or failed
    const handleScheduledMessagePost = async (data) => {
        const payload = data?.xwa2_notify_scheduled_message_post
        const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined
        const status = typeof payload?.status === 'string' ? payload.status : undefined
        if (!revealKeyId || !status) {
            logger.warn('scheduled message post notification missing rkid or status')
            return
        }
        const pending = await scheduledMessageCache.get(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
        if (!pending) {
            logger.debug({ revealKeyId }, 'no scheduled message for post notification')
            return
        }
        if (status !== 'SUCCESS') {
            logger.warn({ key: pending.key, status }, 'scheduled message failed to post')
            // clear first: a redelivered post notification must not re-emit ERROR
            await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
            ev.emit('messages.update', [{ key: pending.key, update: { status: Types_1.WAMessageStatus.ERROR } }])
            return
        }
        // WA Web keeps a record without a key
        if (!pending.revealKey) return
        await revealScheduledMessage(
            revealKeyId,
            pending,
            Buffer.from(pending.revealKey, 'base64'),
            pending.scheduledTimestamp
        )
    }

    const acceptNumberChange = Utils_1.makeAddressChangeFilter()
    const acceptLidChange = Utils_1.makeAddressChangeFilter()

    // says that a contact has a new LID; no session or phone number moves over (WAWebMexLidChangeNotificationHandler, #3397)
    const handleLidChangeNotification = (data, t) => {
        const payload = data?.xwa2_notify_lid_change
        const oldLid = WABinary_1.jidNormalizedUser(payload?.old ?? undefined)
        const newLid = WABinary_1.jidNormalizedUser(payload?.new ?? undefined)
        if (!WABinary_1.isLidUser(oldLid) || !WABinary_1.isLidUser(newLid) || oldLid === newLid) {
            logger.warn('ignoring a LID change without two different LIDs')
            return
        }
        if (shouldIgnoreJid(oldLid) || shouldIgnoreJid(newLid)) return
        const markHandled = acceptLidChange(oldLid, newLid, Number(t) || undefined)
        if (!markHandled) {
            logger.debug({ oldLid, newLid, t }, 'ignoring a LID change that is a duplicate or older than the last one')
            return
        }
        markHandled()
        ev.emit('contacts.lid-change', { oldLid, newLid })
    }

    // handles a contacts notification of the server (WAWebHandleContactNotification, #3397)
    const handleContactsNotification = async (node) => {
        const modify = WABinary_1.getBinaryNodeChild(node, 'modify')
        if (modify) {
            const change = Utils_1.parseNumberChange(modify, node.attrs.t)
            if (!change) {
                logger.warn('ignoring a number change without two phone numbers')
                return
            }
            const { oldJid, newJid, oldLid, newLid, timestamp } = change
            if ([oldJid, newJid, oldLid, newLid].some(jid => jid && shouldIgnoreJid(jid))) return
            // before the mapping, which moves sessions too
            const markHandled = acceptNumberChange(oldJid, newJid, timestamp, [oldLid, newLid])
            if (!markHandled) {
                logger.debug({ oldJid, newJid, timestamp }, 'ignoring a number change that is a duplicate or older than the last one')
                return
            }
            if (oldLid && newLid) {
                // a LID has one phone number, so a LID that stayed the
                // same only goes with the new one
                const pairs = [{ lid: newLid, pn: newJid }]
                if (oldLid !== newLid) pairs.unshift({ lid: oldLid, pn: oldJid })
                const learn = () => learnLIDMappings
                    ? learnLIDMappings(pairs)
                    : signalRepository.lidMapping.storeLIDPNMappings(pairs)
                // The session can have moved before a write fails, so try again. If that fails too, the change isn't marked as handled,
                // and the next copy of it stores the pairs.
                await learn()
                    .catch(learn)
                    .then(markHandled, err => logger.warn({ err }, 'failed to store the LID mappings of a number change'))
            } else {
                markHandled()
            }
            ev.emit('contacts.number-change', change)
            return
        }

        const updated = WABinary_1.jidNormalizedUser(WABinary_1.getBinaryNodeChild(node, 'update')?.attrs.jid)
        if (updated) {
            // WA Web fetches the picture and About again. An update by
            // hash names nobody, so it is not looked up.
            if (!shouldIgnoreJid(updated)) ev.emit('contacts.update', [{ id: updated, imgUrl: 'changed' }])
            return
        }

        const sync = WABinary_1.getBinaryNodeChild(node, 'sync')
        if (sync) {
            const after = Number(sync.attrs.after)
            ev.emit('contacts.sync-request', after > 0 ? { after } : {})
        }
    }

    const handleMexNotification = async (id, node, parentNode) => {
        try {
            const operation = node?.attrs?.op_name
            const content = node?.content ? JSON.parse(node.content.toString()) : null
            if (!content) {
                logger.warn({ id, operation }, 'mex notification without content')
                return
            }

            let contentPath
            let action

            if (operation === 'NotificationScheduledMessageReveal' || content.data?.xwa2_notify_scheduled_message_reveal) {
                await handleScheduledMessageReveal(content.data)
                return
            }
            if (operation === 'NotificationScheduledMessagePost' || content.data?.xwa2_notify_scheduled_message_post) {
                await handleScheduledMessagePost(content.data)
                return
            }
            if (operation === 'LidChangeNotification' || content.data?.xwa2_notify_lid_change) {
                handleLidChangeNotification(content.data, parentNode?.attrs?.t ?? node?.attrs?.t)
                return
            }

            if (operation === Types_1.MexOperations.UPDATE) {
                contentPath = Object.values(content.data || {}).find(v => v && typeof v === 'object' && v.thread_metadata)
                if (contentPath) {
                    ev.emit('newsletter-settings.update', {
                        id,
                        update: contentPath.thread_metadata?.settings
                    })
                }
            }
            else if (operation === Types_1.MexUpdatesOperations.GROUP_MEMBER_LINK) {
                contentPath = content.data?.[Types_1.XWAPathsMexUpdates.GROUP_SHARING_CHANGE]
                if (contentPath) {
                    const author = await getJidPair(contentPath.updated_by?.id, contentPath.updated_by?.pn, id)
                    ev.emit('groups.update', [{
                        id,
                        author: author.jid,
                        authorLid: author.lid,
                        member_link_mode: contentPath.properties?.member_link_mode,
                        // #3395 normalized name, same values as metadata.memberLinkMode
                        memberLinkMode: contentPath.properties?.member_link_mode === 'ALL_MEMBER_LINK'
                            ? 'all_member_link'
                            : contentPath.properties?.member_link_mode === 'ADMIN_LINK'
                                ? 'admin_link'
                                : undefined
                    }])
                }
            }
            else if (operation === Types_1.MexUpdatesOperations.GROUP_LIMIT_SHARING) {
                contentPath = content.data?.[Types_1.XWAPathsMexUpdates.GROUP_SHARING_CHANGE]
                if (contentPath) {
                    const author = await getJidPair(contentPath.updated_by?.id, contentPath.updated_by?.pn, id)
                    const limitSharingUpdate = {
                        id,
                        author: author.jid,
                        authorLid: author.lid,
                        action: `${contentPath.properties?.limit_sharing?.limit_sharing_enabled ? 'on' : 'off'}`,
                        enabled: !!contentPath.properties?.limit_sharing?.limit_sharing_enabled,
                        trigger: contentPath.properties?.limit_sharing?.limit_sharing_trigger,
                        update_time: contentPath.update_time
                    }
                    ev.emit('limit-sharing.update', limitSharingUpdate)
                    ev.emit('advanced-chat-privacy.update', limitSharingUpdate)
                }
            }
            else if (operation === Types_1.MexUpdatesOperations.GROUP_MEMBER_SHARE_HISTORY) {
                // WAWebMexGroupPropertyUpdateNotificationHandler,
                // NotificationGroupMemberShareGroupHistoryModePropertyUpdate
                contentPath = content.data?.[Types_1.XWAPathsMexUpdates.GROUP_SHARING_CHANGE]
                if (contentPath) {
                    const mode = contentPath.properties?.member_share_group_history_mode
                    const groupId = typeof contentPath.id === 'string' ? WABinary_1.jidNormalizedUser(contentPath.id) : ''
                    if (!WABinary_1.isJidGroup(groupId) || typeof mode !== 'string' || !mode) {
                        logger.warn({ id: contentPath.id }, 'group share history mode notification missing or invalid payload')
                    }
                    else if (!shouldIgnoreJid(groupId)) {
                        const author = await getJidPair(contentPath.updated_by?.id, contentPath.updated_by?.pn, id)
                        // WAWebGroupHistoryShareMode.getMemberShareGroupHistoryModeFromMexType maps anything else to admin_share
                        ev.emit('groups.update', [{
                            id: groupId,
                            memberShareGroupHistoryMode: mode === 'ALL_MEMBER_SHARE' ? 'all_member_share' : 'admin_share',
                            author: author.jid,
                            authorLid: author.lid,
                        }])
                    }
                }
            }
            else if (operation === Types_1.MexUpdatesOperations.OWNER_COMMUNITY) {
                contentPath = content.data?.[Types_1.XWAPathsMexUpdates.COMMUNITY_OWNER_CHANGE]
                if (contentPath) {
                    const author = await getJidPair(contentPath.updated_by?.id, contentPath.updated_by?.pn, id)
                    const rawUser = contentPath.role_updates?.[0]?.user
                    const user = await getJidPair(rawUser?.jid || rawUser?.pn, rawUser?.pn, id)
                    ev.emit('community-owner.update', {
                        id,
                        author: author.jid,
                        authorLid: author.lid,
                        user: user.jid,
                        userLid: user.lid,
                        new_role: contentPath.role_updates?.[0]?.new_role,
                        update_time: contentPath.update_time
                    })
                }
            }
            else if (operation === Types_1.MexOperations.PROMOTE || operation === Types_1.MexOperations.DEMOTE) {
                if (operation === Types_1.MexOperations.PROMOTE) {
                    action = 'promote'
                    contentPath = Object.values(content.data || {}).find(v => v && typeof v === 'object' && v.actor && v.user)
                }
                else {
                    action = 'demote'
                    contentPath = Object.values(content.data || {}).find(v => v && typeof v === 'object' && v.actor && v.user)
                }

                if (contentPath) {
                    const actor = await getJidPair(contentPath.actor?.id || contentPath.actor?.pn, contentPath.actor?.pn, id)
                    const user = await getJidPair(contentPath.user?.id || contentPath.user?.pn, contentPath.user?.pn, id)
                    ev.emit('newsletter-participants.update', {
                        id,
                        author: actor.jid || '',
                        authorLid: actor.lid,
                        user: user.jid || '',
                        userLid: user.lid,
                        new_role: contentPath.user_new_role,
                        action
                    })
                }
                else {
                    logger.warn({ id, operation }, 'unknown or malformed mex notification')
                }
            }
            else {
                logger.warn({ id, operation }, 'unknown mex notification operation')
            }
        }
        catch (error) {
            // logged, then acked by the caller: a malformed mex payload is
            // permanent, nacking it would redeliver it forever
            logger.error({ id, node, error }, 'error in handleMexNotification')
        }
    }

    const processNotification = async (node) => {
        const result = {}
        const [child] = WABinary_1.getAllBinaryNodeChildren(node)
        const nodeType = node.attrs.type
        const from = WABinary_1.jidNormalizedUser(node.attrs.from)

        // types whose handler dereferences the first child; a malformed stanza is logged and acked (redelivery would not fix
        // it), never silently dropped or thrown into the ack path
        const CHILD_REQUIRED = new Set(['privacy_token', 'w:gp2', 'newsletter', 'mex', 'mediaretry', 'encrypt', 'devices', 'account_sync'])
        if (!nodeType || (CHILD_REQUIRED.has(nodeType) && !child)) {
            logger.warn({ nodeType, from: node.attrs.from, id: node.attrs.id }, 'malformed notification, missing type or child')
            return undefined
        }

        switch (nodeType) {
            case 'privacy_token':
                const tokenList = WABinary_1.getBinaryNodeChildren(child, 'token')
                {
                    // patch auto-persist tcToken to keystore for 463 prevention
                    const tctokenSet = {}
                    for (const { attrs, content } of tokenList) {
                        const jid = attrs.jid
                        if (!jid || typeof jid !== 'string') {
                            logger.warn({ attrs }, 'privacy token without jid, skipping')
                            continue
                        }
                        const jidPair = await getJidPair(jid)
                        ev.emit('chats.update', [
                            {
                                id: jidPair.jid,
                                ...(jidPair.lid ? { lid: jidPair.lid } : {}),
                                tcToken: content
                            }
                        ])
                        const token = Buffer.isBuffer(content)
                            ? content
                            : content instanceof Uint8Array
                                ? Buffer.from(content)
                                : undefined
                        if (token?.length) {
                            // senders look the token up by bare PN and bare LID; storing the raw device-suffixed jid made it unfindable (463 on the
                            // next new chat)
                            const ts = Number(attrs.t)
                            const entry = { token, timestamp: Number.isFinite(ts) && ts > 0 ? String(Math.floor(ts)) : String(Math.floor(Date.now() / 1000)) }
                            for (const key of [WABinary_1.jidNormalizedUser(jid), jidPair.jid, jidPair.lid]) {
                                if (key) tctokenSet[WABinary_1.jidNormalizedUser(key)] = entry
                            }
                        }
                        logger.debug({ jid }, 'got privacy token update')
                    }
                    if (Object.keys(tctokenSet).length) {
                        try {
                            await authState.keys.set({ 'tctoken': tctokenSet })
                        } catch (err) {
                            logger.warn({ err: err?.message }, '[wsapme] failed to persist tctoken from privacy_token notification')
                        }
                    }
                }
                break
            case 'w:gp2':
                await handleGroupNotification(node, child, result)
                break
            case 'newsletter':
                handleNewsletterNotification(node.attrs.from, child)
                break
            case 'mex':
                await handleMexNotification(node.attrs.from, child, node)
                break
            case 'mediaretry':
                const event = Utils_1.decodeMediaRetryNode(node)
                ev.emit('messages.media-update', [event])
                break
            case 'encrypt':
                await handleEncryptNotification(node)
                break
            case 'devices': {
                const devices = WABinary_1.getBinaryNodeChildren(child, 'device')
                if (areJidsSameUser(child.attrs?.jid, authState.creds.me?.id) ||
                    areJidsSameUser(child.attrs?.lid, authState.creds.me?.lid)) {
                    const deviceData = devices.map(d => ({ id: d.attrs.jid, lid: d.attrs.lid }))
                    logger.info({ deviceData }, 'my own devices changed')
                }
                // The fork keeps no roster of its own: drop the cached devices of whoever changed, so the next message looks them up
                // again.
                const changed = new Set()
                for (const candidate of [node.attrs.from, node.attrs.lid, child.attrs?.jid, child.attrs?.lid]) {
                    if (typeof candidate === 'string' && candidate.includes('@')) {
                        changed.add(WABinary_1.jidNormalizedUser(candidate))
                    }
                }
                for (const jid of [...changed]) {
                    const decoded = WABinary_1.jidDecode(jid)
                    if (decoded?.user) changed.add(deviceCacheKey(decoded))
                    try {
                        const alt = WABinary_1.isLidUser(jid)
                            ? await signalRepository.lidMapping.getPNForLID(jid)
                            : WABinary_1.isPnUser(jid)
                                ? await signalRepository.lidMapping.getLIDForPN(jid, { useUSync: false })
                                : null
                        if (alt) changed.add(WABinary_1.jidNormalizedUser(alt))
                    } catch { }
                }
                const dropDevices = async (keys) => {
                    deviceLookups?.markChanged(keys)
                    for (const key of keys) {
                        try { await userDevicesCache.del(key) } catch { }
                    }
                }
                await dropDevices(changed)
                const { hash } = child.attrs || {}
                if (child.tag === 'update' && !devices.length && hash &&
                    userDevicesCache && typeof userDevicesCache.keys === 'function') {
                    try {
                        // a cache of the app can answer with a promise, like in its other methods
                        const keys = await userDevicesCache.keys()
                        const contactHash = (user) => crypto_1.createHash('md5')
                            .update(`${user}WA_ADD_NOTIF`).digest().subarray(0, 3).toString('base64')
                        await dropDevices([...keys].filter(key => contactHash(WABinary_1.jidDecode(key)?.user ?? '') === hash))
                    } catch (err) {
                        logger.warn({ err }, 'could not search the cached devices for the hash in a notification')
                    }
                }
                logger.debug({ from }, 'device list changed, dropped the cached devices')
                break
            }
            case 'server_sync':
                // WA Web (WAWebHandleServerSyncNotification) marks every listed collection for sync and acks right away; the sync runs
                // on its own. Awaiting it here held the ack, and the notification queue, for as long as a slow or stuck download lasted.
                const collections = WABinary_1.getBinaryNodeChildren(node, 'collection')
                    .map(({ attrs }) => attrs.name)
                    .filter(Boolean)
                for (const collection of new Set(collections)) {
                    Utils_1.runDetached(() => resyncAppState([collection], false), logger, {
                        op: 'server_sync.resyncAppState',
                        collection
                    })
                }
                break
            case 'picture':
                const setPicture = WABinary_1.getBinaryNodeChild(node, 'set')
                const delPicture = WABinary_1.getBinaryNodeChild(node, 'delete')
                const pictureChange = setPicture || delPicture
                // a <request> or <set_avatar> notification is not a picture change: no
                // contacts.update, and (for groups) no GROUP_CHANGE_ICON stub either
                if (!pictureChange) {
                    break
                }
                const pictureChildJid = pictureChange.attrs?.jid
                // #3535: hash without jid names a side contact, not the sender
                const hashOnly = !pictureChildJid && !!pictureChange.attrs?.hash
                const picturePair = pictureChildJid ? await getJidPair(pictureChildJid) : await getJidPair(node?.attrs?.from)
                const pictureTarget = picturePair.jid || ''
                if (!hashOnly && pictureTarget && !shouldIgnoreJid(pictureTarget)) {
                    ev.emit('contacts.update', [{
                        id: pictureTarget,
                        ...(picturePair.lid ? { lid: picturePair.lid } : {}),
                        imgUrl: setPicture ? 'changed' : 'removed'
                    }])
                }
                if (WABinary_1.isJidGroup(from)) {
                    const node = setPicture || delPicture
                    result.messageStubType = Types_1.WAMessageStubType.GROUP_CHANGE_ICON
                    if (setPicture) {
                        result.messageStubParameters = [setPicture.attrs.id]
                    }
                    result.participant = node?.attrs?.author
                    result.key = {
                        ...result.key || {},
                        participant: pictureChange.attrs?.author
                    }
                }
                break
            case 'account_sync':
                if (child?.tag === 'disappearing_mode') {
                    const mode = Utils_1.parseDisappearingMode(child)
                    const accountSettings = mode && Utils_1.withDisappearingMode(authState.creds.accountSettings, mode)
                    if (accountSettings) {
                        logger.info({ newDuration: mode.duration }, 'updated account disappearing mode')
                        ev.emit('creds.update', { accountSettings })
                    }
                    // only this action asks to read the timer again; the
                    // ack must not wait for the answer (#3397)
                    if (child.attrs.action === 'modify' && fetchDefaultDisappearingMode) {
                        Utils_1.runDetached(() => fetchDefaultDisappearingMode(), logger, { op: 'account_sync.disappearing_mode' })
                    }
                }
                else if (child?.tag === 'blocklist') {
                    const blocklists = WABinary_1.getBinaryNodeChildren(child, 'item')
                    for (const { attrs } of blocklists) {
                        if (!attrs?.jid) continue
                        const jidPair = await getJidPair(attrs.jid)
                        const blocklist = [jidPair.jid]
                        const type = (attrs.action === 'block') ? 'add' : 'remove'
                        ev.emit('blocklist.update', {
                            blocklist,
                            ...(jidPair.lid ? { blocklistLids: [jidPair.lid] } : {}),
                            type
                        })
                    }
                }
                else if (child?.tag === 'privacy') {
                    // chats.js forgets the cached privacy settings on this
                    // notification; nothing else to report here
                }
                else {
                    logger.warn({ tag: child?.tag, from: node.attrs.from }, 'unknown account_sync notification')
                }
                break
            case 'contacts':
                await handleContactsNotification(node)
                break
            case 'link_code_companion_reg':
                const linkCodeCompanionReg = WABinary_1.getBinaryNodeChild(node, 'link_code_companion_reg')
                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello') {
                    break
                }
                if (!authState.creds.me?.id || !authState.creds.pairingEphemeralKeyPair?.private ||
                    !authState.creds.signedIdentityKey?.private || !authState.creds.signedIdentityKey?.public) {
                    throw new boom_1.Boom('link code companion registration before pairing credentials exist', { statusCode: 401 })
                }
                const ref = toRequiredBuffer(WABinary_1.getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'))
                const primaryIdentityPublicKey = toRequiredBuffer(WABinary_1.getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub'))
                const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(WABinary_1.getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub'))
                const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped)
                const companionSharedKey = Utils_1.Curve.sharedKey(authState.creds.pairingEphemeralKeyPair.private, codePairingPublicKey)
                const random = crypto_1.randomBytes(32)
                const linkCodeSalt = crypto_1.randomBytes(32)

                const linkCodePairingExpanded = await Utils_1.hkdf(companionSharedKey, 32, {
                    salt: linkCodeSalt,
                    info: 'link_code_pairing_key_bundle_encryption_key'
                })

                const encryptPayload = Buffer.concat([Buffer.from(authState.creds.signedIdentityKey.public), primaryIdentityPublicKey, random])
                const encryptIv = crypto_1.randomBytes(12)
                const encrypted = Utils_1.aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0))
                const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted])
                const identitySharedKey = Utils_1.Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey)
                const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random])

                // only commit the new advSecretKey once the server accepts
                // companion_finish; a failed query must not rotate it
                const newAdvSecretKey = (await Utils_1.hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64')

                await query({
                    tag: 'iq',
                    attrs: {
                        to: WABinary_1.S_WHATSAPP_NET,
                        type: 'set',
                        id: sock.generateMessageTag(),
                        xmlns: 'md'
                    },
                    content: [
                        {
                            tag: 'link_code_companion_reg',
                            attrs: {
                                jid: authState.creds.me?.id,
                                stage: 'companion_finish',
                            },
                            content: [
                                {
                                    tag: 'link_code_pairing_wrapped_key_bundle',
                                    attrs: {},
                                    content: encryptedPayload
                                },
                                {
                                    tag: 'companion_identity_public',
                                    attrs: {},
                                    content: authState.creds.signedIdentityKey.public
                                },
                                {
                                    tag: 'link_code_pairing_ref',
                                    attrs: {},
                                    content: ref
                                }
                            ]
                        }
                    ]
                })

                authState.creds.advSecretKey = newAdvSecretKey
                authState.creds.registered = true
                // partial update only: the full creds object carries private keys
                ev.emit('creds.update', { advSecretKey: newAdvSecretKey, registered: true })
                break
            default:
                // acked so the server does not redeliver it forever, but never silently
                logger.warn({ nodeType, from: node.attrs.from, id: node.attrs.id, childTag: child?.tag }, 'unknown notification type')
                break
        }

        if (Object.keys(result).length) {
            return result
        }
    }

    async function decipherLinkPublicKey(data) {
        const buffer = toRequiredBuffer(data)
        const salt = buffer.slice(0, 32)
        const secretKey = await Utils_1.derivePairingCodeKey(authState.creds.pairingCode, salt)
        const iv = buffer.slice(32, 48)
        const payload = buffer.slice(48, 80)
        return Utils_1.aesDecryptCTR(payload, secretKey, iv)
    }

    function toRequiredBuffer(data) {
        if (data === undefined) {
            throw new boom_1.Boom('Invalid buffer', { statusCode: 400 })
        }
        return data instanceof Buffer ? data : Buffer.from(data)
    }

    const willSendMessageAgain = async (id, participant, remoteJid) => {
        const key = retryCounterKey('out', remoteJid, participant, id, true)
        const retryCount = (await msgRetryCache.get(key)) ?? 0
        return retryCount < maxMsgRetryCount
    }

    const updateSendMessageAgainCount = async (id, participant, remoteJid) => {
        const key = retryCounterKey('out', remoteJid, participant, id, true)
        const newValue = ((await msgRetryCache.get(key)) || 0) + 1
        // #3664: strict save -- if the count cannot be saved, nothing is resent, so the limit always holds
        await msgRetryCache.set(key, newValue)
    }

    // F6: acceptRetryIds reserves quota up front (so concurrent receipts cannot overrun it), but a reservation for an id
    // that is then refused (audience/existence) or whose relay fails is refunded -- a rejected request must not eat a legitimate…
    const refundRetryIds = async (ids, participant, remoteJid) => {
        for (const id of ids) {
            try {
                const key = retryCounterKey('out', remoteJid, participant, id, true)
                const current = (await msgRetryCache.get(key)) || 0
                if (current > 0) await setBoundedCache(msgRetryCache, key, current - 1, 100000)
            } catch (error) {
                logger.warn({ error, id }, 'failed to refund the resend count')
            }
        }
    }

    // charge each retry id once, up front: an exhausted first id must not block its batched siblings, and no id is counted
    // twice.
    const acceptRetryIds = async (ids, participant, remoteJid, retryNode) => {
        const isExhausted = Number(retryNode?.attrs?.count) > Math.max(maxMsgRetryCount, MAX_WIRE_RETRY_COUNT)
        // the count is about this id only
        const retryId = retryNode?.attrs?.id
        const accepted = []
        for (const id of ids) {
            if (!id || (isExhausted && (ids.length === 1 || !retryId || id === retryId))) {
                continue
            }
            let allowed
            try {
                allowed = await willSendMessageAgain(id, participant, remoteJid)
            } catch (error) {
                // A cache failure for one id must not stop its batched siblings.
                logger.warn({ error, id }, 'failed to read the resend count, not resending this one')
                continue
            }
            if (allowed) {
                try {
                    await updateSendMessageAgainCount(id, participant, remoteJid)
                    accepted.push(id)
                } catch (error) {
                    logger.warn({ error, id }, 'failed to save the resend count, not resending')
                }
            }
        }
        return accepted
    }

    // whether a retry requester may get a history bundle again: one of its receivers, or me
    const isAllowedGroupHistoryRetry = async (bundle, requester) => {
        const meId = authState.creds.me?.id
        const meLid = authState.creds.me?.lid
        if (WABinary_1.areJidsSameAccount(requester, meId) || (!!meLid && WABinary_1.areJidsSameAccount(requester, meLid))) {
            return true
        }
        const user = WABinary_1.jidNormalizedUser(requester)
        if (Utils_1.isGroupHistoryReceiver(bundle.messageHistoryMetadata, [user])) {
            return true
        }
        // receivers are named in the group's addressing, the retry may come in the other one
        try {
            const alternate = WABinary_1.isLidUser(user)
                ? await signalRepository.lidMapping.getPNForLID(user)
                : await signalRepository.lidMapping.getLIDForPN(user, { useUSync: false })
            return Utils_1.isGroupHistoryReceiver(bundle.messageHistoryMetadata, [alternate])
        }
        catch (err) {
            logger.warn({ err, requester }, 'failed to map history bundle retry requester')
            return false
        }
    }
    const sendMessagesAgain = async (key, ids, retryNode, receiptNode) => {
        const remoteJid = key.remoteJid
        const participant = key.participant || remoteJid
        const retryCount = +retryNode?.attrs?.count || 1

        // A retry receipt only proves the requester knows the message id, not that the message was ever addressed to them: an
        // SPR subset message or a Close Friends status must not be resent to a group member / contact outside its original audience.
        const meId = authState.creds.me?.id
        const meLid = authState.creds.me?.lid
        const requesterIsMe = WABinary_1.areJidsSameAccount(participant, meId) ||
            (!!meLid && WABinary_1.areJidsSameAccount(participant, meLid))
        let requesterAlternate
        const getRequesterAlternate = async () => {
            if (requesterAlternate !== undefined) return requesterAlternate
            const user = WABinary_1.jidNormalizedUser(participant)
            try {
                requesterAlternate = WABinary_1.isLidUser(user) || isHostedLidUser(user)
                    ? await signalRepository.lidMapping.getPNForLID(user)
                    : await signalRepository.lidMapping.getLIDForPN(user, { useUSync: false })
            }
            catch (err) {
                logger.warn({ err, participant }, 'failed to map retry requester')
                requesterAlternate = null
            }
            return requesterAlternate
        }
        const requesterMatches = async (jids) => {
            const list = (jids || []).filter(Boolean)
            if (list.some(jid => WABinary_1.areJidsSameAccount(jid, participant))) return true
            const alternate = await getRequesterAlternate()
            return !!alternate && list.some(jid => WABinary_1.areJidsSameAccount(jid, alternate))
        }
        let groupMembership
        const requesterIsGroupMember = async () => {
            if (groupMembership !== undefined) return groupMembership
            try {
                const metadata = (config.cachedGroupMetadata
                    ? await config.cachedGroupMetadata(remoteJid).catch(() => undefined)
                    : undefined) || await groupMetadata(remoteJid)
                const members = (metadata?.participants || [])
                    .flatMap(member => [member.id, member.lid, member.jid, member.phoneNumber])
                groupMembership = members.length > 0 && await requesterMatches(members)
            }
            catch (err) {
                logger.warn({ err, remoteJid, participant }, 'failed to verify retry requester group membership')
                groupMembership = false
            }
            return groupMembership
        }
        const isAllowedRetryRequest = async (id, msg) => {
            if (requesterIsMe) return true
            const restricted = messageRetryManager?.getRetryAudience(remoteJid, id)
            if (restricted !== undefined) {
                return !!restricted && requesterMatches(restricted)
            }
            // restrictions persisted at send time (SPR) survive restarts
            const persisted = (await authState.keys.get('retry-audience', [`${remoteJid}:${id}`])
                .catch(() => ({})))?.[`${remoteJid}:${id}`]
            if (persisted) {
                const fresh = typeof persisted.ts === 'number' &&
                    Date.now() - persisted.ts <= 30 * 24 * 60 * 60 * 1000
                if (!fresh) {
                    authState.keys.set({ 'retry-audience': { [`${remoteJid}:${id}`]: null } }).catch(() => {})
                }
                return fresh && Array.isArray(persisted.list) && requesterMatches(persisted.list)
            }
            if (WABinary_1.isJidStatusBroadcast(remoteJid)) {
                // a status reaction is addressed to the status author
                const content = Utils_1.normalizeMessageContent(msg)
                const reactionKey = content?.reactionMessage?.key || content?.encReactionMessage?.targetMessageKey
                // a reaction to my own status only ever goes to my devices
                if (reactionKey?.fromMe) return false
                if (reactionKey?.participant) return requesterMatches([reactionKey.participant])
                const entry = (await authState.keys.get('status-audience', [id]).catch(() => ({})))?.[id]
                const fresh = entry?.list?.length && typeof entry.ts === 'number' &&
                    Date.now() - entry.ts <= 24 * 60 * 60 * 1000
                if (!fresh) return false
                return requesterMatches(entry.list)
            }
            if (WABinary_1.isJidGroup(remoteJid)) {
                return requesterIsGroupMember()
            }
            if (WABinary_1.isPnUser(remoteJid) || WABinary_1.isLidUser(remoteJid) ||
                isHostedLidUser(remoteJid) || isHostedPnUser(remoteJid)) {
                return requesterMatches([remoteJid, key.remoteJidAlt])
            }
            // newsletters, broadcast lists, bots: no established audience
            return false
        }

        // Try to get messages from cache first, then fallback to getMessage
        const msgs = []
        const groupStatusIds = new Set()

        for (const id of ids) {
            let msg

            // Try to get from retry cache first if enabled
            if (messageRetryManager) {
                const cachedMsg = messageRetryManager.getRecentMessage(remoteJid, id)
                if (cachedMsg) {
                    // it stays cached for the other devices, so a patch hook must not change that copy (#3651)
                    msg = config.patchMessageBeforeSending &&
                        config.patchMessageBeforeSending !== Defaults_1.DEFAULT_CONNECTION_CONFIG.patchMessageBeforeSending
                        ? WAProto_1.proto.Message.fromObject(structuredClone(cachedMsg.message))
                        : cachedMsg.message
                    if (cachedMsg.groupStatus) {
                        groupStatusIds.add(id)
                    }
                    logger.debug({ jid: remoteJid, id }, 'found message in retry cache')
                }
            }

            // Fallback to getMessage if not found in cache
            if (!msg) {
                msg = await getMessage({ ...key, id })
                if (msg) {
                    logger.debug({ jid: remoteJid, id }, 'found message via getMessage')
                }
            }
            if (msg && messageRetryManager?.isGroupStatusMessage(remoteJid, id)) {
                groupStatusIds.add(id)
            }
            // a bundle only ever goes pairwise to its receivers and my devices; refuse others before any session work
            const historyBundle = msg ? Utils_1.normalizeMessageContent(msg)?.messageHistoryBundle : undefined
            if (historyBundle && !(await isAllowedGroupHistoryRetry(historyBundle, participant))) {
                logger.warn({ jid: remoteJid, id, participant }, 'ignoring history bundle retry from a non-receiver')
                msg = undefined
            }
            else if (msg && !historyBundle && !(await isAllowedRetryRequest(id, msg))) {
                logger.warn({ jid: remoteJid, id, participant }, 'ignoring retry request from outside the original audience')
                msg = undefined
            }
            msgs.push(msg)
        }
        // Nothing to relay (message unavailable, or a denied bundle): a retry receipt alone must not reset the requester's
        // session or force a group sender-key redistribution.
        if (!msgs.some((msg, i) => msg && ids[i])) {
            return []
        }

        // #3305 broken-session replacement, strictly AFTER the audience gate above: an out-of-audience retry never touches the
        // requester's session.
        const allowedIds = ids.filter((id, i) => id && msgs[i])
        const isLidForm = (jid) => WABinary_1.isLidUser(jid) || isHostedLidUser(jid)
        const isPnForm = (jid) => WABinary_1.isPnUser(jid) || isHostedPnUser(jid)
        // the other addressing form of the requester, device included,
        // from the local mapping only (never a USync for a retry)
        const alternateForm = async () => {
            try {
                const alternate = isPnForm(participant)
                    ? await signalRepository.lidMapping.getLIDForPN(participant, { useUSync: false })
                    : isLidForm(participant)
                        ? await signalRepository.lidMapping.getPNForLID(participant)
                        : null
                return alternate ? WABinary_1.transferDevice(participant, alternate) : null
            } catch {
                return null
            }
        }
        // canonical session form: the LID one when known, so PN and LID
        // retries of the same device share one session row/base-key key
        const canonicalForm = async () => {
            if (isLidForm(participant)) return participant
            const alternate = await alternateForm()
            return alternate && isLidForm(alternate) ? alternate : participant
        }
        // fork trap: deleting only the form the retry arrived in leaves the session alive under the other form (loadSession
        // redirects PN to the LID row), so always delete both forms
        const deleteSessionForms = async () => {
            const forms = [...new Set([participant, await alternateForm()].filter(Boolean))]
            if (typeof signalRepository.deleteSession === 'function') {
                await signalRepository.deleteSession(forms)
            } else {
                const session = {}
                for (const form of forms) {
                    session[signalRepository.jidToSignalProtocolAddress(form)] = null
                }
                await authState.keys.set({ session })
            }
        }
        const getSessionInfo = async (jid) => {
            if (typeof signalRepository.getSessionInfo !== 'function') return null
            return signalRepository.getSessionInfo(jid).catch(() => null)
        }

        let injectedFromBundle = false
        const bundle = receiptNode ? Utils_1.extractE2ESessionFromRetryReceipt(receiptNode) : null
        if (receiptNode && !bundle &&
            (WABinary_1.getBinaryNodeChild(receiptNode, 'keys') ||
                WABinary_1.getBinaryNodeChild(receiptNode, 'registration'))) {
            // malformed bundle: rejected whole, session left untouched
            logger.warn({ participant, retryCount }, 'ignoring malformed retry receipt key bundle')
        }
        if (bundle && typeof signalRepository.injectE2ESession === 'function') {
            // session lookup first: it can learn the LID of a phone
            // number, and the canonical form is resolved after it (#3305)
            const existingInfo = await getSessionInfo(participant)
            let allowInject = true
            if (receiptNode.attrs?.offline !== undefined) {
                // WAWebProcessRetryKeyBundle: an offline retry bundle may be stale after a reinstall; only inject it when we already
                // have a session with a matching registrationId
                if (!existingInfo) {
                    logger.debug({ participant, retryCount }, 'skipping offline retry key bundle without local session')
                    allowInject = false
                } else if (existingInfo.registrationId !== 0 &&
                    existingInfo.registrationId !== bundle.registrationId) {
                    logger.info(
                        { participant, stored: existingInfo.registrationId, received: bundle.registrationId },
                        'reg id mismatch on offline retry bundle, deleting stale session instead of injecting'
                    )
                    await deleteSessionForms()
                    allowInject = false
                }
            }
            if (allowInject) {
                try {
                    const canonical = await canonicalForm()
                    await signalRepository.injectE2ESession({ jid: canonical, session: bundle })
                    injectedFromBundle = true
                    // the replaced session may also sit under the other
                    // form; drop that row so it cannot shadow the new one
                    const alternate = await alternateForm()
                    const staleForms = [...new Set([participant, alternate].filter(Boolean))]
                        .filter((form) => form !== canonical)
                    if (staleForms.length) {
                        if (typeof signalRepository.deleteSession === 'function') {
                            await signalRepository.deleteSession(staleForms)
                        } else {
                            const session = {}
                            for (const form of staleForms) {
                                session[signalRepository.jidToSignalProtocolAddress(form)] = null
                            }
                            await authState.keys.set({ session })
                        }
                    }
                    logger.debug({ participant, retryCount }, 'injected session from retry receipt key bundle')
                } catch (error) {
                    logger.warn({ error, participant }, 'failed to inject session from retry receipt')
                }
            }
        }

        // Base-key check (#3305): save the open session's base key at retry 2; the same base key on a later retry means the
        // session never advanced, so delete it (both forms) and let assertSessions fetch fresh pre-keys.
        const BASE_KEY_CHECK_RETRY = 2
        if (allowedIds.length && retryCount >= BASE_KEY_CHECK_RETRY) {
            const sessionInfo = await getSessionInfo(participant)
            // after the session lookup, which can learn the LID (#3305)
            const canonical = await canonicalForm()
            const sessionId = signalRepository.jidToSignalProtocolAddress(canonical)
            if (sessionInfo?.baseKey) {
                if (retryCount === BASE_KEY_CHECK_RETRY) {
                    for (const id of allowedIds) {
                        saveRetryBaseKey(sessionId, id, sessionInfo.baseKey)
                    }
                } else if (allowedIds.some(id => hasSameRetryBaseKey(sessionId, id, sessionInfo.baseKey))) {
                    logger.warn({ participant, retryCount }, 'base key collision on retry, forcing fresh session')
                    await deleteSessionForms()
                    for (const id of allowedIds) {
                        deleteRetryBaseKey(sessionId, id)
                    }
                }
            }
        }

        // Only my own primary device gets a resend to everyone (it prevents the first message decryption failure).
        const sendToAll = requesterIsMe && !WABinary_1.jidDecode(participant)?.device

        // Check if we should recreate session for this retry; a session
        // just injected from the bundle is fresh, never recreated (#3305)
        let shouldRecreateSession = false
        let recreateReason = ''

        if (enableAutoSessionRecreation && messageRetryManager && !injectedFromBundle) {
            try {
                const canonical = await canonicalForm()
                const hasSession = await signalRepository.validateSession(participant)
                const result = messageRetryManager.shouldRecreateSession(canonical, retryCount, hasSession.exists)

                shouldRecreateSession = result.recreate
                recreateReason = result.reason

                if (shouldRecreateSession) {
                    logger.info({ participant, retryCount, reason: recreateReason }, 'recreating session for outgoing retry')
                    await deleteSessionForms()
                }
            }
            catch (error) {
                logger.warn({ error, participant }, 'failed to check session recreation for outgoing retry')
            }
        }


        if (WABinary_1.isJidGroup(remoteJid)) {
            // #3237: forget only the requesting device's sender-key entry (matched by device and addressing namespace, in either
            // addressing) so the next group send redistributes the key to it alone.
            await forgetGroupSenderKey?.(remoteJid, participant)
        }

        await assertSessions([participant], shouldRecreateSession)
        logger.debug({ participant, sendToAll, shouldRecreateSession, recreateReason }, 'forced new session for retry recp')

        const relayedIds = []
        for (const [i, msg] of msgs.entries()) {
            if (!ids[i])
                continue

            if (msg) {
              try {
                const msgRelayOpts = { messageId: ids[i] }

                if (groupStatusIds.has(ids[i])) {
                    msgRelayOpts.groupStatus = true
                }
                if (sendToAll) {
                    msgRelayOpts.useUserDevicesCache = false
                }
                else {
                    msgRelayOpts.participant = {
                        jid: participant,
                        count: retryCount
                    }
                }
                await relayMessage(key.remoteJid, msg, msgRelayOpts)
                relayedIds.push(ids[i])
                // Only a relayed message counts as a successful retry: marking it when merely found dropped the cached copy (non-group)
                // even when validation then denied it or the relay failed.
                if (!WABinary_1.isJidBroadcast(remoteJid)) {
                    messageRetryManager?.markRetrySuccess({ remoteJid, id: ids[i], fromMe: true }, remoteJid)
                }
              } catch (error) {
                // one failed relay must not strand its batched siblings
                logger.error({ error, jid: key.remoteJid, id: ids[i] }, 'failed to relay retry resend')
              }
            }
            else {
                logger.debug({ jid: key.remoteJid, id: ids[i] }, 'recv retry request, but message not available')
            }
        }
        return relayedIds
    }
    
    let passkeyRequiredNotified = false
    const handleNotification = async (node) => {
        const remoteJid = node.attrs.from
        if (!remoteJid || !node.attrs.id) {
            logger.warn({ attrs: node.attrs }, 'notification without from/id, cannot ack')
            return
        }

        if (shouldIgnoreJid(remoteJid) && remoteJid !== WABinary_1.S_WHATSAPP_NET) {
            logger.debug({ remoteJid, id: node.attrs.id }, 'ignored notification')
            await sendMessageAck(node)
            return
        }

        // not queued behind other notifications, so it can't be reported on a later connection
        if (node.attrs.type === 'passkey_prologue_request') {
            const validationError = validatePasskeyPrologueRequest(node)
            if (validationError) {
                logger.warn({ msgId: node.attrs.id, from: node.attrs.from, reason: validationError }, 'invalid passkey_prologue_request notification')
                await sendMessageAck(node, Utils_1.NACK_REASONS.ParsingError).catch(() => {})
                return
            }
            if (!isSessionPaired(authState.creds) && !passkeyRequiredNotified) {
                passkeyRequiredNotified = true
                logger.warn({ msgId: node.attrs.id }, 'WhatsApp requested passkey verification to finish linking this device; mbaileys cannot complete the passkey handshake yet')
                ev.emit('connection.update', { passkeyRequired: true })
            }
            await sendMessageAck(node).catch(() => {})
            return
        }

        try {
            await processingMutex.mutex(async () => {
                const msg = await processNotification(node)

                if (msg) {
                    const fromMe = areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me?.id) || areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me?.lid)
                    const { senderAlt: participantAlt, addressingMode } = Utils_1.extractAddressingContext(node)
                    msg.key = {
                        remoteJid,
                        fromMe,
                        participant: node.attrs.participant,
                        participantAlt,
                        addressingMode,
                        id: node.attrs.id,
                        ...(msg.key || {})
                    }
                    msg.participant ??= node.attrs.participant
                    msg.messageTimestamp = +node.attrs.t
                    const fullMsg = WAProto_1.proto.WebMessageInfo.fromObject(msg)
                    await upsertInboundMessage(fullMsg, 'append')
                }
            })
        }
        catch (error) {
            // nack, not ack: acking a failed notification lost it for good.
            // The error still propagates to onUnexpectedError via processNode.
            logger.error({ error, id: node.attrs.id, type: node.attrs.type }, 'error in handling notification')
            await sendMessageAck(node, Utils_1.NACK_REASONS.UnhandledError)
                .catch(ackError => logger.error({ error: ackError, id: node.attrs.id }, 'failed to nack notification'))
            throw error
        }
        await sendMessageAck(node)
            .catch(error => logger.error({ error, id: node.attrs.id }, 'failed to ack notification'))
    }

    const handleReceipt = async (node) => {
        const { attrs } = node
        // shouldIgnoreJid is evaluated against the chat peer (#3145): for a
        // receipt from our own other device that is the recipient, not us
        const senderJid = attrs.participant || attrs.from
        const isLid = WABinary_1.isLidUser(senderJid) || isHostedLidUser(senderJid)
        // areJidsSameUser is namespace-aware: a LID never matches our PN and vice versa
        const isOwnUserJid = (jid) => areJidsSameUser(jid, authState.creds.me?.id) || areJidsSameUser(jid, authState.creds.me?.lid)
        const isNodeFromMe = isOwnUserJid(senderJid)
        const remoteJid = WABinary_1.jidNormalizedUser(attrs.from)
        // broadcast (status@broadcast) receipts from our own devices are
        // evaluated against the broadcast jid, not attrs.recipient (#3304)
        const ignoreJid = !isNodeFromMe || WABinary_1.isJidGroup(attrs.from) || WABinary_1.isJidBroadcast(attrs.from) ? remoteJid : attrs.recipient
        const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe);
        if (!attrs.from || !attrs.id) {
            logger.warn({ attrs }, 'receipt without from/id, cannot ack')
            return
        }
        // dedupe: a repeated id emitted duplicate updates and charged the
        // retry quota twice
        const ids = [...new Set(
            [attrs.id, ...(WABinary_1.getBinaryNodeChild(node, 'list')?.content || []).map(i => i.attrs?.id)]
                .filter(id => typeof id === 'string' && !!id)
        )].slice(0, 10000)

        if (ignoreJid && ignoreJid !== WABinary_1.S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
            logger.debug({ remoteJid, ignoreJid, id: attrs.id }, 'ignored receipt')
            await sendMessageAck(node)
            return
        }

        try {
            const unknownReceiptIds = fromMe
                ? await Utils_1.findUnknownReceiptIds(ids, messageSecurityStore, remoteJid)
                : []
            if (unknownReceiptIds.length) {
                ev.emit('messages.unknown-receipt', {
                    ids: unknownReceiptIds,
                    remoteJid,
                    type: attrs.type
                })
            }

            await processingMutex.mutex(async () => {
                    // #3391 aggregate receipt: many members in one participants node
                    const participantsNode = WABinary_1.getBinaryNodeChild(node, 'participants')
                    if (participantsNode) {
                        if (WABinary_1.isJidGroup(remoteJid) || WABinary_1.isJidStatusBroadcast(remoteJid)) {
                            const { updates, usernames } = receipt_1.aggregateReceipts(remoteJid, participantsNode, attrs.type)
                            if (usernames.length && typeof learnUsernames === 'function') learnUsernames(usernames)
                            if (updates.length) ev.emit('message-receipt.update', updates)
                        }
                        return
                    }
                    const status = Utils_1.getStatusFromReceiptType(attrs.type)
                    const remoteJidPair = await getJidPair(remoteJid)
                    const participantPair = attrs.participant
                        ? await getJidPair(attrs.participant)
                        : { jid: undefined, lid: undefined }
                    // LID->PN mapping drops the device suffix; a retry must go
                    // back to the requesting device only, not to all devices
                    const participantDeviceJid = attrs.participant && participantPair.jid
                        ? WABinary_1.transferDevice(attrs.participant, participantPair.jid)
                        : attrs.participant
                    // one userJid format everywhere: bare, PN-preferred
                    const receiptUserJid = WABinary_1.jidNormalizedUser(
                        participantPair.jid ||
                        (isNodeFromMe ? (isLid ? authState.creds.me?.lid : authState.creds.me?.id) : remoteJidPair.jid) ||
                        attrs.from
                    )
                    const key = {
                        remoteJid: remoteJidPair.jid,
                        ...(remoteJidPair.lid ? { remoteJidAlt: remoteJidPair.lid } : {}),
                        fromMe,
                        ...(participantPair.jid ? { participant: participantPair.jid } : {}),
                        ...(participantPair.lid ? { participantAlt: participantPair.lid } : {}),
                        id: attrs.id
                    }

                    if (typeof status !== 'undefined' && (
                        // basically, we only want to know when a message from us has been delivered to/read by the other person
                        // or another device of ours has read some messages
                        status >= WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK ||
                        !isNodeFromMe)) {
                        if (WABinary_1.isJidGroup(remoteJid) || WABinary_1.isJidStatusBroadcast(remoteJid)) {
                            if (attrs.participant) {
                                const updateKey = receipt_1.receiptTimestampField(status) || 'readTimestamp'
                                const receiptTimestamp = Number(attrs.t)
                                ev.emit('message-receipt.update', ids.map(id => ({
                                    key: { ...key, id },
                                    receipt: {
                                        userJid: receiptUserJid,
                                        [updateKey]: Number.isSafeInteger(receiptTimestamp) && receiptTimestamp > 0
                                            ? receiptTimestamp
                                            : Utils_1.unixTimestampSeconds()
                                    }
                                })))
                            }
                        }

                        else {
                            // the receipt time is not the message's send time, so it goes in a receipt
                            // update rather than over messageTimestamp
                            ev.emit('messages.update', ids.map(id => ({
                                key: { ...key, id },
                                update: { status }
                            })))
                            const receiptTimestamp = Number(attrs.t)
                            const updateKey = status === WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK
                                ? 'receiptTimestamp'
                                : status === WAProto_1.proto.WebMessageInfo.Status.READ
                                    ? 'readTimestamp'
                                    : status === WAProto_1.proto.WebMessageInfo.Status.PLAYED
                                        ? 'playedTimestamp'
                                        : undefined
                            if (updateKey && Number.isSafeInteger(receiptTimestamp) && receiptTimestamp > 0) {
                                ev.emit('message-receipt.update', ids.map(id => ({
                                    key: { ...key, id },
                                    receipt: { userJid: receiptUserJid, [updateKey]: receiptTimestamp }
                                })))
                            }
                        }
                    }

                    // #3537: another device read the chat, clear its unread count
                    if (status === WAProto_1.proto.WebMessageInfo.Status.READ) {
                        const selfReadDirect = !!attrs.recipient && isOwnUserJid(attrs.from)
                        const selfReadGroup = WABinary_1.isJidGroup(remoteJid) && isOwnUserJid(attrs.participant)
                        if (selfReadDirect || selfReadGroup) {
                            const chatJid = WABinary_1.jidNormalizedUser(selfReadGroup ? remoteJid : attrs.recipient)
                            if (WABinary_1.isJidGroup(chatJid) || WABinary_1.isPnUser(chatJid) || WABinary_1.isLidUser(chatJid) || isHostedPnUser(chatJid) || isHostedLidUser(chatJid)) {
                                ev.emit('chats.update', [{ id: chatJid, unreadCount: 0 }])
                            }
                        }
                    }

                    if (attrs.type === 'retry') {
                        // correctly set who is asking for the retry, device included
                        key.participant = participantDeviceJid || key.participant || attrs.from
                        if (key.remoteJid) key.remoteJid = normalizeRetryChatJid(key.remoteJid)
                        const retryNode = WABinary_1.getBinaryNodeChild(node, 'retry')

                        if (!retryNode) {
                            // #3301: ignored, and no resend budget is charged
                            logger.warn({ attrs, key }, 'recv retry receipt missing <retry> node')
                        }
                        else if (!key.fromMe) {
                            logger.info({ attrs, key }, 'recv retry for not fromMe message')
                        }
                        else {
                            const acceptedIds = key.participant ? await acceptRetryIds(ids, key.participant, key.remoteJid, retryNode) : []
                            if (acceptedIds.length) {
                                let relayedIds = []
                                try {
                                    logger.debug({ attrs, key }, 'recv retry request')
                                    relayedIds = await sendMessagesAgain(key, acceptedIds, retryNode, node) || []
                                }

                                catch (error) {
                                    logger.error({ key, ids, trace: error instanceof Error ? error.stack : 'Unknown error' }, 'error in sending message again')
                                }
                                finally {
                                    const unrelayed = acceptedIds.filter(id => !relayedIds.includes(id))
                                    if (unrelayed.length) {
                                        await refundRetryIds(unrelayed, key.participant, key.remoteJid)
                                            .catch(error => logger.warn({ error, ids: unrelayed }, 'failed to refund retry quota'))
                                    }
                                }
                            }

                            else {
                                logger.info({ attrs, key }, 'will not send message again, as sent too many times')
                            }
                        }
                    }
            })
        }
        catch (error) {
            logger.error({ error, id: attrs.id, type: attrs.type }, 'error in handling receipt')
            await sendMessageAck(node, Utils_1.NACK_REASONS.UnhandledError)
                .catch(ackError => logger.error({ error: ackError, id: attrs.id }, 'failed to nack receipt'))
            throw error
        }
        await sendMessageAck(node)
            .catch(error => logger.error({ error, id: attrs.id }, 'failed to ack receipt'))
    }

    // #3334: learn the usernames an incoming message carries, or that its
    // sender has none any more (WAWebLearnUsernamesFromIncomingMsg)
    const learnMessageUsernames = (node, key, author) => {
        if (typeof learnUsernames !== 'function') return
        learnUsernames(Utils_1.getMessageKeyUsernames(key))
        const from = node.attrs.from
        const isStatus = WABinary_1.isJidStatusBroadcast(from)
        if (key.fromMe) {
            // our own broadcasts name each recipient
            if (WABinary_1.isJidBroadcast(from) && !isStatus) {
                learnUsernames(
                    WABinary_1.getBinaryNodeChildren(WABinary_1.getBinaryNodeChild(node, 'participants'), 'to')
                        .map(({ attrs }) => ({
                            id: attrs.peer_recipient_lid || attrs.jid,
                            username: attrs.peer_recipient_username
                        }))
                )
            }
            return
        }
        // Only 1:1 and status messages say so, by giving the phone number of a LID sender without a username. Emitted only when
        // a username was known: most people never had one.
        const isDirect = !WABinary_1.isJidGroup(from) && !WABinary_1.isJidBroadcast(from)
        if (
            (isDirect || isStatus) &&
            !node.attrs.offline &&
            (WABinary_1.isLidUser(author) || isHostedLidUser(author)) &&
            node.attrs.sender_pn &&
            !key.remoteJidUsername &&
            !key.participantUsername &&
            getKnownUsername?.(author)
        ) {
            learnUsernames([{ id: author, username: null }])
        }
    }

    // #3373/#3378: goes up when a connection ends, so work that waited can tell it belongs to an earlier one (frames can
    // still arrive after the end, when they took long to unpack).
    let connectionEpoch = 0
    ev.on('connection.update', ({ connection }) => {
        if (connection === 'close') {
            // #3414: a message still waiting for its turn is left alone.
            connectionEpoch += 1
        }
    })
    // Call when work starts. The result tells whether the connection it started on has ended or is closing, so nothing can
    // be answered on it any more: an unacknowledged message is redelivered by the server, but its Signal key cannot be used…
    const trackConnection = () => {
        const epoch = connectionEpoch
        const wasConnected = epoch > 0 || ws.socket != null || ws.isOpen
        return () => epoch !== connectionEpoch || (wasConnected && ws.isClosing) || ws.hasFailed
    }

    const handleMessage = async (node, type) => {
        const isConnectionOver = trackConnection()
        // #3564: left to the next socket only once this socket is destroyed
        // and no logout ended its connection
        const inbound = {
            isLeftToNextSocket: () => destroyedEmitters.has(ev) && !inbound.loggedOut,
            loggedOut: isLoggedOut,
            // #3693: sent while we were offline, so its session can be
            // older than keys we ask for now
            isOffline: !!node.attrs.offline
        }
        activeInbounds.add(inbound)
        handledMessages.open++
        // One ack per stanza, tracked from the top: errors before the inner try (ignore check, unavailable handling, decrypt
        // setup, LID mapping) used to escape with no ack at all, so the server kept redelivering the stanza and the offline backlog…
        let didSendMessageAck = false
        const sendMessageAckOnce = async (reason) => {
            // F5: only a sent ack counts; marking it first suppressed the
            // nack when the ack itself failed.
            await sendMessageAck(node, reason)
            didSendMessageAck = true
        }
        try {
        if (!node.attrs?.from || !node.attrs?.id) {
            logger.warn({ attrs: node.attrs }, 'message without from/id, cannot ack')
            return
        }
        if (!authState.creds.me?.id && !authState.creds.me?.lid) {
            logger.warn({ id: node.attrs.id }, 'message received before authentication, nacking')
            await sendMessageAckOnce(Utils_1.NACK_REASONS.UnhandledError)
            return
        }
        // shouldIgnoreJid is evaluated against the chat peer (#3145): for a message from our own other device that is the
        // recipient, not us.
        let ignoreJid = node.attrs.from
        const senderIsLid = WABinary_1.isLidUser(node.attrs.from) || isHostedLidUser(node.attrs.from)
        const isNodeFromMe = areJidsSameUser(node.attrs.from, senderIsLid ? authState.creds.me?.lid : authState.creds.me?.id)
        if (isNodeFromMe) {
            if (node.attrs.category === 'peer') {
                ignoreJid = undefined
            }
            else if (node.attrs.recipient && !WABinary_1.isJidMetaAI(node.attrs.recipient)) {
                ignoreJid = node.attrs.recipient
            }
        }
        if (ignoreJid && ignoreJid !== WABinary_1.S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
            logger.debug({ ignoreJid, id: node.attrs.id }, 'ignored message')
            // #3237: a plain ack -- ignoring a chat is the user's choice,
            // not a failure to report to the server
            await sendMessageAckOnce()
            return
        }

        const encNode = WABinary_1.getBinaryNodeChild(node, 'enc')
        const isViewOnce = WABinary_1.getBinaryNodeChild(node, 'unavailable')?.attrs?.type === 'view_once'

        if (encNode?.attrs.type === 'msmsg') {
            // Bot reply (Meta AI): AES-256-GCM keyed off our prompt's
            // messageSecret (whatsmeow decryptBotMessage).
            try {
                const botNode = WABinary_1.getBinaryNodeChild(node, 'bot')
                const metaNode = WABinary_1.getBinaryNodeChild(node, 'meta')
                const targetId = botNode?.attrs?.edit_target_id || metaNode?.attrs?.target_id || node.attrs.id
                const stored = await messageSecretStore.get({ remoteJid: node.attrs.from, fromMe: true, id: targetId })
                const secret = Utils_1.toMessageSecretBytes(stored?.messageSecret)
                if (!secret) throw new Error('missing bot message secret')
                const enc = WAProto_1.proto.Message.SecretEncryptedMessage.decode(encNode.content)
                const { hkdf, aesDecryptGCM } = require('../Utils/crypto')
                const k1 = await hkdf(secret, 32, { info: 'Bot Message' })
                const meLid = authState.creds.me?.lid ? WABinary_1.jidNormalizedUser(authState.creds.me.lid) : WABinary_1.jidNormalizedUser(authState.creds.me.id)
                const botJid = WABinary_1.jidNormalizedUser(node.attrs.from)
                let plaintext
                for (const sender of [meLid, WABinary_1.jidNormalizedUser(authState.creds.me.id)]) {
                    try {
                        const key = await hkdf(k1, 32, { info: Buffer.concat([Buffer.from(targetId), Buffer.from(sender), Buffer.from(botJid)]).toString('latin1') })
                        plaintext = aesDecryptGCM(Buffer.from(enc.encPayload), key, Buffer.from(enc.encIv), Buffer.concat([Buffer.from(targetId), Buffer.from([0]), Buffer.from(botJid)]))
                        break
                    } catch {}
                }
                if (!plaintext) throw new Error('msmsg decrypt failed')
                // #3373: unanswered bot replies are redelivered; answering first and holding events means the app gets it exactly once
                // even if the socket ends meanwhile (a second copy of a bot reply can be read again, unlike a Signal message).
                if (isConnectionOver()) {
                    return
                }
                const decoded = WAProto_1.proto.Message.decode(plaintext)
                const { fullMessage } = Utils_1.decodeMessageNode(node, authState.creds.me?.id, authState.creds.me?.lid || '')
                fullMessage.message = decoded.protocolMessage?.editedMessage || decoded
                const releaseEvents = ev.hold?.()
                try {
                    let answered = false
                    try {
                        await sendMessageAckOnce()
                        answered = true
                    } catch {}
                    if (!answered && isConnectionOver()) {
                        return
                    }
                    await upsertMessage(fullMessage, type)
                } finally {
                    releaseEvents?.()
                }
            } catch (err) {
                logger.warn({ err: err?.message }, 'msmsg decrypt failed')
                if (ws.isOpen) {
                    await sendMessageAckOnce(Utils_1.NACK_REASONS.MissingMessageSecret).catch(() => {})
                }
            }
            return
        }

        // Restricted-chat messages are kept off linked devices (#3127), and hosted accounts likewise (#3142): the phone never
        // answers a placeholder resend for them, so surface a stub placeholder instead of asking.
        const unavailableAttrs = WABinary_1.getBinaryNodeChild(node, 'unavailable')?.attrs
        const unavailableStubReason = unavailableAttrs?.hosted === 'true'
            ? 'hosted'
            : unavailableAttrs?.type === 'sender_drop'
                ? 'sender_drop'
                : undefined
        if (unavailableStubReason && !encNode) {
            const { fullMessage } = Utils_1.decodeMessageNode(node, authState.creds.me?.id, authState.creds.me?.lid || '')
            await upsertMessage({
                key: fullMessage.key,
                messageStubType: WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT,
                messageStubParameters: [Utils_1.NO_MESSAGE_FOUND_ERROR_TEXT, unavailableStubReason],
                messageTimestamp: +node.attrs.t,
                pushName: node.attrs.notify
            }, 'append')
            return await sendMessageAckOnce()
        }

        // Handle unavailable messages by requesting placeholder resend
        if (WABinary_1.getBinaryNodeChild(node, 'unavailable') && !encNode) {
            let key
            if (isViewOnce) {
                const isGroupMessage = WABinary_1.isJidGroup(node.attrs.from)
                const sender = isGroupMessage ? node.attrs.participant : node.attrs.from
                const fromMe = areJidsSameUser(sender, authState.creds.me?.id) ||
                    areJidsSameUser(sender, authState.creds.me?.lid || '')
                const { senderAlt } = Utils_1.extractAddressingContext(node)
                key = {
                    remoteJid: isGroupMessage
                        ? node.attrs.from
                        : fromMe && node.attrs.recipient
                            ? node.attrs.recipient
                            : node.attrs.from,
                    remoteJidAlt: isGroupMessage ? undefined : senderAlt,
                    fromMe,
                    id: node.attrs.id,
                    participant: isGroupMessage ? node.attrs.participant : undefined,
                    participantAlt: isGroupMessage ? senderAlt : undefined
                }

                const receivedMessage = {
                    key,
                    viewonce: true,
                    messageTimestamp: +node.attrs.t,
                    pushName: node.attrs.notify
                }
                await upsertMessage(receivedMessage, 'append')
            } else {
                key = Utils_1.decodeMessageNode(node, authState.creds.me?.id, authState.creds.me?.lid || '').fullMessage.key
            }

            if (isExcludedPlaceholderNode(node) || isPlaceholderTooOld(+node.attrs.t)) {
                logger.debug({ msgId: node.attrs.id, unavailableType: unavailableAttrs?.type }, 'skipping placeholder resend for excluded or old unavailable message')
                return await sendMessageAckOnce()
            }

            // Detached (the 5s delay must not block message handling), but F5: this stanza is acked below, so a failed request is
            // retried here -- nothing will redeliver it to ask again.
            void (async () => {
                for (let attempt = 1; ; attempt++) {
                    try {
                        const resendResponse = await requestPlaceholderResend(key, {
                            unavailableType: unavailableAttrs?.type,
                            hosted: unavailableAttrs?.hosted === 'true',
                            messageTimestamp: +node.attrs.t
                        })
                        logger.debug(resendResponse === 'RESOLVED'
                            ? 'unavailable message resolved via placeholder resend'
                            : 'received unavailable message, requested resend from phone')
                        return
                    } catch (error) {
                        if (attempt >= 3) {
                            logger.error({ error, key }, 'failed to request placeholder resend')
                            return
                        }
                        await Utils_1.delay(attempt * 5000)
                    }
                }
            })()

            // ACK immediately and return - don't proceed to decrypt path to avoid duplicate ACK
            return await sendMessageAckOnce()
        }
   
        const statusSessionMode = config.getStatusSessionMode?.() ?? 1
        const {
            fullMessage: msg,
            category,
            author,
            decrypt,
            getRetryReason
        } = Utils_1.decryptMessageNode(node, authState.creds.me?.id, authState.creds.me?.lid || '', signalRepository, logger, statusSessionMode, inbound)
        learnMessageUsernames(node, msg.key, author)
        const alt = msg.key.participantAlt || msg.key.remoteJidAlt
        // F2: learn a LID<->PN mapping from the alt addressing only after the message actually decrypted.
        const learnAltMapping = async () => {
            if (!alt || msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT) {
                return
            }
            const primaryJid = msg.key.participant || msg.key.remoteJid
            const isLidForm = (jid) => WABinary_1.isLidUser(jid) || isHostedLidUser(jid)
            const isPnForm = (jid) => WABinary_1.isPnUser(jid) || isHostedPnUser(jid)
            const lidJid = isLidForm(alt) ? alt : isLidForm(primaryJid) ? primaryJid : undefined
            const pnJid = isPnForm(alt) ? alt : isPnForm(primaryJid) ? primaryJid : undefined
            if (!lidJid || !pnJid) {
                logger.debug({ alt, primaryJid }, 'ignoring non LID/PN alt addressing')
                return
            }
            const lid = WABinary_1.jidNormalizedUser(lidJid)
            const pn = WABinary_1.jidNormalizedUser(pnJid)
            try {
                const [mappedPn, mappedLid] = await Promise.all([
                    signalRepository.lidMapping.getPNForLID(lid),
                    signalRepository.lidMapping.getLIDForPN(pn, { usync: false })
                ])
                const pnConflict = mappedPn && WABinary_1.jidNormalizedUser(mappedPn) !== pn
                const lidConflict = mappedLid && WABinary_1.jidNormalizedUser(mappedLid) !== lid
                if (pnConflict || lidConflict) {
                    logger.warn({ lid, pn, mappedPn, mappedLid }, 'conflicting LID/PN alt mapping, keeping existing mapping')
                }
                else if (!mappedPn || !mappedLid) {
                    // #3575: connection ended while mapping reads were pending — leave the
                    // session move to the next socket instead of writing stale state
                    if (isConnectionOver()) return
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }], { source: 'alt-decrypted' })
                    await signalRepository.migrateSession(pn, lid, isConnectionOver)
                }
            } catch (err) {
                // a mapping failure must not lose the message itself
                logger.warn({ err, lid, pn }, 'failed to store LID/PN alt mapping')
            }
        }

        // Received messages must not go into the retry cache. It answers retry receipts by re-sending the cached message from
        // this account, so caching a received message let its sender get it re-sent under our identity with a forged retry receipt.

        // a decrypt-failure retry (pre-key upload + delays + retry receipt) runs detached after the processing mutex is
        // released, so it cannot freeze every other message/receipt/notification behind it
        let pendingRetry
        let receiptPlan
        let isWantedHistory
        let releaseEvents
        try {
            await processingMutex.mutex(async () => {
                // #3373: leave it unacknowledged for redelivery instead of consuming its key on a dead connection. Channel posts are not
                // encrypted, so those can go on.
                if (isConnectionOver() && !WABinary_1.isJidNewsletter(msg.key?.remoteJid)) {
                    logger.debug({ msgId: node.attrs.id }, 'connection ended before the message was decrypted')
                    return
                }
                // from here its key is used up, so the app has to get it
                // even if the socket ends meanwhile
                releaseEvents = ev.hold?.()
                await decrypt()
                if (msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT &&
                    msg.messageStubParameters?.[0] === Utils_1.UNSUPPORTED_STATUS_SESSION_ERROR_TEXT) {
                    logger.warn({ msgId: msg.key.id }, 'status session unsupported by configured repository')
                    return sendMessageAckOnce(Utils_1.NACK_REASONS.UnrecognizedStanza)
                }
                // message failed to decrypt
                if (msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
                    if (msg?.messageStubParameters?.[0] === Utils_1.MISSING_KEYS_ERROR_TEXT) {
                        return sendMessageAckOnce(Utils_1.NACK_REASONS.ParsingError)
                    }

                    if (msg.messageStubParameters?.[0] === Utils_1.NO_MESSAGE_FOUND_ERROR_TEXT) {
                        return sendMessageAckOnce()
                    }

                    // Skip retry for expired status messages (>24h old), group status addons included
                    if (msg.statusKind === 'personal' || msg.statusKind === 'group' || msg.isGroupStatus) {
                        const messageAge = Utils_1.unixTimestampSeconds() - Utils_1.toNumber(msg.messageTimestamp)
                        if (messageAge > Defaults_1.STATUS_EXPIRY_SECONDS) {
                            logger.debug(
                                { msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid },
                                'skipping retry for expired status message'
                            )
                            return sendMessageAckOnce()
                        }
                    }

                    const errorMessage = msg?.messageStubParameters?.[0] || ''
                    pendingRetry = {
                        isPreKeyError: errorMessage.includes('PreKey'),
                        errorMessage,
                        statusKind: msg.statusKind,
                        retryReason: getRetryReason?.()
                    }
                } else {
                    // decrypt succeeded: now the alt pair may be learned
                    await learnAltMapping()
                    if (msg.key.id && category !== 'peer') {
                        // #3688: the readable copy may come from the sender's
                        // other address (LID vs PN), whose pending phone
                        // request sits under that address's counter key
                        const counterKeys = new Set()
                        for (const remoteJid of [msg.key.remoteJid, msg.key.remoteJidAlt]) {
                            for (const participant of [msg.key.participant, msg.key.participantAlt]) {
                                if (remoteJid) counterKeys.add(retryCounterKey('in', remoteJid, participant, msg.key.id, msg.key.fromMe))
                            }
                        }
                        for (const counterKey of counterKeys) {
                            messageRetryManager?.cancelPendingPhoneRequest(counterKey)
                        }
                        // the message arrived, so a pending placeholder resend
                        // for it must not ask the phone (#3142), under either address
                        const cacheKey = placeholderCacheKey(msg.key)
                        if (placeholderResendCache.get(cacheKey)) {
                            deletePlaceholderClaim(msg.key, cacheKey)
                        }
                        for (let altClaim = findPlaceholderClaim(msg.key); altClaim; altClaim = findPlaceholderClaim(msg.key)) {
                            deletePlaceholderClaim(altClaim.value.key, altClaim.cacheKey)
                        }
                    }

                    // #3259: acked and dropped, never emitted (official app does not show it either)
                    if (await isBlockedNonAdminMessage(msg)) {
                        logger.debug({ key: msg.key }, 'dropped non-admin message in admin-only group')
                        return sendMessageAckOnce()
                    }

                    // #3604: keep the history notification before any receipt,
                    // after which the server doesn't send it again
                    isWantedHistory = pendingHistory.receive(msg)
                    if (msg.isGroupStatus && msg.key.remoteJid && msg.key.id && WABinary_1.isJidGroup(msg.key.remoteJid) && !Utils_1.normalizeMessageContent(msg.message)?.protocolMessage) {
                        messageRetryManager?.rememberGroupStatusMessage?.(msg.key.remoteJid, msg.key.id)
                    }
                    const isNewsletter = WABinary_1.isJidNewsletter(msg.key.remoteJid)
                    if (!isNewsletter) {
                        // no type in the receipt => message delivered
                        let receiptType = undefined
                        let participant = msg.key.participant
                        if (category === 'peer') {
                            receiptType = 'peer_msg'
                        } else if (msg.key.fromMe) {
                            receiptType = 'sender'
                            // WA Web (WAWebSendDeliveryReceiptJob): 1:1 sender receipts go to the sending device (author), with the chat peer as
                            // `recipient` (#3140)
                            if (WABinary_1.isPnUser(msg.key.remoteJid) || WABinary_1.isLidUser(msg.key.remoteJid) || isHostedPnUser(msg.key.remoteJid) || isHostedLidUser(msg.key.remoteJid)) {
                                participant = author
                            }
                        } else if (!sendActiveReceipts) {
                            receiptType = 'inactive'
                        }
                        // sent after the upsert below: a receipt/ack sent first told the server we had a message that a failed upsert then lost
                        // for good
                        receiptPlan = {
                            remoteJid: msg.key.remoteJid,
                            participant,
                            id: msg.key.id,
                            receiptType,
                            receiptClass: msg.statusKind === 'personal' || msg.statusKind === 'channel' || Utils_1.isGroupStatusStanza(node)
                                ? 'status'
                                : undefined,
                            // #3604: a wanted chunk gets this receipt when it is finished
                            isHistory: !!Utils_1.getHistoryMsg(msg.message) && !isWantedHistory
                        }
                    } else {
                        logger.debug({ key: msg.key }, 'processed newsletter message without receipts')
                    }
                }

                if (Utils_1.normalizeMessageContent(msg.message)?.conditionalRevealMessage) {
                    await preProcessScheduledMessage(node, msg)
                } else if (Utils_1.normalizeMessageContent(msg.message)?.protocolMessage?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE) {
                    // the message will not be revealed; processMessage removes it like a revoke
                    const revealKeyId = Utils_1.parseScheduledMessageMeta(node)?.revealKeyId
                    if (revealKeyId) {
                        await scheduledMessageCache.del(Utils_1.pendingScheduledMessageCacheKey(revealKeyId))
                    }
                }

                if ((msg.messageStubType === WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer')
                    || Utils_1.getHistoryMsg(msg.message)) {
                    // #3414: nothing was read (undecryptable), or its history download can take long, so the end of the connection does not
                    // wait for this message
                    releaseEvents?.()
                    releaseEvents = undefined
                }
                Utils_1.cleanMessage(msg, authState.creds.me?.id, authState.creds.me?.lid)
                msg.viewonce = isViewOnceContent(msg.message) || isViewOnce
                // only status@broadcast is a broadcast; group/channel statuses
                // arriving as <status> stanzas are not
                msg.broadcast = WABinary_1.isJidStatusBroadcast(msg.key.remoteJid) || msg.broadcast
                const upsertType = node.attrs.offline ? 'append' : 'notify'
                if (isWantedHistory) await pendingHistory.process(msg, upsertType)
                else await upsertInboundMessage(msg, upsertType, isWantedHistory)
                maybeAutoImportGroupHistory(msg)
                if (receiptPlan && showSecondTick) {
                    try {
                        await sendReceipt(receiptPlan.remoteJid, receiptPlan.participant, [receiptPlan.id], receiptPlan.receiptType, receiptPlan.receiptClass)
                    }
                    catch (error) {
                        logger.error({ error, msgId: receiptPlan.id }, 'failed to send delivery receipt')
                    }
                    if (receiptPlan.isHistory) {
                        try {
                            await sendReceipt(WABinary_1.jidNormalizedUser(receiptPlan.remoteJid), undefined, [receiptPlan.id], 'hist_sync')
                        }
                        catch (error) {
                            logger.error({ error, msgId: receiptPlan.id }, 'failed to send history sync receipt')
                        }
                    }
                }
                if (!didSendMessageAck && ws.isOpen) {
                    await sendMessageAckOnce().catch(error => logger.error({ error, msgId: msg.key.id }, 'failed to ack message'))
                }
            })
            releaseEvents?.()
            releaseEvents = undefined
            if (pendingRetry) {
                const { isPreKeyError, errorMessage, statusKind, retryReason } = pendingRetry
                void retryMutex.mutex(async () => {
                    if (!ws.isOpen) {
                        logger.debug({ msgId: msg.key.id }, 'connection closed, skipping retry')
                        return
                    }
                    if (isPreKeyError) {
                        logger.info({ error: errorMessage }, 'PreKey error detected, uploading and retrying')
                        try {
                            await uploadPreKeys(5)
                            await Utils_1.delay(1000)
                        } catch (uploadErr) {
                            logger.error({ uploadErr }, 'Pre-key upload failed, proceeding with retry anyway')
                        }
                    }
                    const encNode = WABinary_1.getBinaryNodeChild(node, 'enc')
                    try {
                        await sendRetryRequest(node, !encNode, statusKind, retryReason)
                    } catch (err) {
                        logger.error({ err, isPreKeyError, msgId: msg.key.id }, 'failed to send retry request')
                    }
                    if (retryRequestDelayMs) {
                        await Utils_1.delay(retryRequestDelayMs)
                    }
                }).catch(error => logger.error({ error, msgId: msg.key.id }, 'retry task failed'))
            }
        } catch (error) {
            releaseEvents?.()
            releaseEvents = undefined
            // #3564: left undecrypted for the next socket; answering it here
            // would stop the server sending it again
            if (inbound.isStopped) {
                handledMessages.stopped++
                return
            }
            logger.error({ error, node: WABinary_1.binaryNodeToString(node) }, 'error in handling message')
            if (!didSendMessageAck && ws.isOpen !== false) {
                await sendMessageAckOnce(Utils_1.NACK_REASONS.UnhandledError)
                    .catch(ackError => logger.error({ error: ackError, msgId: node.attrs.id }, 'failed to nack message after handling error'))
            }
        }
        } catch (error) {
            // Pre-try failure (see top): nack so the stanza is not redelivered
            // forever, then rethrow so onUnexpectedError still sees it.
            if (!didSendMessageAck && ws.isOpen !== false) {
                await sendMessageAckOnce(Utils_1.NACK_REASONS.UnhandledError)
                    .catch(ackError => logger.error({ error: ackError, msgId: node.attrs.id }, 'failed to nack message after handling error'))
            }
            throw error
        } finally {
            activeInbounds.delete(inbound)
            if (!--handledMessages.open && handledMessages.stopped) {
                logger.info({ messages: handledMessages.stopped }, 'left undecrypted messages for the next socket')
                handledMessages.stopped = 0
            }
        }
    }

    const fetchMessageHistory = async (count, oldestMsgKey, oldestMsgTimestamp) => {
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }
        if (!Number.isInteger(count) || count <= 0 || count > 0xFFFFFFFF) {
            throw new boom_1.Boom('fetchMessageHistory requires a positive integer count', { statusCode: 400 })
        }
        if (!oldestMsgKey || typeof oldestMsgKey !== 'object' ||
            typeof oldestMsgKey.remoteJid !== 'string' || !oldestMsgKey.remoteJid ||
            typeof oldestMsgKey.id !== 'string' || !oldestMsgKey.id) {
            throw new boom_1.Boom('fetchMessageHistory requires oldestMsgKey with remoteJid and id', { statusCode: 400 })
        }
        if (!Number.isFinite(Number(oldestMsgTimestamp)) || Number(oldestMsgTimestamp) <= 0) {
            throw new boom_1.Boom('fetchMessageHistory requires a positive oldestMsgTimestamp', { statusCode: 400 })
        }
        // oldestMsgTimestampMs is milliseconds, while callers pass messageTimestamp in seconds: convert seconds up and leave a
        // millisecond value as-is, instead of sending seconds in the Ms field
        let ts = Number(oldestMsgTimestamp)
        if (ts > 0 && ts < 1e11) {
            ts = Math.floor(ts * 1000)
        }
        const pdoMessage = {
            historySyncOnDemandRequest: {
                chatJid: oldestMsgKey.remoteJid,
                oldestMsgFromMe: !!oldestMsgKey.fromMe,
                oldestMsgId: oldestMsgKey.id,
                oldestMsgTimestampMs: ts,
                onDemandMsgCount: count
            },
            peerDataOperationRequestType: WAProto_1.proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
        }

        return sendPeerDataOperationMessage(pdoMessage)
    }

    // #3286: asks the phone for its most recent chats with their latest messages, 10 of each by default like WhatsApp Web.
    // The answer arrives in `messaging-history.set` with the sync type `RECENT_CONVERSATIONS_ON_DEMAND`.
    const fetchRecentConversations = async (conversationCount = 10, messagesPerConversation = 10) => {
        if (!(conversationCount > 0 && messagesPerConversation > 0)) {
            throw new boom_1.Boom('Both counts must be greater than 0', { statusCode: 400 })
        }
        return requestRecentConversationsOnDemand({ conversationCount, messagesPerConversation })
    }

    // Recent stickers of the account. They only arrive in history sync (pairing, or the phone's answer to
    // SEND_RECENT_STICKER_BOOTSTRAP); app-state regular_low only carries removeRecentSticker removals.
    let recentStickersCache = null
    ev.on('messaging-history.set', (data) => {
        if (data?.recentStickers?.length) recentStickersCache = data.recentStickers
    })

    // Recent (sent) stickers of the account: [{ fileHash, url, directPath, mimetype, width, height, fileLength, mediaKey,
    // fileEncSha256, weight, lastStickerSentTs, isLottie }] Cached from history sync; with no cache (or { refresh: true }) the…
    const getRecentStickersRaw = async ({ refresh = false, timeoutMs = 15000 } = {}) => {
        if (!recentStickersCache || refresh) {
            if (!authState.creds.me?.id) {
                throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
            }
            const answered = new Promise((resolve) => {
                const timer = setTimeout(() => { ev.off('messaging-history.set', onHistory); resolve(false) }, timeoutMs)
                timer.unref?.()
                const onHistory = (data) => {
                    if (!data?.recentStickers?.length) return
                    clearTimeout(timer)
                    ev.off('messaging-history.set', onHistory)
                    resolve(true)
                }
                ev.on('messaging-history.set', onHistory)
            })
            await sendPeerDataOperationMessage({
                peerDataOperationRequestType: WAProto_1.proto.Message.PeerDataOperationRequestType.SEND_RECENT_STICKER_BOOTSTRAP
            })
            await answered
        }
        const stickers = recentStickersCache || []
        try {
            const removed = new Set(parseRemovedRecentStickers(await sock.getAppStateSnapshot(['regular_low'])))
            if (removed.size) return stickers.filter(s => !removed.has(s.fileHash))
        } catch (error) {
            logger.debug({ err: error?.message }, 'removeRecentSticker filter skipped')
        }
        return stickers
    }

    // Ask the phone to re-upload stickers whose media URL expired (UPLOAD_STICKER peer-data operation, as WA Web does on
    // opening the sticker panel). Accepts sticker objects, fileHash strings, or one of either.
    const requestStickerReupload = async (stickers, { timeoutMs = 15000, wait = true } = {}) => {
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }
        let request
        try {
            request = buildStickerReuploadRequest(stickers)
        } catch (error) {
            throw new boom_1.Boom(error.message, { statusCode: error.statusCode || 400 })
        }
        const requested = request.requestStickerReupload.map(entry => entry.fileSha256)
        const wanted = new Set(requested)
        const received = new Map()
        let finish
        const answered = wait ? new Promise((resolve) => {
            const timer = setTimeout(() => finish(), timeoutMs)
            timer.unref?.()
            const onReupload = (data) => {
                for (const sticker of data?.stickers || []) {
                    if (wanted.has(sticker.fileHash)) received.set(sticker.fileHash, sticker)
                }
                if (received.size >= wanted.size) finish()
            }
            finish = () => {
                clearTimeout(timer)
                ev.off('stickers.reupload', onReupload)
                resolve()
            }
            ev.on('stickers.reupload', onReupload)
        }) : Promise.resolve()
        let requestId
        try {
            requestId = await sendPeerDataOperationMessage(request)
        } catch (error) {
            finish?.()
            throw error
        }
        await answered
        return {
            requestId,
            requested,
            stickers: [...received.values()],
            missing: requested.filter(hash => !received.has(hash))
        }
    }

    // { reuploadExpired: true }: stickers whose URL expired (oe= in the past, or no url/directPath left to download) are
    // re-uploaded by the phone first and returned with fresh media fields.
    const refreshExpiredStickers = async (stickers, { reuploadExpired = false, timeoutMs = 15000 } = {}) => {
        if (!reuploadExpired || !stickers?.length) return stickers
        const expired = stickers.filter(sticker => isStickerUrlExpired(sticker))
        if (!expired.length) return stickers
        try {
            const { stickers: fresh } = await requestStickerReupload(expired, { timeoutMs })
            return mergeReuploadedStickers(stickers, fresh)
        } catch (error) {
            logger.debug({ err: error?.message }, 'sticker reupload skipped')
            return stickers
        }
    }

    const getRecentStickers = async (options = {}) =>
        refreshExpiredStickers(await getRecentStickersRaw(options), options)

    const baseGetFavoriteStickers = sock.getFavoriteStickers
    const getFavoriteStickers = async (options = {}) =>
        refreshExpiredStickers(await baseGetFavoriteStickers(), options)

    const requestRecentConversationsOnDemand = async ({ conversationCount, messagesPerConversation } = {}) => {
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }

        const request = buildRecentConversationsOnDemandRequest({ conversationCount, messagesPerConversation })
        return sendPeerDataOperationMessage(request)
    }

    // options (optional, additive): { unavailableType, hosted, messageTimestamp } let internal callers pass the stanza
    // context; a timestamp on the key itself is honoured too.
    const requestPlaceholderResend = async (messageKey, options = {}) => {
        if (!authState.creds.me?.id) {
            throw new boom_1.Boom('Not authenticated', { statusCode: 401 })
        }
        if (!messageKey || typeof messageKey !== 'object' ||
            typeof messageKey.id !== 'string' || !messageKey.id ||
            typeof messageKey.remoteJid !== 'string' || !messageKey.remoteJid) {
            throw new boom_1.Boom('requestPlaceholderResend requires a messageKey with id and remoteJid', { statusCode: 400 })
        }
        const unavailableType = options?.unavailableType ?? messageKey.unavailableType
        const hosted = options?.hosted ?? messageKey.hosted
        const messageTimestamp = options?.messageTimestamp ?? messageKey.messageTimestamp ?? messageKey.timestamp
        if (EXCLUDED_PLACEHOLDER_UNAVAILABLE_TYPES.has(unavailableType) || hosted === true || hosted === 'true') {
            logger.debug({ messageKey, unavailableType }, 'skipping placeholder resend for excluded unavailable type')
            return undefined
        }
        if (messageTimestamp !== undefined && isPlaceholderTooOld(messageTimestamp)) {
            logger.debug({ messageKey, messageTimestamp }, 'skipping placeholder resend for old message')
            return undefined
        }

        const cacheKey = placeholderCacheKey(messageKey)
        // #3691: already asked under the other address counts as asked
        if (placeholderResendCache.get(cacheKey) || findPlaceholderClaim(messageKey, true)) {
            logger.debug({ messageKey }, 'already requested resend')
            return undefined
        }
        claimPlaceholder(messageKey, cacheKey)

        await Utils_1.delay(5000)

        // #3549: without a connection the request would encrypt and advance the phone session, then fail
        if (!ws.isOpen) {
            deletePlaceholderClaim(messageKey, cacheKey)
            return undefined
        }
        if (!placeholderResendCache.get(cacheKey)) {
            logger.debug({ messageKey }, 'message received while resend requested')
            return 'RESOLVED'
        }

        // WA Web names the author by user, never by device, and leaves them out of our own messages
        const { remoteJid, fromMe, participant } = messageKey
        const phoneKey = { remoteJid, fromMe, id: messageKey.id, participant }
        Utils_1.cleanMessage({ key: phoneKey }, authState.creds.me?.id, authState.creds.me?.lid || '')
        if (fromMe || !participant)
            delete phoneKey.participant
        const pdoMessage = {
            placeholderMessageResendRequest: [{
                messageKey: phoneKey
            }],
            peerDataOperationRequestType: WAProto_1.proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
        }

        const timer = setTimeout(() => {
            const pending = placeholderResendCache.get(cacheKey)
            if (pending && pending !== 'done' && !pending.done) {
                logger.debug({ messageKey }, 'PDO message without response after 15 seconds. Phone possibly offline')
                deletePlaceholderClaim(messageKey, cacheKey)
            }
        }, 15000)
        timer.unref?.()

        // #3691: fix the request ID on the claim before sending, as the
        // phone's answer can arrive before the send settles and names it
        // (stanzaId) even when its addresses cannot be compared to ours
        const requestId = Utils_1.generateMessageID(authState.creds.me.id, config.sendAs)
        const claim = placeholderResendCache.get(cacheKey)
        if (claim && typeof claim === 'object' && !claim.done) {
            placeholderResendCache.set(cacheKey, { ...claim, requestId })
        }
        try {
            return await sendPeerDataOperationMessage(pdoMessage, requestId)
        } catch (err) {
            // F5: the claim must not outlive a request that never went
            // out; releasing it lets a later stanza ask again.
            clearTimeout(timer)
            const current = placeholderResendCache.get(cacheKey)
            if (current !== 'done' && !current?.done) {
                deletePlaceholderClaim(messageKey, cacheKey)
            }
            throw err
        }
    }

    // caller_pn is the caller's phone number as the server sent it. The old hack stripped a trailing 0 from some 13-digit
    // numbers (corrupting other countries) while exempting 212; never mutate the number, only normalize its shape (leading +, PN…
    const sanitizeCallerPn = pn => {
        if (!pn || typeof pn !== 'string') return undefined
        const trimmed = pn.trim()
        if (WABinary_1.isPnUser(trimmed) || isHostedPnUser(trimmed)) {
            return WABinary_1.jidNormalizedUser(trimmed)
        }
        const digits = trimmed.replace(/^\+/, '')
        return /^\d{5,15}$/.test(digits) ? digits : undefined
    }

    // Extract participants from a node containing <user> children
    const extractParticipants = async (parentNode) => {
        const userNodes = WABinary_1.getBinaryNodeChildren(parentNode, 'user')
        if (!userNodes.length) return undefined
        return Promise.all(userNodes.map(async u => {
            const pair = await getJidPair(u.attrs.jid, u.attrs.user_pn)
            return {
                jid: pair.jid,
                lid: pair.lid,
                state: u.attrs.state,
                userPn: u.attrs.user_pn,
                type: u.attrs.type
            }
        }))
    }

    const handleCall = async (node) => {
        if (callChainPending >= 5000) {
            logger.warn({ id: node?.attrs?.id }, 'dropping call stanza, too many pending calls')
            return
        }
        callChainPending++
        // Register this stanza's place in the emit order at invocation time, but only wait for it after the ack below, so
        // ordering never delays an ack. (The wrapped body keeps its indentation to keep this exact.)
        const previousCall = callOrderChain
        let releaseCall
        callOrderChain = new Promise(resolve => { releaseCall = resolve })
        try {
        queuedCalls.delete(node)
        const { attrs } = node
        const children = WABinary_1.getAllBinaryNodeChildren(node)

        // Call stanza handler (upstream PR #3039): processNode runs the handler on arrival; if it owns the ack (ack ===
        // 'handled'), Baileys sends no ack for this stanza — the handler must send its own.
        if (!attrs?.id || !attrs?.from) {
            logger.warn({ attrs }, 'call stanza without id/from, cannot ack')
            return
        }
        const handlerAck = callHandlerAcks.has(node) ? callHandlerAcks.get(node) : runCallStanzaHandler(node)
        callHandlerAcks.delete(node)
        const handlerOwnsAck = handlerAck ? await handlerAck : false

        let didSendCallAck = false
        const ackCallOnce = async () => {
            if (!didSendCallAck && !handlerOwnsAck) {
                didSendCallAck = true
                await sendMessageAck(node)
            }
        }

        // ACK immediately so WhatsApp server receives stanza acknowledgement without waiting
        await ackCallOnce()

        if (!children.length) {
            throw new boom_1.Boom('Missing call info in call node')
        }

        // Emit in invocation order (see callOrderChain)
        await previousCall

        // Process ALL children — a <call> node can carry multiple sibling stanzas
        for (const infoChild of children) {
            const status = Utils_1.getCallStatusFromNode(infoChild)
            const callId = infoChild.attrs['call-id']
            const rawFrom = infoChild.attrs.from || infoChild.attrs['call-creator']
            const callerPn = sanitizeCallerPn(infoChild.attrs['caller_pn'])
            const chatIdPair = await getJidPair(attrs.from, callerPn)
            const fromPair = await getJidPair(rawFrom, callerPn, chatIdPair.jid)
            const creator = infoChild.attrs['call-creator'] || rawFrom
            const creatorLidUser = WABinary_1.isLidUser(creator) || isHostedLidUser(creator) ? WABinary_1.jidDecode(creator)?.user : undefined

            const call = {
                chatId: chatIdPair.jid,
                ...(chatIdPair.lid ? { chatIdLid: chatIdPair.lid } : {}),
                from: fromPair.jid,
                ...(fromPair.lid ? { fromLid: fromPair.lid } : {}),
                id: callId,
                // A call without a timestamp uses the current time instead of an invalid date (#2997)
                date: attrs.t === undefined ? new Date() : new Date(+attrs.t * 1000),
                offline: !!attrs.offline,
                status,
                callerPn
            }

            if (status === 'relaylatency') {
                const latencyValue = infoChild.attrs.latency || infoChild.attrs['latency_ms'] || infoChild.attrs['latency-ms']
                const latencyMs = latencyValue ? Number(latencyValue) : undefined
                if (Number.isFinite(latencyMs)) {
                    call.latencyMs = latencyMs
                }
            }

            // a changed state of the call comes in a stanza of its own (#3387)
            const stanzaKey =
                attrs.id && JSON.stringify([attrs.from, attrs.id, infoChild.tag, status, callId, call.latencyMs])

            // Serialize cache read-modify-write + emit per call id so events for
            // one call are emitted in the order they arrive (#2997)
            await callMutex.mutex(callId, async () => {
                if (status === 'offer') {
                    call.isVideo = !!WABinary_1.getBinaryNodeChild(infoChild, 'video')
                    call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid']
                    call.groupJid = infoChild.attrs['group-jid']

                    const groupInfo = WABinary_1.getBinaryNodeChild(infoChild, 'group_info')
                    if (groupInfo) {
                        call.isGroup = true
                        call.linkToken = groupInfo.attrs['link-token']
                        call.media = groupInfo.attrs.media
                        call.connectedLimit = groupInfo.attrs['connected-limit']
                            ? Number(groupInfo.attrs['connected-limit'])
                            : undefined
                        call.participants = await extractParticipants(groupInfo)
                    }

                    const linkInfo = WABinary_1.getBinaryNodeChild(infoChild, 'link_info')
                    if (linkInfo) {
                        const linkCreatorPair = await getJidPair(
                            linkInfo.attrs.link_creator,
                            linkInfo.attrs.link_creator_pn,
                            chatIdPair.jid
                        )
                        call.linkCreator = linkCreatorPair.jid
                        call.linkCreatorLid = linkCreatorPair.lid
                        call.linkCreatorPn = linkCreatorPair.jid
                    }

                    await setBoundedCache(callOfferCache, call.id, call, 10000)

                }

                if (status === 'group_update') {
                    const groupInfo = WABinary_1.getBinaryNodeChild(infoChild, 'group_info')
                    if (groupInfo) {
                        call.isGroup = true
                        call.linkToken = groupInfo.attrs['link-token']
                        call.media = groupInfo.attrs.media
                        call.connectedLimit = groupInfo.attrs['connected-limit']
                            ? Number(groupInfo.attrs['connected-limit'])
                            : undefined
                        call.participants = await extractParticipants(groupInfo)
                    }
                }

                if (status === 'reminder') {
                    const groupInfo = WABinary_1.getBinaryNodeChild(infoChild, 'group_info')
                    if (groupInfo) {
                        call.isGroup = true
                        call.linkToken = groupInfo.attrs['link-token']
                        call.media = groupInfo.attrs.media
                    }
                }

                Object.assign(call, Utils_1.parseCallSignalingDetails(infoChild))

                if (status === 'terminate') {
                    call.terminateReason = infoChild.attrs.reason
                    const callSummary = WABinary_1.getBinaryNodeChild(infoChild, 'call_summary')
                    if (callSummary) {
                        call.media = callSummary.attrs.media
                        call.duration = callSummary.attrs.call_duration ? Number(callSummary.attrs.call_duration) : undefined
                        call.participants = await extractParticipants(callSummary)
                    }
                }

                if (status === 'raise_hand') {
                    const hand = WABinary_1.getBinaryNodeChild(infoChild, 'raise_hand')
                    call.handRaised = hand?.attrs?.['raise-hand-state'] === '1'
                }

                if (status === 'screen_share') {
                    call.screenShare = infoChild.attrs.screenshare_state === '1'
                    call.screenShareVersion = infoChild.attrs.version ? Number(infoChild.attrs.version) : undefined
                    call.screenShareId = infoChild.attrs.screen_share_id ? Number(infoChild.attrs.screen_share_id) : undefined
                }

                if (status === 'accept' || status === 'preaccept') {
                    call.isVideo = !!WABinary_1.getBinaryNodeChild(infoChild, 'video')
                }

                // Use cached offer metadata to populate this event, so timeout and
                // terminate keep groupJid/isGroup/isVideo/callerPn from the offer (#2997)
                if (status !== 'offer') {
                    const existingCall = await callOfferCache.get(call.id)
                    if (existingCall) {
                        call.isVideo = call.isVideo !== undefined ? call.isVideo : existingCall.isVideo
                        call.isGroup = call.isGroup !== undefined ? call.isGroup : existingCall.isGroup
                        call.isVoiceChat = call.isVoiceChat !== undefined ? call.isVoiceChat : existingCall.isVoiceChat
                        call.groupJid = call.groupJid || existingCall.groupJid
                        call.callerPn = call.callerPn || existingCall.callerPn
                        call.chatIdLid = call.chatIdLid || existingCall.chatIdLid
                        call.fromLid = call.fromLid || existingCall.fromLid
                        call.linkToken = call.linkToken || existingCall.linkToken
                        call.linkCreator = call.linkCreator || existingCall.linkCreator
                        call.linkCreatorLid = call.linkCreatorLid || existingCall.linkCreatorLid
                        call.linkCreatorPn = call.linkCreatorPn || existingCall.linkCreatorPn
                        call.media = call.media || existingCall.media
                        call.connectedLimit = call.connectedLimit !== undefined ? call.connectedLimit : existingCall.connectedLimit
                    }

                    if (!call.callerPn && creatorLidUser) {
                        try {
                            const pn = await signalRepository.lidMapping.getPNForLID(`${creatorLidUser}@lid`)
                            if (pn) {
                                call.callerPn = WABinary_1.jidNormalizedUser(pn)
                            }
                        } catch (err) {
                            logger.debug({ err }, 'failed to resolve call caller PN from LID')
                        }
                    }
                }

                // WhatsApp can send a terminate after a timeout without repeating the offer metadata,
                // so the cache is kept through timeout and only dropped once the call ends (#2997)
                if (status === 'reject' || status === 'accept' || status === 'terminate') {
                    await callOfferCache.del(call.id)
                }

                // only the event is left out: a repeated offer still renews the cached details of the call, and the ack above still went
                // out (#3387)
                if (stanzaKey && emittedCallStanzas.has(stanzaKey)) {
                    logger.debug({ callId, stanzaId: attrs.id }, 'call stanza was sent again, skipping its event')
                    return
                }

                if (stanzaKey) emittedCallStanzas.set(stanzaKey, true)
                ev.emit('call', [call])
            })
        }

        await ackCallOnce()
        } finally {
            callChainPending--
            releaseCall()
        }
    }

    const REACHOUT_TIMELOCK_REFRESH_COOLDOWN_MS = 60_000
    let inFlightReachoutTimelockRefresh = false
    let lastReachoutTimelockRefreshTs

    const refreshReachoutTimelockOn463 = () => {
        const now = Date.now()
        if (
            inFlightReachoutTimelockRefresh ||
            (lastReachoutTimelockRefreshTs !== undefined &&
                now - lastReachoutTimelockRefreshTs < REACHOUT_TIMELOCK_REFRESH_COOLDOWN_MS)
        ) {
            return
        }

        inFlightReachoutTimelockRefresh = true
        lastReachoutTimelockRefreshTs = now
        void Promise.resolve()
            .then(() => fetchAccountReachoutTimelock())
            .catch(err => logger.warn({ err }, 'failed to fetch reachout timelock'))
            .finally(() => {
                inFlightReachoutTimelockRefresh = false
            })
    }

    // Upstream Baileys 7.1.1 PR #2999: acks for channel posts finish the outstanding publish/mutation wait (kept in
    // pendingNewsletterAcks by the send side) and, for a publish, record the server ID so a later delete can use the original sent key.
    const handleMessageAck = async (ack) => {
        const attrs = ack?.attrs || {}
        const { from, id, server_id: serverId } = attrs
        if (!from || !id) {
            logger.warn({ attrs }, 'message ack without from/id, ignoring')
            return
        }
        const isNewsletter = WABinary_1.isJidNewsletter(from)
        const ackKey = messages_send_1.messageAckKey(from, id)
        const pending = pendingNewsletterAcks.get(ackKey)
        const mutation = !!attrs.edit || !!pending?.mutation
        if ((isNewsletter ? !mutation : !attrs.edit) || pending?.mutation) {
            pending?.finish(ack)
        }
        // Mutations reuse the post ID, but their ACK only completes the mutation -- unless it failed: a mutation error must
        // surface, not be swallowed by the early return below.
        if (mutation && !attrs.error) {
            return
        }

        const key = { remoteJid: from, fromMe: true, id, newsletter_server_id: attrs?.server_id }
        // A phash in a direct message's ack means WhatsApp's device lists are not ours; the send side resends to the missed
        // devices (#3483), and that resend's ack is handled below.
        if (attrs.error) {
            logger.warn({ attrs }, 'received error in ack')
            if (String(attrs.error) === '463') {
                // 463 = 1:1 message missing privacy token (tctoken) or account reachout timelock.
                // Refresh the restriction state once per burst; never resend, retrying worsens restrictions.
                logger.warn({ msgId: attrs.id, from: attrs.from }, 'WhatsApp rejected a new chat because of an account/contact restriction or missing privacy token')
                refreshReachoutTimelockOn463()
                ev.emit('account.restricted', {
                    messageId: attrs.id,
                    jid: attrs.from,
                    errorCode: 463
                })
            }
            // WhatsApp accepted the message before it was sent again, so the other devices have it (#3483)
            if (sentToMissedDevices.has(ackKey)) return
            ev.emit('messages.update', [
                {
                    key,
                    update: {
                        status: Types_1.WAMessageStatus.ERROR,
                        messageStubParameters: [
                            attrs.error
                        ]
                    }
                }
            ])
        } else {
            if (sentToMissedDevices.has(ackKey)) return
            if (isNewsletter && serverId) {
                newsletterServerIds.set(ackKey, serverId)
            }
            // a successful ack is the SERVER_ACK tick for every chat type,
            // not only newsletters with a server id
            ev.emit('messages.update', [
                {
                    key,
                    update: {
                        ...(serverId ? { key: { ...key, server_id: serverId } } : {}),
                        status: Types_1.WAMessageStatus.SERVER_ACK
                    }
                }
            ])
        }
    }

    // / processes a node with the given function / and adds the task to the existing buffer if we're buffering events.
    let bufferDepth = 0
    let bufferOwned = false
    const processNodeWithBuffer = async (node, identifier, exec, messageType) => {
        if (bufferDepth === 0) {
            // #3493: a buffer held from outside (initial sync) is not ours to
            // end; one that only waits for its short delay (offline batch)
            // goes out together with this node instead of holding it back
            bufferOwned = !(ev.isBufferHeld?.() ?? ev.isBuffering?.() ?? false)
        }
        bufferDepth++
        if (bufferOwned) {
            ev.buffer()
        }
        try {
            await exec(node, messageType)
        }
        catch (err) {
            onUnexpectedError(err, identifier)
        }
        finally {
            bufferDepth--
            if (bufferDepth === 0 && bufferOwned) {
                bufferOwned = false
                flushEvents(ev, logger)
            }
        }
    }

    const handleStatus = async (node) => {
        const from = node.attrs.from
        if (!from || (!WABinary_1.isJidStatusBroadcast(from) && !WABinary_1.isJidGroup(from) && !WABinary_1.isJidNewsletter(from))) {
            if (from && node.attrs.id) {
                await sendMessageAck(node, Utils_1.NACK_REASONS.ParsingError)
            }
            else {
                logger.warn({ attrs: node.attrs }, 'status stanza without from/id, cannot ack')
            }
            return
        }
        await handleMessage(node, 'status')
    }

    // One arrival-order queue for message/status/receipt/notification (and offline calls): a live receipt used to overtake
    // an offline message still queued/decrypting, emitting a read/delivery update for a message consumers had not seen yet.
    let orderedPending = 0
    // #3577: the server has sent everything that waited for this connection, and the last of it may
    // still be in the queue. Report the end of catch-up only after it, with a 20s cap so a handler
    // or store that never answers cannot hold the update forever.
    let reportOfflineEnd
    let offlineEndTimer
    const finishOfflineEnd = () => {
        clearTimeout(offlineEndTimer)
        const report = reportOfflineEnd
        if (!report) return
        reportOfflineEnd = undefined
        // A live stanza may still be holding the events of the last waiting message.
        flushEvents(ev, logger)
        report()
    }
    // #3493: their events go to the app together with those of the nodes around them, every 100 ms at most
    const bufferedNodeHandlers = new Map([
        ['message', ev.createBufferedFunction(handleMessage)],
        ['status', ev.createBufferedFunction(handleStatus)],
        ['call', ev.createBufferedFunction(handleCall)],
        ['receipt', ev.createBufferedFunction(handleReceipt)],
        ['notification', ev.createBufferedFunction(handleNotification)]
    ])
    const runQueuedNode = async (type, node, identifier, exec) => {
        try {
            if (node.attrs.offline) {
                await bufferedNodeHandlers.get(type)(node, type)
            }
            else {
                await processNodeWithBuffer(node, identifier, exec, type)
            }
        }
        catch (err) {
            onUnexpectedError(err, node.attrs.offline ? `processing offline ${type}` : identifier)
        }
        finally {
            orderedPending--
            if (orderedPending <= 1000) ws.resume?.()
        }
    }
    const offlineNodeProcessor = makeOfflineNodeProcessor(
        new Map([
            ['message', node => runQueuedNode('message', node, 'message', handleMessage)],
            ['status', node => runQueuedNode('status', node, 'processing status', handleStatus)],
            ['call', node => runQueuedNode('call', node, 'call', handleCall)],
            ['receipt', node => runQueuedNode('receipt', node, 'receipt', handleReceipt)],
            ['notification', node => runQueuedNode('notification', node, 'notification', handleNotification)]
        ]),
        {
            // Fork: the queue does not pause while the socket is closed. Nodes kept by clear() below and live
            // nodes still go out, as before; a reconnect may use a new socket, so waiting for this one to open
            // again could lose them.
            isWsOpen: () => true,
            onUnexpectedError,
            yieldToEventLoop: nextTurn,
            // Nothing follows the last waiting node, so its events don't wait for more. Before that, an empty
            // queue only means that the next node is still on its way (#3518)
            onEmpty: finishOfflineEnd
        }
    )
    ws.on('offline-end', (report) => {
        if (!offlineNodeProcessor.isProcessing) return report()
        reportOfflineEnd = report
        clearTimeout(offlineEndTimer)
        offlineEndTimer = setTimeout(() => {
            logger.warn('waiting messages took too long to finish, reporting the end of catch-up')
            try {
                finishOfflineEnd()
            }
            catch (err) {
                onUnexpectedError(err, 'reporting the end of catch-up')
            }
        }, 20_000)
        offlineEndTimer.unref?.()
    })
    const processNode = (type, node, identifier, exec) => {
        if (type === 'call') {
            callHandlerAcks.set(node, runCallStanzaHandler(node))
        }
        const isOffline = !!node.attrs.offline
        if (type === 'call' && !isOffline) {
            void processNodeWithBuffer(node, identifier, exec, type)
            return
        }
        if (isOffline && type === 'call' && callHandlerAcks.get(node) && !queuedCalls.size) {
            // The handler may ack the call itself, and the server doesn't send an acked call again. If the connection ended while
            // the call was still queued, its event would be lost (#3388).
            void exec(node, type).catch(err => onUnexpectedError(err, identifier))
            return
        }
        if (isOffline && type === 'call') {
            queuedCalls.add(node)
        }
        orderedPending++
        // F10: backpressure instead of an unbounded stanza queue -- pause the websocket past the cap, resume once drained.
        if (orderedPending >= 5000) ws.pause?.()
        offlineNodeProcessor.enqueue(type, node)
    }

    ws.on('CB:message', (node) => {
        processNode('message', node, 'message', handleMessage)
    })
    ws.on('CB:call', async (node) => {
        processNode('call', node, 'call', handleCall)
    })

    ws.on('CB:receipt', node => {
        processNode('receipt', node, 'receipt', handleReceipt)
    })
    ws.on('CB:notification', async (node) => {
        processNode('notification', node, 'notification', handleNotification)
    })
    // WhatsApp delivers contacts' status updates as a <status> stanza shaped like a status@broadcast <message>. Until it is
    // acked, the server stops delivering the offline backlog and every live message and receipt queued behind it.
    ws.on('CB:status', (node) => {
        processNode('status', node, 'processing status', handleStatus)
    })
    ws.on('CB:ack,class:message', (node) => {
        handleMessageAck(node)
            .catch(error => onUnexpectedError(error, 'handling message ack'))
    })
    ev.on('call', async ([call]) => {
        try {
        // missed call + group call notification message generation
        if (call?.chatId && call?.id && (call.status === 'timeout' || (call.status === 'offer' && call.isGroup))) {
            const msg = {
                key: {
                    remoteJid: call.chatId,
                    id: call.id,
                    fromMe: false
                },
                messageTimestamp: Utils_1.unixTimestampSeconds(call.date),
            }

            if (call.status === 'timeout') {
                if (call.isGroup) {
                    msg.messageStubType = call.isVideo ? Types_1.WAMessageStubType.CALL_MISSED_GROUP_VIDEO : Types_1.WAMessageStubType.CALL_MISSED_GROUP_VOICE
                }

                else {
                    msg.messageStubType = call.isVideo ? Types_1.WAMessageStubType.CALL_MISSED_VIDEO : Types_1.WAMessageStubType.CALL_MISSED_VOICE
                }
            }

            else {
                msg.message = { call: { callKey: Buffer.from(call.id) } }
            }

            const protoMsg = WAProto_1.proto.WebMessageInfo.fromObject(msg)
            await upsertInboundMessage(protoMsg, call.offline ? 'append' : 'notify')
        }
        }
        catch (error) {
            logger.error({ error, callId: call?.id }, 'failed to upsert call notification message')
        }
    })

    ev.on('connection.update', ({ connection, isOnline, receivedPendingNotifications, lastDisconnect }) => {
        try {
            if (typeof isOnline !== 'undefined') {
                sendActiveReceipts = isOnline
                logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`)
            }
            // #3604: earlier would be too early: what is sent again comes first
            if (receivedPendingNotifications) pendingHistory.onCaughtUp()
            if (connection === 'open') {
                isLoggedOut = false
                pendingHistory.onLogin()
                // #3493: what waited goes to the app while it is handled. The first sync builds chats out of
                // history and settings, so its events stay together. A listener that throws must not stop
                // the login going on (#3561).
                if (authState.creds.accountSyncCounter) flushEvents(ev, logger)
                // what was kept from the last connection doesn't wait for a new stanza
                offlineNodeProcessor.start()
            }
            // PR #2999: server IDs are only valid for the current connection.
            if (connection === 'close') {
                const loggedOut = lastDisconnect?.error?.output?.statusCode === Types_1.DisconnectReason.loggedOut
                if (loggedOut) {
                    isLoggedOut = true
                    // #3564: after a logout the server sends nothing again
                    for (const active of activeInbounds) active.loggedOut = true
                }
                pendingHistory.onConnectionEnd(loggedOut)
                reportOfflineEnd = undefined
                clearTimeout(offlineEndTimer)
                newsletterServerIds.clear()
                lastReachoutTimelockRefreshTs = undefined
                // #3493: forget the offline nodes of this connection, except those the server won't send
                // again: a call the app's handler may have answered already, and channel posts. Live nodes
                // stay, as before.
                const removed = offlineNodeProcessor.clear(node => {
                    const isKept = !node.attrs.offline
                        || !!callHandlerAcks.get(node)
                        || WABinary_1.isJidNewsletter(node.attrs.from)
                    if (!isKept && node.tag === 'call') queuedCalls.delete(node)
                    return isKept
                })
                orderedPending -= removed
                if (orderedPending <= 1000) ws.resume?.()
            }
        }
        catch (error) {
            logger.error({ error }, 'error in connection.update handler')
        }
    })

    const { logout } = sock
    return {
        ...sock,
        // #3604: kept history chunks end once the logout was sent
        logout: (msg) => pendingHistory.logout(() => logout(msg)),
        sendMessageAck,
        sendRetryRequest,
        setCallStanzaHandler,
        fetchMessageHistory,
        fetchRecentConversations,
        getRecentStickers,
        getFavoriteStickers,
        requestStickerReupload,
        requestRecentConversationsOnDemand,
        requestPlaceholderResend,
        importGroupHistoryBundle,
        messageRetryManager
    }
}


const buildRecentConversationsOnDemandRequest = ({ conversationCount, messagesPerConversation } = {}) => {
    const isPositiveUint32 = value => Number.isInteger(value) && value > 0 && value <= 0xFFFFFFFF
    if (!isPositiveUint32(conversationCount) || !isPositiveUint32(messagesPerConversation)) {
        throw new boom_1.Boom('requestRecentConversationsOnDemand requires positive uint32 conversationCount and messagesPerConversation values', { statusCode: 400 })
    }
    return {
        recentConversationsOnDemandRequest: { conversationCount, messagesPerConversation },
        peerDataOperationRequestType: WAProto_1.proto.Message.PeerDataOperationRequestType.RECENT_CONVERSATIONS_ON_DEMAND_REQUEST
    }
}

module.exports = {
    makeMessagesRecvSocket,
    buildRecentConversationsOnDemandRequest
}