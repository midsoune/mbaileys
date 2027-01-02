"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const Types_1 = require("../Types")
const messages_1 = require("../Utils/messages")
const WABinary_1 = require("../WABinary")
const crypto_1 = require("./crypto")
const generics_1 = require("./generics")
const history_1 = require("./history")
const make_mutex_1 = require("./make-mutex")
const chat_utils_1 = require("./chat-utils")
const { getFirstSync } = require("./first-sync-settings")
const { stringifyMessageIdentity, messageIdentityWithoutAuthor, isSameMessageIdentity, messageIdentityById } = require("./message-identity")
const stickers_1 = require("./stickers")
const getChatTheme = () => require("./chat-theme") // lazy, see messages.js

const memberTagLocks = make_mutex_1.makeKeyedMutex()

const REAL_MSG_STUB_TYPES = new Set([
    Types_1.WAMessageStubType.CALL_MISSED_GROUP_VIDEO,
    Types_1.WAMessageStubType.CALL_MISSED_GROUP_VOICE,
    Types_1.WAMessageStubType.CALL_MISSED_VIDEO,
    Types_1.WAMessageStubType.CALL_MISSED_VOICE
])

const REAL_MSG_REQ_ME_STUB_TYPES = new Set([
    Types_1.WAMessageStubType.GROUP_PARTICIPANT_ADD
])

// #3399: an interrupted INITIAL_BOOTSTRAP history download is retried (network errors only, 3 attempts); every failed
// chunk is reported as messaging-history.error instead of vanishing into a log line.
const HISTORY_NETWORK_ERRORS = new Set([
    'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH',
    'EHOSTUNREACH', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
])
const isHistoryNetworkError = (error) => {
    if (!(error instanceof Error) || error.name === 'AbortError' || error.isBoom) return false
    const cause = error.cause instanceof Error ? error.cause : error
    return typeof cause.code === 'string' && HISTORY_NETWORK_ERRORS.has(cause.code)
}
const readHistoryChunk = async (histNotification, options, ev, logger, download = history_1.downloadAndProcessHistorySyncNotification, chunk) => {
    const bootstrap = histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP &&
        !histNotification?.initialHistBootstrapInlinePayload
    for (let attempts = 1; ; attempts++) {
        try {
            return await download(histNotification, options, logger)
        } catch (error) {
            const retriable = !options?.signal?.aborted && isHistoryNetworkError(error)
            if (!bootstrap || !retriable || attempts >= 3) {
                // #3604: nothing is reported after a logout
                chunk?.assertActive()
                ev?.emit('messaging-history.error', {
                    syncType: histNotification?.syncType,
                    chunkOrder: histNotification?.chunkOrder,
                    retriable,
                    attempts
                })
                throw error
            }
            logger?.warn({ attempts, chunkOrder: histNotification?.chunkOrder }, 'history bootstrap download interrupted, retrying')
            await new Promise(resolve => setTimeout(resolve, 500 * attempts))
        }
    }
}

// Cleans a received message to further processing
const normalizeHostedJid = (jid) => {
    const normalized = WABinary_1.jidNormalizedUser(jid)
    if (WABinary_1.isHostedLidUser(normalized)) return normalized.replace(/@hosted\.lid$/, '@lid')
    if (WABinary_1.isHostedPnUser(normalized)) return normalized.replace(/@hosted$/, '@s.whatsapp.net')
    return normalized
}

const cleanMessage = (message, meId, meLid) => {
    // ensure remoteJid and participant doesn't have device or agent in it,
    // and hosted JIDs are converted to their regular PN/LID form
    message.key.remoteJid = normalizeHostedJid(message.key.remoteJid)
    message.key.participant = message.key.participant ? normalizeHostedJid(message.key.participant) : undefined
    if (message.key.remoteJidAlt) message.key.remoteJidAlt = normalizeHostedJid(message.key.remoteJidAlt)
    if (message.key.participantAlt) message.key.participantAlt = normalizeHostedJid(message.key.participantAlt)
    const content = messages_1.normalizeMessageContent(message.message)
    // if the message has a reaction/addon, ensure fromMe & remoteJid are from our perspective
    const addonKeys = [
        content?.reactionMessage?.key,
        content?.pollUpdateMessage?.pollCreationMessageKey,
        content?.eventResponseMessage?.eventResponseMessageKey,
        content?.encReactionMessage?.targetMessageKey,
        content?.encCommentMessage?.targetMessageKey,
        content?.encEventResponseMessage?.eventCreationMessageKey,
        content?.secretEncryptedMessage?.targetMessageKey,
        messages_1.getStickerReaction?.(message.message)?.key
    ]
    for (const addonKey of addonKeys) {
        if (addonKey) normaliseKey(addonKey)
    }
    function normaliseKey(msgKey) {
        if (msgKey.remoteJid) msgKey.remoteJid = normalizeHostedJid(msgKey.remoteJid)
        if (msgKey.participant) msgKey.participant = normalizeHostedJid(msgKey.participant)
        // if the reaction is from another user
        // we've to correctly map the key to this user's perspective
        if (!message.key.fromMe) {
            // the target key is encoded from the sender's side: fromMe there
            // means the sender's own message, i.e. not from us
            msgKey.fromMe = msgKey.fromMe
                ? false
                : WABinary_1.areJidsSameAccount(msgKey.participant || msgKey.remoteJid, meId) || (!!meLid && WABinary_1.areJidsSameAccount(msgKey.participant || msgKey.remoteJid, meLid))
            // set the remoteJid to being the same as the chat the message came from
            msgKey.remoteJid = message.key.remoteJid
            // set participant of the message
            msgKey.participant = msgKey.participant || message.key.participant
        }
    }
}

// Sender device ids as in the original (#3615): the phone is 0, coexistence is 99.
const WADeviceId = Object.freeze({ PRIMARY: 0, COEXISTENCE: 99 })

// key.fromThis: true only when the message is fromMe AND the sender device (key.deviceId,
// from the stanza sender JID) is this very device. Device extraction is uniform: the number
// between ':' and '@' in PN and LID forms alike (jidDecode). Identity is kind-aware though:
// a LID author must match creds.me.lid, a PN author creds.me.id, before devices are compared
// (a phone number can share its digits with a LID). Author JIDs ride on participant/
// participantAlt (group/broadcast); a 1:1 key carries the recipient instead, and decode
// already kind-checked the author there, so no candidate means device-only comparison.
// No device suffix = primary phone = device 0; non-fromMe / unknown own device = false.
const isFromThisDevice = (key, me) => {
    if (!key?.fromMe || !me) {
        return false
    }
    const deviceOf = jid => WABinary_1.jidDecode(jid)?.device ?? 0
    const authors = [key.participant, key.participantAlt]
        .filter(jid => jid && (WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser(jid) || WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)))
    if (authors.length) {
        const mineOf = author => (WABinary_1.isLidUser(author) || WABinary_1.isHostedLidUser(author)) ? me.lid : me.id
        // at least one author form must kind-match us, none may kind-mismatch
        // a known identity, and the matched form's device must be this device
        return authors.some(author => {
            const mine = mineOf(author)
            return !!mine && WABinary_1.areJidsSameAccount(author, mine) && deviceOf(mine) === (key.device ?? key.deviceId ?? 0)
        }) && authors.every(author => {
            const mine = mineOf(author)
            return !mine || WABinary_1.areJidsSameAccount(author, mine)
        })
    }
    const myDevices = [me.id, me.lid].filter(Boolean).map(deviceOf)
    return myDevices.includes(key.device ?? key.deviceId ?? 0)
}

const markFromThis = (message, me) => {
    if (message?.key) {
        const key = message.key
        // key.device is the original's name (#3615), key.deviceId ours: keep both
        // in sync. Channels and bots have no sender device: undefined, not 0.
        const noDevice = WABinary_1.isJidNewsletter(key.remoteJid)
            || WABinary_1.isJidBot(key.participant || key.remoteJid)
        if (noDevice) {
            key.device = undefined
            key.deviceId = undefined
        } else {
            key.device ??= key.deviceId ?? WADeviceId.PRIMARY
            key.deviceId ??= key.device
        }
        // A sent channel/bot message has no device to compare; keep its fromThis.
        key.fromThis = noDevice && key.fromMe && key.fromThis === true
            ? true
            : isFromThisDevice(key, me)
    }
    return message
}

const isRealMessage = (message, meId, meLid) => {
    const normalizedContent = messages_1.normalizeMessageContent(message.message)
    const hasSomeContent = !!messages_1.getContentType(normalizedContent)
    return (
        !!normalizedContent ||
        REAL_MSG_STUB_TYPES.has(message.messageStubType) ||
        (
            REAL_MSG_REQ_ME_STUB_TYPES.has(message.messageStubType) &&
            message.messageStubParameters?.some(p => WABinary_1.areJidsSameUser(meId, p) || (!!meLid && WABinary_1.areJidsSameUser(meLid, p)))
        )
    ) &&
        hasSomeContent &&
        !normalizedContent?.protocolMessage &&
        !normalizedContent?.reactionMessage &&
        !normalizedContent?.pollUpdateMessage
}

const shouldIncrementChatUnread = (message) => (!message.key.fromMe && !message.messageStubType)

// Get the ID of the chat from the given key.
const getChatId = ({ remoteJid, participant, fromMe }) => {
    if (WABinary_1.isJidBroadcast(remoteJid)
        && !WABinary_1.isJidStatusBroadcast(remoteJid)
        && !fromMe) {
        return participant
    }
    return remoteJid
}

// Decrypt a poll vote
 const toBytes = (value, label) => {
    if (!value) {
        throw new Error(`[CRITICAL] ${label} is undefined or empty! Check your message structure.`);
    }
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (Array.isArray(value)) return Buffer.from(value);
    if (typeof value === 'string' && value.length) return Buffer.from(value, 'base64');
    throw new Error(`${label} must be a non-empty Buffer, Uint8Array, Array, or Base64 string`);
}
function decryptPollVote({ encPayload, encIv }, { pollCreatorLid, pollCreatorJid, pollMsgId, pollEncKey, voterLid, voterJid }, quiet) {
    pollCreatorLid = pollCreatorLid || pollCreatorJid
    voterLid = voterLid || voterJid
    try {
        // 1. تحويل المدخلات وتوثيقها
        const payloadBuffer = toBytes(encPayload, 'encPayload');
        const ivBuffer = toBytes(encIv, 'encIv');
        const keyBuffer = toBytes(pollEncKey, 'messageSecret');

        // 2. بناء التوقيع (Sign)
        const sign = Buffer.concat([
            toBinary(pollMsgId),
            toBinary(pollCreatorLid),
            toBinary(voterLid),
            toBinary('Poll Vote'),
            new Uint8Array([1])
        ]);

        const key0 = crypto_1.hmacSign(keyBuffer, new Uint8Array(32), 'sha256');
        const decKey = crypto_1.hmacSign(sign, key0, 'sha256');
        const aad = toBinary(`${pollMsgId}\u0000${voterLid}`);
        const decrypted = crypto_1.aesDecryptGCM(payloadBuffer, decKey, ivBuffer, aad);
        return WAProto_1.proto.Message.PollVoteMessage.decode(decrypted);

    } catch (error) {
        // `quiet` kept for call-site compatibility; the error is rethrown
        // and the caller logs it through the socket logger (no console here).
        void quiet
        throw error
    }

    function toBinary(txt) {
        return Buffer.from(txt);
    }
}
// Decrypts a poll vote from the original poll and vote messages.
function decryptPollVoteMessage(pollCreationMessage, voteMessage, me) {
    const pollContent = pollCreationMessage?.message || pollCreationMessage
    const voteContent = voteMessage?.message || voteMessage
    const pollUpdate = voteContent?.pollUpdateMessage
    const pollKey = pollUpdate?.pollCreationMessageKey
    const normalizedPollContent = messages_1.normalizeMessageContent(pollContent)
    const pollEncKey = pollCreationMessage?.messageContextInfo?.messageSecret ||
        pollContent?.messageContextInfo?.messageSecret ||
        normalizedPollContent?.messageContextInfo?.messageSecret
    const decodeX = (jid) => {
    if (!jid || typeof jid !== 'string') return jid;
    if (!jid.includes('@')) return jid;
    const [id, server] = jid.split('@');
    const userAgent = id.split(':')[0];
    const user = userAgent.split('_')[0];
    return `${user}@${server}`;
};
    const meLid = decodeX(me.lid) || decodeX(me.id)
    if (!pollUpdate?.vote || !pollKey?.id) {
        throw new Error('Poll vote message is missing pollUpdateMessage data')
    }
    if (pollCreationMessage?.key?.id && pollCreationMessage.key.id !== pollKey.id) {
        throw new Error('Poll creation message does not match pollCreationMessageKey.id')
    }
    if (!pollEncKey) {
        throw new Error('Poll creation message is missing messageContextInfo.messageSecret')
    }
  
    // Creator and voter JIDs must match the addressing mode the vote was encrypted with (both LID or both PN, #2870). Derive
    // them from the creation/vote keys; when a side is me, try my LID and PN forms.
    const mePn = decodeX(me.id)
    const voteKey = voteMessage?.key
    const creationKey = pollCreationMessage?.key
    const voterRaw = voteKey?.fromMe ? undefined : (voteKey?.participant || voteKey?.remoteJid)
    const creatorRaw = (creationKey?.fromMe || pollKey.fromMe)
        ? undefined
        : (creationKey?.participant || pollKey.participant || pollKey.remoteJid)
    const meForms = [...new Set([meLid, mePn].filter(Boolean))]
    const creators = creatorRaw ? [decodeX(creatorRaw)] : meForms
    const voters = voterRaw ? [decodeX(voterRaw)] : meForms
    const candidates = []
    const seen = new Set()
    const addCandidate = (creator, voter) => {
        if (!creator || !voter) return
        const k = creator + '|' + voter
        if (!seen.has(k)) { seen.add(k); candidates.push([creator, voter]) }
    }
    for (const creator of creators) {
        for (const voter of voters) {
            // same addressing mode first
            if (creator.split('@')[1] === voter.split('@')[1]) addCandidate(creator, voter)
        }
    }
    for (const creator of creators) for (const voter of voters) addCandidate(creator, voter)
    addCandidate(meLid, pollKey.remoteJid)
    let lastError
    for (const [pollCreatorLid, voterLid] of candidates) {
        try {
            return decryptPollVote(
                {
                    encPayload: toBytes(pollUpdate.vote.encPayload, 'encPayload'),
                    encIv: toBytes(pollUpdate.vote.encIv, 'encIv')
                },
                {
                    pollEncKey: toBytes(pollEncKey, 'messageSecret'),
                    pollCreatorLid,
                    pollMsgId: pollKey.id,
                    voterLid
                },
                true
            )
        } catch (err) { lastError = err }
    }
    throw lastError
}

// Decrypt an event edit
function decryptEventEdit({ encPayload, encIv }, { eventCreatorJid, eventMsgId, eventEncKey, responderJid }) {
    const sign = Buffer.concat([
        toBinary(eventMsgId),
        toBinary(eventCreatorJid),
        toBinary(responderJid),
        toBinary('Event Edit'),
        new Uint8Array([1])
    ])

    const key0 = crypto_1.hmacSign(eventEncKey, new Uint8Array(32), 'sha256')
    const decKey = crypto_1.hmacSign(sign, key0, 'sha256')
    const decrypted = crypto_1.aesDecryptGCM(encPayload, decKey, encIv, null)

    return WAProto_1.proto.Message.decode(decrypted)

    function toBinary(txt) {
        return Buffer.from(txt)
    }
}

// Decrypt a secret-encrypted addon (event/poll edit, poll add-option).
function decryptSecretAddon({ encPayload, encIv }, { creatorJid, msgId, encKey, senderJid, label }) {
    const sign = Buffer.concat([
        Buffer.from(msgId),
        Buffer.from(creatorJid),
        Buffer.from(senderJid),
        Buffer.from(label),
        new Uint8Array([1])
    ])
    const key0 = crypto_1.hmacSign(toBytes(encKey, 'messageSecret'), new Uint8Array(32), 'sha256')
    const decKey = crypto_1.hmacSign(sign, key0, 'sha256')
    const payload = toBytes(encPayload, 'encPayload')
    const iv = toBytes(encIv, 'encIv')
    let lastErr
    for (const aad of [null, Buffer.from(`${msgId}\u0000${senderJid}`)]) {
        try {
            return WAProto_1.proto.Message.decode(crypto_1.aesDecryptGCM(payload, decKey, iv, aad))
        } catch (err) { lastErr = err }
    }
    throw lastErr
}
function decryptPollEdit(enc, { pollCreatorJid, pollMsgId, pollEncKey, editorJid }) {
    return decryptSecretAddon(enc, { creatorJid: pollCreatorJid, msgId: pollMsgId, encKey: pollEncKey, senderJid: editorJid, label: 'Poll Edit' })
}
function decryptPollAddOption(enc, { pollCreatorJid, pollMsgId, pollEncKey, senderJid }) {
    return decryptSecretAddon(enc, { creatorJid: pollCreatorJid, msgId: pollMsgId, encKey: pollEncKey, senderJid, label: 'Poll Add Option' })
}

// Decrypt an event response
function decryptEventResponse({ encPayload, encIv }, { eventCreatorJid, eventMsgId, eventEncKey, responderJid }) {
    const sign = Buffer.concat([
        toBinary(eventMsgId),
        toBinary(eventCreatorJid),
        toBinary(responderJid),
        toBinary('Event Response'),
        new Uint8Array([1])
    ])

    const key0 = crypto_1.hmacSign(eventEncKey, new Uint8Array(32), 'sha256')
    const decKey = crypto_1.hmacSign(sign, key0, 'sha256')
    const aad = toBinary(`${eventMsgId}\u0000${responderJid}`)
    const decrypted = crypto_1.aesDecryptGCM(encPayload, decKey, encIv, aad)

    return WAProto_1.proto.Message.EventResponseMessage.decode(decrypted)

    function toBinary(txt) {
        return Buffer.from(txt)
    }
}

// Decrypt an comment message
function decryptComment({ encPayload, encIv }, { commentCreatorJid, commentMsgId, commentEncKey, commentJid }) {
    const sign = Buffer.concat([
        toBinary(commentMsgId),
        toBinary(commentCreatorJid),
        toBinary(commentJid),
        toBinary('Enc Comment'),
        new Uint8Array([1])
    ])

    const key0 = crypto_1.hmacSign(commentEncKey, new Uint8Array(32), 'sha256')
    const decKey = crypto_1.hmacSign(sign, key0, 'sha256')
    const decrypted = crypto_1.aesDecryptGCM(encPayload, decKey, encIv, null)

    return WAProto_1.proto.Message.decode(decrypted)

    function toBinary(txt) {
        return Buffer.from(txt)
    }
}

function decryptReaction({ encPayload, encIv }, { reactionCreatorJid, reactionMsgId, reactionEncKey, reactionJid }) {
    const sign = Buffer.concat([
        toBinary(reactionMsgId),
        toBinary(reactionCreatorJid),
        toBinary(reactionJid),
        toBinary('Enc Reaction'),
        new Uint8Array([1])
    ])

    const key0 = crypto_1.hmacSign(reactionEncKey, new Uint8Array(32), 'sha256')
    const decKey = crypto_1.hmacSign(sign, key0, 'sha256')
    const decrypted = crypto_1.aesDecryptGCM(encPayload, decKey, encIv, null)

    return WAProto_1.proto.Message.ReactionMessage.decode(decrypted)

    function toBinary(txt) {
        return Buffer.from(txt)
    }
}

// The revoked message's key from our side. The revoke carries it from the revoker's side: an admin revoke names the
// original sender as participant, otherwise the revoker is the sender.
const getRevokedMessageKey = (revokeKey, targetKey, me) => {
    const sender = targetKey.participant
    if (sender && !WABinary_1.areJidsSameAccount(sender, revokeKey.participant || revokeKey.remoteJid)) {
        const isMe = WABinary_1.areJidsSameAccount(sender, me?.id) || (!!me?.lid && WABinary_1.areJidsSameAccount(sender, me.lid))
        return { remoteJid: revokeKey.remoteJid, id: targetKey.id, fromMe: isMe, participant: sender }
    }
    return { ...revokeKey, id: targetKey.id, fromThis: false, device: undefined, deviceId: undefined }
}

// Phone responses bypass normal protocol dispatch and can omit participantAlt.
// Use the original group and participant for both delivery paths. (#3213)
async function processMemberTag(message, ev, cache) {
    const protocol = messages_1.normalizeMessageContent(message.message)?.protocolMessage
    if (protocol?.type !== WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE || !protocol.memberLabel) {
        return
    }
    const { id, remoteJid, participant, participantAlt } = message.key
    if (!remoteJid || !WABinary_1.isJidGroup(remoteJid) || !participant) {
        return
    }
    const groupId = WABinary_1.jidNormalizedUser(remoteJid)
    // Empty or absent labels remove the tag.
    const label = protocol.memberLabel.label ?? ''
    const rawLabelTimestamp = Number(protocol.memberLabel.labelTimestamp) || undefined
    const emit = () => ev.emit('group.member-tag.update', {
        groupId,
        label,
        showAdminBadge: protocol.memberLabel.showAdminBadge,
        participant,
        participantAlt,
        // #3395: edit time in Unix seconds, to order live tags against
        // history snapshots (some senders stamp milliseconds)
        labelTimestamp: rawLabelTimestamp && rawLabelTimestamp > 1e12
            ? Math.floor(rawLabelTimestamp / 1000)
            : rawLabelTimestamp,
        messageTimestamp: Number(message.messageTimestamp)
    })
    if (!cache || !id) {
        emit()
        return
    }
    // The placeholder is consumed on first use. A later phone copy can name the
    // same participant by the other address, even with the same message ID.
    const scope = `member-tag:${groupId}:${id}`
    const primary = WABinary_1.jidNormalizedUser(participant)
    const alternate = WABinary_1.jidNormalizedUser(participantAlt ?? undefined)
    const addresses = [primary]
    if ((WABinary_1.isLidUser(primary) && WABinary_1.isPnUser(alternate)) || (WABinary_1.isPnUser(primary) && WABinary_1.isLidUser(alternate))) {
        addresses.push(alternate)
    }
    // Serialize both address orders, but keep the deduplication markers per participant.
    await memberTagLocks.mutex(scope, async () => {
        const keys = addresses.map(address => `${scope}:${address}`)
        const seen = await Promise.all(keys.map(key => cache.get(key)))
        if (!seen.some(Boolean)) {
            emit()
        }
        for (const [index, key] of keys.entries()) {
            if (!seen[index]) {
                await cache.set(key, true)
            }
        }
    })
}

const processMessageInner = async (message, { shouldProcessHistoryMsg, placeholderResendCache, rememberPhoneText, rememberPhoneImage, processedMessageCache, ev, creds, signalRepository, keyStore, logger, options, getMessage, messageSecurityStore, messageSecretStore, historyChunk, messageRetryManager, isBlockedNonAdminMessage }) => {
    markFromThis(message, creds.me)
    try {
        await messageSecurityStore?.rememberMessage(message, creds.me)
    } catch (err) {
        logger?.warn({ err }, 'failed to remember message origin')
    }
    messageSecretStore?.rememberMessages([message])
    const meId = creds.me.id
    const meLid = creds.me.lid
    const { accountSettings } = creds
    const lidToJid = async jid => {
        if (!WABinary_1.isLidUser(jid)) {
            return jid
        }

        const pnJid = await signalRepository?.lidMapping?.getPNForLID(jid)
        return pnJid ? WABinary_1.jidNormalizedUser(pnJid) : jid
    }
    const normalizeKeyJids = async key => {
        if (!key) {
            return key
        }

        const remoteJid = await lidToJid(key.remoteJid)
        const participant = await lidToJid(key.participant)
        const revokedBy = await lidToJid(key.revokedBy)

        return {
            ...key,
            remoteJid,
            ...(remoteJid !== key.remoteJid ? { remoteJidAlt: key.remoteJid } : {}),
            ...(key.participant ? { participant } : {}),
            ...(participant !== key.participant ? { participantAlt: key.participant } : {}),
            ...(key.revokedBy ? { revokedBy } : {})
        }
    }
    // #3030: parent lookup with the stored-secret fallback. `getMessage` stays first — it also returns the content polls
    // need for option names, and the full original message whose key carries the LID alts the fork's edit decryption relies on.
    const getStoredParentMessage = async (key) => {
        if (!messageSecretStore || !key?.id || !key.remoteJid) {
            return undefined
        }
        const stored = await messageSecretStore.get(key)
        if (stored?.messageSecret) {
            return { key, messageContextInfo: { messageSecret: stored.messageSecret } }
        }
        const alt = await getParentAltKey(key)
        if (!alt) {
            return undefined
        }
        const storedAlt = await messageSecretStore.get(alt)
        if (storedAlt?.messageSecret) {
            return { key: alt, messageContextInfo: { messageSecret: storedAlt.messageSecret } }
        }
        return undefined
    }
    const getParentMessage = async (key) => {
        const viaGetMessage = await getMessage?.(key)
        if (viaGetMessage) {
            return viaGetMessage
        }
        return getStoredParentMessage(key)
    }
    // LID/PN alternate of a message key (same lookup message-addon does upstream):
    // the participant in groups, the remoteJid in 1:1 chats.
    const getParentAltKey = async (key) => {
        const field = WABinary_1.isJidGroup(key.remoteJid) ? 'participant' : 'remoteJid'
        const jid = key[field]
        if (!jid) {
            return undefined
        }
        const plain = WABinary_1.jidNormalizedUser(jid)
        let alt
        try {
            alt = WABinary_1.isLidUser(plain)
                ? await signalRepository?.lidMapping?.getPNForLID(plain)
                : await signalRepository?.lidMapping?.getLIDForPN(plain)
        }
        catch {
            return undefined
        }
        return alt ? { ...key, [field]: WABinary_1.jidNormalizedUser(alt) } : undefined
    }
    // secret may sit on the WebMessageInfo, its message, or inside a wrapper
    const getParentSecret = (parent) => parent?.messageContextInfo?.messageSecret
        || parent?.message?.messageContextInfo?.messageSecret
        || messages_1.normalizeMessageContent(parent?.message)?.messageContextInfo?.messageSecret
    // creator/sender JID form pairs for enc addons. The target key is encoded from the sender's side, so in a DM without
    // participant the creator is whoever is not the sender (previously both collapsed to meLid).
    const encAddonPairs = (creationMsgKey) => {
        const forms = (jids) => [...new Set(jids.filter(Boolean).map(j => normalizeHostedJid(j)).filter(Boolean))]
        const senderForms = message.key.fromMe
            ? forms([meId, meLid])
            : forms([message.key.participantAlt, message.key.participant, message.key.remoteJidAlt, message.key.remoteJid])
        const creatorForms = creationMsgKey?.fromMe
            ? senderForms
            : creationMsgKey?.participant
                ? forms([creationMsgKey.participantAlt, creationMsgKey.participant])
                : message.key.fromMe
                    ? forms([message.key.remoteJidAlt, message.key.remoteJid])
                    : forms([meId, meLid])
        const pairs = []
        for (const creatorJid of creatorForms) {
            for (const senderJid of senderForms) {
                const pair = { creatorJid, senderJid }
                if (creatorJid.split('@')[1] === senderJid.split('@')[1]) pairs.unshift(pair)
                else pairs.push(pair)
            }
        }
        return pairs
    }
    const tryEncAddon = (creationMsgKey, decrypt) => {
        let lastErr
        for (const pair of encAddonPairs(creationMsgKey)) {
            try { return decrypt(pair) } catch (err) { lastErr = err }
        }
        throw lastErr || new Error('no JID candidates for enc addon')
    }
    const sourceMessageKey = message.key
    const chat = { id: WABinary_1.jidNormalizedUser(getChatId(sourceMessageKey)) }
    const isRealMsg = isRealMessage(message, meId, meLid)
    if (isRealMsg) {
        chat.messages = [{ message }]
        chat.conversationTimestamp = generics_1.toNumber(message.messageTimestamp)
        // only increment unread count if not CIPHERTEXT and from another person
        if (shouldIncrementChatUnread(message)) {
            chat.unreadCount = (chat.unreadCount || 0) + 1
        }
    }
    const content = messages_1.normalizeMessageContent(message.message)
    // Mirror WAWebEphemeralSyncResponse.syncEphemeralSetting for 1:1 chats:
    // propagate disappearing settings carried on incoming message contextInfo.
    if (isRealMsg && chat.id && !WABinary_1.isJidGroup(chat.id) && !WABinary_1.isJidBroadcast(chat.id) && !WABinary_1.isJidNewsletter(chat.id)) {
        const contentType = messages_1.getContentType(content)
        const msgContent = contentType ? content?.[contentType] : undefined
        const contextInfo = typeof msgContent === 'object' && msgContent !== null && 'contextInfo' in msgContent
            ? msgContent.contextInfo
            : undefined
        if (contextInfo) {
            // Use own-property checks so protobufjs prototype defaults (expiration: 0)
            // on plain replies without ephemeral fields do not emit a false update.
            const hasExpiration = Object.prototype.hasOwnProperty.call(contextInfo, 'expiration')
                && contextInfo.expiration !== undefined
                && contextInfo.expiration !== null
            const hasSettingTs = Object.prototype.hasOwnProperty.call(contextInfo, 'ephemeralSettingTimestamp')
                && contextInfo.ephemeralSettingTimestamp !== undefined
                && contextInfo.ephemeralSettingTimestamp !== null
            if ((hasExpiration && contextInfo.expiration > 0) || hasSettingTs) {
                chat.ephemeralExpiration = contextInfo.expiration || null
                if (hasSettingTs) {
                    chat.ephemeralSettingTimestamp = generics_1.toNumber(contextInfo.ephemeralSettingTimestamp)
                }
                if (Object.prototype.hasOwnProperty.call(contextInfo, 'disappearingMode') && contextInfo.disappearingMode) {
                    chat.disappearingMode = contextInfo.disappearingMode
                }
            }
        }
    }
    // unarchive chat if it's a real message, or someone reacted to our message
    // and we've the unarchive chats setting on
    if ((isRealMsg || content?.reactionMessage?.key?.fromMe)
        && accountSettings?.unarchiveChats) {
        chat.archived = false
        chat.readOnly = false
    }
    const rawProtocolMsg = message.message?.protocolMessage
    const protocolMsg = rawProtocolMsg?.key || rawProtocolMsg?.type != null
        ? rawProtocolMsg
        : content?.protocolMessage
    const secretEdit = message.message?.secretEncryptedMessage || content?.secretEncryptedMessage
    const isSecretMessageEdit = secretEdit?.secretEncType === 2 || secretEdit?.secretEncType === 'MESSAGE_EDIT'
    const isEdited = protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT
        || isSecretMessageEdit
        || (message.attrs?.edit === '1')
    // an unscheduled message is removed as a sender revoke (WAWebScheduledMsgUnscheduleHandler, #3165)
    const isDeleted = protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.REVOKE
        || protocolMsg?.type === WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE
        || message.attrs?.edit === '7'

    if (isDeleted) {
        const revokedKey = protocolMsg?.key
        if (revokedKey?.id) {
            // WhatsApp Web drops the secret of a revoked message (WAWebDBProcessRevokeMsgs)
            if (messageSecretStore) {
                void messageSecretStore.forget([getRevokedMessageKey(sourceMessageKey, revokedKey, creds.me)])
            }
            const key = await normalizeKeyJids({
                ...getRevokedMessageKey(sourceMessageKey, revokedKey, creds.me),
                revokedBy: sourceMessageKey.participant || (sourceMessageKey.fromMe ? meId : sourceMessageKey.remoteJid),
                revokedByFromMe: sourceMessageKey.fromMe
            })
            ev.emit('messages.delete', { keys: [key] })
        }
    }
    else if (isEdited) {
        const editedKey = secretEdit?.targetMessageKey || protocolMsg?.key
        if (!editedKey?.id) {
            logger?.warn({ messageKey: message.key }, 'message edit target key missing, cannot apply update')
        }
        else {
            // target key is from the editor's side; rebuild it from ours so a
            // DM edit does not point at our own LID as the chat
            const key = await normalizeKeyJids({
                remoteJid: sourceMessageKey.remoteJid,
                ...(WABinary_1.isJidGroup(sourceMessageKey.remoteJid)
                    ? { participant: editedKey.participant || sourceMessageKey.participant }
                    : {}),
                fromMe: !!sourceMessageKey.fromMe,
                // the edit envelope's device says who edited, not who authored
                // the original: never copy its fromThis onto the original key
                fromThis: false,
                id: editedKey.id
            })
            const editAuthorization = await messageSecurityStore?.checkEditAuthorization(
                editedKey.id,
                message,
                creds.me
            )
            if (editAuthorization === false) {
                ev.emit('messages.fake-chat', {
                    key,
                    editKey: message.key,
                    reason: 'edit-author-mismatch'
                })
            }
            else {
            let editedContent = protocolMsg?.editedMessage

            if (isSecretMessageEdit) {
                try {
                    message.key.remoteJidAlt = editedKey.remoteJid === message.key.remoteJid ? undefined : editedKey.remoteJid;
                    const originalMessage = await getMessage?.(editedKey) || await getMessage?.(key) || await getStoredParentMessage(editedKey) || await getStoredParentMessage(key)
                    if (!originalMessage) {
                        logger?.warn({ key }, 'message edit target not found, cannot decrypt update')
                    }
                    else {
                        editedContent = await messages_1.decryptEditMessageContent(message, originalMessage)
                        if (!editedContent) {
                            logger?.warn({ key }, 'message edit decryption did not produce message content')
                        }
                    }
                }
                catch (err) {
                    logger?.warn({ err, key }, 'failed to decrypt message edit')
                }
            }

            // #3398: caption-only edit must not replace original media
            if (editedContent && !isSecretMessageEdit) {
                try {
                    const stored = await getMessage?.(key) || await getStoredParentMessage(key)
                    const storedContent = stored?.message ? messages_1.normalizeMessageContent(stored.message) : undefined
                    if (storedContent) editedContent = require("./message-edit").mergeEditedContent(storedContent, messages_1.normalizeMessageContent(editedContent) || editedContent)
                } catch (_) {}
            }
            ev.emit('messages.update', [{
                key,
                update: {
                    status: 1,
                    ...(editedContent ? { message: editedContent } : {}),
                    messageEdit: {
                        ...message.message,
                        targetMessageKey: key,
                        encrypted: isSecretMessageEdit,
                        contentAvailable: Boolean(editedContent)
                    },
                    messageTimestamp: protocolMsg?.timestampMs
                        ? Math.floor(generics_1.toNumber(protocolMsg.timestampMs) / 1000)
                        : message.messageTimestamp
                }
            }])
            }
        }
    }
    else if (protocolMsg) {
        // self-only protocol messages: a forged one from another user could
        // inject app-state keys, poison LID mappings or fake a resend
        const SELF_ONLY_PROTOCOL_TYPES = new Set([
            WAProto_1.proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION,
            WAProto_1.proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE,
            WAProto_1.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE,
            WAProto_1.proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC
        ])
        if (SELF_ONLY_PROTOCOL_TYPES.has(protocolMsg.type) && !message.key.fromMe) {
            logger?.warn({ type: protocolMsg.type, key: message.key }, 'ignoring self-only protocol message not from me')
        }
        else switch (protocolMsg.type) {
            case WAProto_1.proto.Message.ProtocolMessage.Type.HISTORY_SYNC_NOTIFICATION:
                const histNotification = protocolMsg.historySyncNotification
                const process = shouldProcessHistoryMsg
                const isOnDemand =
                    histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.ON_DEMAND ||
                    histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
                const isConversationHistorySync =
                    histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.INITIAL_BOOTSTRAP ||
                    histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.RECENT ||
                    histNotification?.syncType === WAProto_1.proto.HistorySync.HistorySyncType.FULL
                // never log histNotification itself: it carries the
                // history-sync media key (and directPath/file hashes)
                logger?.info({
                    // only the chunk's metadata: the notification also holds its media key and sometimes the chunk itself
                    histNotification: {
                        syncType: histNotification?.syncType,
                        chunkOrder: histNotification?.chunkOrder,
                        progress: histNotification?.progress,
                        fileLength: histNotification?.fileLength,
                        peerDataRequestSessionId: histNotification?.peerDataRequestSessionId
                    },
                    process,
                    id: message.key.id,
                }, 'got history notification')
                if (process) {
                    const data = await readHistoryChunk(histNotification, options, ev, logger, undefined, historyChunk)
                    historyChunk?.assertActive()

                    if (data.lidPnMappings?.length) {
                        logger?.debug({ count: data.lidPnMappings.length }, 'processing LID-PN mappings from history sync')
                        await signalRepository?.lidMapping
                            ?.storeLIDPNMappings(data.lidPnMappings, { emit: false })
                            .catch(err => logger?.warn({ err }, 'failed to store LID-PN mappings from history sync'))
                    }

                    // patch auto-persist tcToken from history-sync chats for 463 prevention: merge with stored tokens (keep the newest per
                    // chat) and index under both PN and LID forms, like the privacy_token path
                    if (data.chats?.length) {
                        const incoming = {}
                        for (const c of data.chats) {
                            if (c?.tcToken && c?.id) {
                                const buf = Buffer.isBuffer(c.tcToken) ? c.tcToken : Buffer.from(c.tcToken)
                                if (!buf.length) continue
                                const ts = generics_1.toNumber(c.tcTokenTimestamp)
                                const entry = {
                                    token: buf,
                                    timestamp: ts > 0 ? String(Math.floor(ts)) : String(Math.floor(Date.now() / 1000)),
                                    ...(c.tcTokenSenderTimestamp ? { senderTimestamp: String(Math.floor(generics_1.toNumber(c.tcTokenSenderTimestamp))) } : {})
                                }
                                const ids = [normalizeHostedJid(c.id)]
                                try {
                                    const alt = WABinary_1.isLidUser(ids[0])
                                        ? await signalRepository?.lidMapping?.getPNForLID(ids[0])
                                        : await signalRepository?.lidMapping?.getLIDForPN(ids[0])
                                    if (alt) ids.push(normalizeHostedJid(alt))
                                } catch { }
                                for (const id of ids) {
                                    if (id && (!incoming[id] || +entry.timestamp >= +incoming[id].timestamp)) {
                                        incoming[id] = entry
                                    }
                                }
                            }
                        }
                        if (Object.keys(incoming).length) {
                            try {
                                const existing = await keyStore.get?.('tctoken', Object.keys(incoming)).catch(() => undefined)
                                const tctokenSet = {}
                                for (const [id, entry] of Object.entries(incoming)) {
                                    const oldTs = +existing?.[id]?.timestamp || 0
                                    if (!existing?.[id]?.token || +entry.timestamp >= oldTs) {
                                        tctokenSet[id] = entry
                                    }
                                }
                                if (Object.keys(tctokenSet).length) {
                                    historyChunk?.assertActive()
                                    await keyStore.set({ 'tctoken': tctokenSet })
                                    logger?.info({ count: Object.keys(tctokenSet).length }, '[wsapme] persisted tctoken(s) from history sync')
                                }
                            } catch (err) {
                                logger?.warn({ err: err?.message }, '[wsapme] failed to persist tctoken from history sync')
                            }
                        }
                    }

                    for (const historyMessage of data.messages || []) {
                        markFromThis(historyMessage, creds.me)
                    }
                    messageSecretStore?.rememberMessages(data.messages)

                    if (data.nctSalt?.length) {
                        logger?.info('nctSalt received from history sync')
                        ev.emit('creds.update', { nctSalt: data.nctSalt })
                    }
                    // decided together with the update below, so a chunk that failed or one processed
                    // at the same time can't take or repeat the flag
                    const isLatest = isOnDemand
                        ? undefined
                        : isConversationHistorySync && !creds.processedHistoryMessages?.length && !historyChunk?.hasReported()
                    // #3604: with a kept chunk, processedHistoryMessages is only
                    // written when the chunk is finished (receipt sent)
                    if (isConversationHistorySync && !historyChunk) {
                        ev.emit('creds.update', {
                            processedHistoryMessages: [
                                ...(creds.processedHistoryMessages || []),
                                { key: message.key, messageTimestamp: message.messageTimestamp }
                            ]
                        })
                    }
                    historyChunk?.assertActive()
                    // #3395: member tags embedded in history conversations;
                    // no messageTimestamp, labelTimestamp orders them
                    for (const chat of data.chats || []) {
                        if (!chat?.id || !WABinary_1.isJidGroup(chat.id) || !Array.isArray(chat.participant)) {
                            continue
                        }
                        for (const entry of chat.participant) {
                            if (!entry?.userJid || !entry.memberLabel) {
                                continue
                            }
                            const rawTs = Number(entry.memberLabel.labelTimestamp) || undefined
                            ev.emit('group.member-tag.update', {
                                groupId: WABinary_1.jidNormalizedUser(chat.id),
                                participant: entry.userJid,
                                label: entry.memberLabel.label ?? '',
                                showAdminBadge: !!entry.memberLabel.showAdminBadge,
                                labelTimestamp: rawTs && rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs
                            })
                        }
                    }
                    historyChunk?.assertActive()
                    ev.emit('messaging-history.set', {
                        ...data,
                        isLatest,
                        peerDataRequestSessionId: histNotification.peerDataRequestSessionId
                    })
                    historyChunk?.onReported(isConversationHistorySync)
                    // #3524: settings that waited for these chats go out now
                    getFirstSync(ev)?.addChats(data.chats)
                }
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_SHARE:
                const keys = protocolMsg.appStateSyncKeyShare?.keys
                if (keys?.length) {
                    const newKeys = []
                    await keyStore.transaction(async () => {
                        for (const { keyData, keyId } of keys) {
                            const strKeyId = Buffer.from(keyId.keyId).toString('base64')
                            // sent without data for a key we asked for that the phone doesn't have (#3289)
                            if (!keyData?.keyData?.length) {
                                logger?.info({ keyId: strKeyId }, 'phone does not have the app state sync key')
                                continue
                            }
                            newKeys.push(strKeyId)
                            const reused = await chat_utils_1.storeAppStateSyncKey(keyStore, strKeyId, keyData)
                            if (reused) logger?.warn({ strKeyId }, 'app-state sync key id reused with different key data, kept earlier version')
                        }
                        logger?.info({ newKeys }, 'injecting new app state sync keys')
                    }, meId)
                    if (newKeys.length) {
                        // also sent when the key in use stays (an old key re-shared on request must
                        // not replace it): it makes collections that waited for a key sync again
                        ev.emit('creds.update', { myAppStateKeyId: chat_utils_1.newestAppStateSyncKeyId(creds.myAppStateKeyId, newKeys) })
                    }
                }
                else {
                    logger?.info({ protocolMsg }, 'recv app state sync with 0 keys')
                }
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING:
                Object.assign(chat, {
                    ephemeralSettingTimestamp: generics_1.toNumber(message.messageTimestamp),
                    ephemeralExpiration: protocolMsg.ephemeralExpiration || null
                })
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.EPHEMERAL_SYNC_RESPONSE:
                // WAWebEphemeralSyncResponse only applies ESR to 1:1 chats, not groups.
                if (chat.id && !WABinary_1.isJidGroup(chat.id)) {
                    Object.assign(chat, {
                        ephemeralSettingTimestamp: generics_1.toNumber(protocolMsg.ephemeralSettingTimestamp || message.messageTimestamp),
                        ephemeralExpiration: protocolMsg.ephemeralExpiration || null,
                        ...(protocolMsg.disappearingMode ? { disappearingMode: protocolMsg.disappearingMode } : {})
                    })
                }
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_RESPONSE_MESSAGE:
                const response = protocolMsg.peerDataOperationRequestResponseMessage
                if (response) {
                    const peerDataOperationResult = response.peerDataOperationResult || []
                    // UPLOAD_STICKER answer: fresh stickerMessage per re-uploaded sticker
                    const reuploadedStickers = stickers_1.parseStickerReuploadResults(peerDataOperationResult)
                    if (reuploadedStickers.length) {
                        ev.emit('stickers.reupload', { stanzaId: response.stanzaId, stickers: reuploadedStickers })
                    }
                    for (const result of peerDataOperationResult) {
                        const retryResponse = result?.placeholderMessageResendResponse
                        //eslint-disable-next-line max-depth
                        if (!retryResponse?.webMessageInfoBytes) {
                            continue
                        }

                        //eslint-disable-next-line max-depth
                        try {
                            const webMessageInfo = WAProto_1.proto.WebMessageInfo.decode(retryResponse.webMessageInfoBytes)
                            const msgId = webMessageInfo.key?.id
                            // F5/#3686: same full-identity key requestPlaceholderResend claimed; the old bare-msgId lookup never
                            // matched it, so the claim leaked and a duplicate PDO answer re-emitted the message.
                            let cacheKey = stringifyMessageIdentity(webMessageInfo.key)
                            let cachedData = msgId ? await placeholderResendCache?.get(cacheKey) : undefined
                            const isDone = (value) => value === 'done' || !!(value && typeof value === 'object' && value.done)
                            // a second PDO answer for the same message is a duplicate
                            if (isDone(cachedData)) continue
                            const aliasKey = messageIdentityWithoutAuthor(webMessageInfo.key)
                            const phoneParticipantEarly = webMessageInfo.key?.participant || webMessageInfo.participant
                            // #3691: the answer may name the chat/author by the other
                            // address (claim under LID, answer under PN): match a waiting
                            // claim by the request it answers (stanzaId), else by alt
                            // addresses, through the ID index. A consumed marker keeps
                            // its key/requestId so a duplicate in either form is dropped.
                            if (msgId && cachedData === undefined && placeholderResendCache) {
                                const byId = await placeholderResendCache.get(messageIdentityById(webMessageInfo.key))
                                const byAlias = await placeholderResendCache.get(aliasKey)
                                const candidates = [...new Set([
                                    ...(Array.isArray(byId) ? byId : []),
                                    ...(Array.isArray(byAlias) ? byAlias : [])
                                ])]
                                const answerKey = { ...webMessageInfo.key, participant: phoneParticipantEarly }
                                let matched
                                for (const candidate of candidates) {
                                    const value = await placeholderResendCache.get(candidate)
                                    if (!value || typeof value !== 'object' || !value.key) continue
                                    if (response.stanzaId && value.requestId === response.stanzaId) { matched = { candidate, value }; break }
                                    if (!matched && isSameMessageIdentity(value.key, answerKey) === true) matched = { candidate, value }
                                }
                                if (matched) {
                                    if (isDone(matched.value)) continue
                                    cacheKey = matched.candidate
                                    cachedData = matched.value
                                }
                            }
                            // The phone's answer can omit the participant: use the author-less
                            // index only when exactly one request waits under it, so two authors
                            // sharing an ID in one chat never swap metadata. A 'done' marker
                            // under the alias is a duplicate answer without participant.
                            if (msgId && cachedData === undefined && !webMessageInfo.key?.participant) {
                                const candidates = await placeholderResendCache?.get(aliasKey)
                                if (candidates === 'done') continue
                                if (Array.isArray(candidates) && candidates.length === 1) {
                                    cacheKey = candidates[0]
                                    cachedData = await placeholderResendCache?.get(cacheKey)
                                    if (isDone(cachedData)) continue
                                }
                                else if (Array.isArray(candidates) && candidates.length > 1) {
                                    logger?.warn({ msgId }, 'placeholder resend answer without participant matches several requests, ignoring cached metadata')
                                }
                            }
                            //eslint-disable-next-line max-depth
                            if (msgId) {
                                await placeholderResendCache?.del(cacheKey)
                                const candidates = await placeholderResendCache?.get(aliasKey)
                                if (Array.isArray(candidates)) {
                                    const rest = candidates.filter(candidate => candidate !== cacheKey)
                                    if (rest.length) await placeholderResendCache?.set(aliasKey, rest)
                                    else await placeholderResendCache?.del(aliasKey)
                                }
                            }

                            let finalMsg = webMessageInfo
                            //eslint-disable-next-line max-depth
                            // metadata cached for another identity (old key format, shared
                            // cache) is not this message's, however the ID matches
                            if (cachedData && typeof cachedData === 'object' && cachedData.key
                                && stringifyMessageIdentity(cachedData.key) === cacheKey) {
                                // keep the addressing the request was made
                                // with (LID alts the phone may omit)
                                finalMsg.key = { ...webMessageInfo.key, ...cachedData.key }
                            }
                            cleanMessage(finalMsg, meId, creds.me?.lid || '')
                            markFromThis(finalMsg, creds.me)

                            logger?.debug({ msgId, requestId: response.stanzaId }, 'received placeholder resend')

                            // #3259: phone resends skip the receive handler, same check here;
                            // the phone may know the sender by the ID the saved key lacks
                            const phoneParticipant = webMessageInfo.key?.participant || webMessageInfo.participant
                            if (await isBlockedNonAdminMessage?.({
                                ...finalMsg,
                                key: {
                                    ...finalMsg.key,
                                    participant: finalMsg.key.participant || phoneParticipant,
                                    participantAlt: finalMsg.key.participantAlt || phoneParticipant || undefined
                                }
                            })) {
                                logger?.debug({ key: finalMsg.key }, 'dropped resent non-admin message in admin-only group')
                                if (msgId) {
                                    await placeholderResendCache?.set(cacheKey, { done: true, key: finalMsg.key, requestId: response.stanzaId }, 3600)
                                    if (!(await placeholderResendCache?.get(aliasKey))) await placeholderResendCache?.set(aliasKey, 'done', 3600)
                                }
                                continue
                            }

                            messageSecretStore?.rememberMessages([finalMsg])

                            ev.emit('messages.upsert', {
                                messages: [finalMsg],
                                type: 'notify',
                                requestId: response.stanzaId
                            })
                            if (response.stanzaId) { rememberPhoneText?.(finalMsg); rememberPhoneImage?.(finalMsg) }

                            await processMemberTag(finalMsg, ev, processedMessageCache)
                            // consumed: keep a marker so a duplicate answer
                            // is dropped above instead of re-emitted
                            if (msgId) {
                                await placeholderResendCache?.set(cacheKey, { done: true, key: finalMsg.key, requestId: response.stanzaId }, 3600)
                                if (!(await placeholderResendCache?.get(aliasKey))) await placeholderResendCache?.set(aliasKey, 'done', 3600)
                            }
                        } catch (err) {
                            logger?.warn({ err, stanzaId: response.stanzaId }, 'failed to decode placeholder resend response')
                        }
                    }
                }
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.LID_MIGRATION_MAPPING_SYNC:
                const encodedPayload = protocolMsg.lidMigrationMappingSyncMessage?.encodedMappingPayload
                if (!encodedPayload?.length) {
                    logger?.warn('lid migration sync without payload, ignoring')
                    break
                }
                const { pnToLidMappings, chatDbMigrationTimestamp } = WAProto_1.proto.LIDMigrationMappingSyncPayload.decode(encodedPayload)

                logger?.debug({ pnToLidMappings, chatDbMigrationTimestamp }, 'got lid mappings and chat db migration timestamp')

                const pairs = []

                for (const { pn, latestLid, assignedLid } of pnToLidMappings) {
                    const lid = latestLid || assignedLid
                    pairs.push({ lid: `${lid}@lid`, pn: `${pn}@s.whatsapp.net` })
                }

                await signalRepository?.lidMapping?.storeLIDPNMappings(pairs)
                if (pairs.length) {
                    for (const { pn, lid } of pairs) {
                        await signalRepository?.migrateSession?.(pn, lid)
                    }
                }
                break
            case WAProto_1.proto.Message.ProtocolMessage.Type.LIMIT_SHARING: {
                const limitSharingUpdate = {
                    id: message.key.remoteJid,
                    author: message.key.fromMe ? WABinary_1.jidNormalizedUser(meId) : (message.key.participant || message.key.remoteJid),
                    action: `${protocolMsg.limitSharing?.sharingLimited ? 'on' : 'off'}`,
                    enabled: !!protocolMsg.limitSharing?.sharingLimited,
                    trigger: protocolMsg.limitSharing?.trigger,
                    update_time: protocolMsg.limitSharing?.limitSharingSettingTimestamp
                }
                ev.emit('limit-sharing.update', limitSharingUpdate)
                ev.emit('advanced-chat-privacy.update', limitSharingUpdate)
                break
            }
            case WAProto_1.proto.Message.ProtocolMessage.Type.ACP2_SETTING: {
                // Restricted chat (ACP2, successor of Advanced Chat Privacy).
                const acp2Update = {
                    id: message.key.remoteJid,
                    author: message.key.participant || message.key.remoteJid,
                    action: `${protocolMsg.acp2Setting?.enabled ? 'on' : 'off'}`,
                    enabled: !!protocolMsg.acp2Setting?.enabled,
                    trigger: protocolMsg.acp2Setting?.trigger,
                    update_time: protocolMsg.acp2Setting?.settingTimestamp,
                    acp2: true
                }
                ev.emit('acp2.update', acp2Update)
                ev.emit('advanced-chat-privacy.update', acp2Update)
                break
            }
            case WAProto_1.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING: {
                // null = ineligible chat (newsletter/status/broadcast),
                // malformed setting, or stamped >5min in the future
                const chatThemeChange = getChatTheme().getChatThemeChange(message, { meId })
                if (chatThemeChange) {
                    ev.emit('chat-theme.update', chatThemeChange)
                }
                else {
                    logger?.debug({ key: message.key }, 'ignoring inapplicable chat theme change')
                }
                break
            }
            case WAProto_1.proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE:
                await processMemberTag(message, ev, processedMessageCache)
                break
        }
    }
    else if (content?.reactionMessage) {
        const reaction = {
            ...content.reactionMessage,
            key: message.key,
        }
        ev.emit('messages.reaction', [{
            reaction,
            key: content.reactionMessage?.key
        }])
    }
    else if (message.messageStubType) {
        const jid = message.key?.remoteJid
        // let actor = whatsappID (message.participant)
        let participants
        const emitParticipantsUpdate = (action) => (ev.emit('group-participants.update', {
            id: jid,
            author: message.key.participant,
            authorPn: message.key.participantAlt,
            participants,
            action
        }))
        const emitGroupUpdate = (update) => {
            ev.emit('groups.update', [{ id: jid, ...update, author: message.key.participant ?? undefined, authorPn: message.key.participantAlt }])
        }
        const emitGroupRequestJoin = (participant, action, method) => {
            ev.emit('group.join-request', {
                id: jid,
                author: message.key.participant,
                authorPn: message.key.participantAlt,
                authorUsername: message.key.participantUsername,
                participant: participant.lid,
                participantPn: participant.pn,
                // #3395
                participantUsername: participant.username,
                parentGroupJid: participant.parentGroupJid,
                suppressSystemMessage: participant.suppressSystemMessage,
                action,
                method: method
            })
        }
        const parseStubParticipants = () => (message.messageStubParameters || []).flatMap(a => {
            try { return [JSON.parse(a)] } catch { return [] }
        })
        const participantsIncludesMe = () => participants?.find(participant =>
            !participant?.joinRequestPending &&
            [participant?.id, participant?.phoneNumber, participant?.lid].some(jid =>
                WABinary_1.areJidsSameAccount(meId, jid) || (!!meLid && WABinary_1.areJidsSameAccount(meLid, jid))))
        switch (message.messageStubType) {
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER:
                participants = parseStubParticipants()
                emitParticipantsUpdate('modify')
                break
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_LEAVE:
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_REMOVE:
                participants = parseStubParticipants()
                emitParticipantsUpdate('remove')
                // mark the chat read only if you left the group
                if (participantsIncludesMe()) {
                    chat.readOnly = true
                }
                break
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_ADD:
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_INVITE:
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_ADD_REQUEST_JOIN:
                participants = parseStubParticipants()
                if (participantsIncludesMe()) {
                    chat.readOnly = false
                }
                emitParticipantsUpdate('add')
                break
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_DEMOTE:
            case Types_1.WAMessageStubType.COMMUNITY_PARTICIPANT_DEMOTE:
                participants = parseStubParticipants()
                emitParticipantsUpdate('demote')
                break
            case Types_1.WAMessageStubType.GROUP_PARTICIPANT_PROMOTE:
            case Types_1.WAMessageStubType.COMMUNITY_PARTICIPANT_PROMOTE:
                participants = parseStubParticipants()
                emitParticipantsUpdate('promote')
                break
            case Types_1.WAMessageStubType.GROUP_CHANGE_ANNOUNCE:
                const announceValue = message.messageStubParameters?.[0]
                emitGroupUpdate({ announce: announceValue === 'true' || announceValue === 'on' })
                break
            case Types_1.WAMessageStubType.GROUP_CHANGE_RESTRICT:
                const restrictValue = message.messageStubParameters?.[0]
                emitGroupUpdate({ restrict: restrictValue === 'true' || restrictValue === 'on' })
                break
            case Types_1.WAMessageStubType.GROUP_CHANGE_SUBJECT:
                const name = message.messageStubParameters?.[0]
                chat.name = name
                emitGroupUpdate({ subject: name })
                break
            case Types_1.WAMessageStubType.GROUP_CHANGE_DESCRIPTION:
                const description = message.messageStubParameters?.[0]
                chat.description = description
                emitGroupUpdate({ desc: description })
                break
            case Types_1.WAMessageStubType.GROUP_CHANGE_INVITE_LINK:
                const code = message.messageStubParameters?.[0]
                emitGroupUpdate({ inviteCode: code })
                break
            case Types_1.WAMessageStubType.GROUP_MEMBER_ADD_MODE:
                const memberAddValue = message.messageStubParameters?.[0]
                emitGroupUpdate({ memberAddMode: memberAddValue === 'all_member_add' })
                break
            case Types_1.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE:
                const approvalMode = message.messageStubParameters?.[0]
                emitGroupUpdate({ joinApprovalMode: approvalMode === 'on' })
                break
            case Types_1.WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD:
                let participant
                try { participant = JSON.parse(message.messageStubParameters?.[0]) } catch { participant = {} }
                const action = message.messageStubParameters?.[1]
                const method = message.messageStubParameters?.[2]
                emitGroupRequestJoin(participant, action, method)
                break
        }
    }
    else if (content?.pollUpdateMessage) {
    const pollUpdate = content.pollUpdateMessage;
    const creationMsgKey = {
        ...pollUpdate.pollCreationMessageKey, 
        remoteJidAlt: message?.key?.remoteJid 
    };
     
    let pollMsg = typeof getMessage === 'function' ? await getMessage(creationMsgKey) : undefined;
    if (!pollMsg && typeof getMessage === 'function') {
        // LID/PN alt: the vote's creation key may carry the LID while the store saved the poll under the PN (or vice versa) —
        // without this the vote falls through to the stored-secret branch and the option names stay raw hashes.
        const altKey = await getParentAltKey(creationMsgKey)
        if (altKey) pollMsg = await getMessage(altKey)
    }
    if (!pollMsg && messageRetryManager) {
        // The fork's own retry cache holds every sent message (enableRecentMessageCache is on by default) — the poll creation
        // message is there even when the bot's store doesn't have it, so the vote resolves to option names instead of raw hashes.
        for (const to of [creationMsgKey.remoteJidAlt, creationMsgKey.remoteJid]) {
            if (!to) continue
            const cached = messageRetryManager.getRecentMessage(to, creationMsgKey.id)
            const content = cached?.message
            const pollContent = content?.pollCreationMessage || content?.pollCreationMessageV2 || content?.pollCreationMessageV3 || content?.pollCreationMessageV5 || content?.pollCreationMessageV6
            const secret = content?.messageContextInfo?.messageSecret || pollContent?.messageContextInfo?.messageSecret
            if (pollContent?.options?.length && secret) {
                pollMsg = { key: creationMsgKey, message: content, messageContextInfo: content.messageContextInfo }
                break
            }
        }
    }
    
    if (pollMsg) {
        try {
  
            const voteMsg = decryptPollVoteMessage(pollMsg, message, creds.me);
            // دعم جميع إصدارات الـ Poll للاستخراج الصحيح للخيار
            const normalizedPollMsg = messages_1.normalizeMessageContent(pollMsg.message)
            const pollContent = normalizedPollMsg?.pollCreationMessage ||
                                normalizedPollMsg?.pollCreationMessageV2 ||
                                normalizedPollMsg?.pollCreationMessageV3 ||
                                normalizedPollMsg?.pollCreationMessageV5 ||
                                normalizedPollMsg?.pollCreationMessageV6;
                                
            const choices = pollContent?.options?.map(o => o.optionName) || [];
            const selected = voteMsg.selectedOptions.map(hash =>  choices.find(option => crypto_1.createHash(option, hash)))
            
            ev.emit('messages.update', [
                {
                    key: creationMsgKey,
                    update: {
                        status: 6,
                        pollUpdates: [
                            {
                                pollUpdateMessageKey: message.key,
                                vote: {
                                    selectedOptions: selected // إرسال النصوص الأصلية أو الـ Hashes الصحيحة حسب نظام البلاغ عندك
                                },
                                senderTimestampMs: generics_1.toNumber(pollUpdate.senderTimestampMs)
                            }
                        ]
                    }
                }
            ]);
        }
        catch (err) {
            logger?.warn({ err: err.message, creationMsgKey }, 'failed to decrypt poll vote');
        }
    }
    else {
        // #3030: no getMessage hit — a stored secret still decrypts the vote.
        const storedParent = await getStoredParentMessage(creationMsgKey)
        const storedSecret = storedParent?.messageContextInfo?.messageSecret
        if (storedSecret) {
            try {
                const decodeX = (jid) => {
                    if (!jid || typeof jid !== 'string') return jid
                    if (!jid.includes('@')) return jid
                    const [id, server] = jid.split('@')
                    const userAgent = id.split(':')[0]
                    const user = userAgent.split('_')[0]
                    return `${user}@${server}`
                }
                const voteMsg = decryptPollVoteMessage(
                    { key: creationMsgKey, message: { messageContextInfo: { messageSecret: storedSecret } } },
                    message,
                    creds.me
                )
                ev.emit('messages.update', [
                    {
                        key: creationMsgKey,
                        update: {
                            status: 6,
                            pollUpdates: [
                                {
                                    pollUpdateMessageKey: message.key,
                                    vote: {
                                        selectedOptions: [...voteMsg.selectedOptions]
                                    },
                                    senderTimestampMs: generics_1.toNumber(pollUpdate.senderTimestampMs)
                                }
                            ]
                        }
                    }
                ])
            }
            catch (err) {
                logger?.warn({ err: err.message, creationMsgKey }, 'failed to decrypt poll vote with stored secret')
            }
        }
        else {
            logger?.warn(
                { creationMsgKey, hasGetMessage: typeof getMessage === 'function' },
                'poll creation message not found, cannot decrypt update'
            )
        }
    }
}
    else if (content?.secretEncryptedMessage) {
        const encAddon = content.secretEncryptedMessage
        const creationMsgKey = encAddon.targetMessageKey
        // numeric on the wire, but a stored/replayed message may carry the name
        const secretEncType = typeof encAddon.secretEncType === 'string'
            ? encAddon.secretEncType
            : WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType[encAddon.secretEncType] ?? encAddon.secretEncType
        const addonLabels = { EVENT_EDIT: 'Event Edit', POLL_EDIT: 'Poll Edit', POLL_ADD_OPTION: 'Poll Add Option' }
        const label = addonLabels[secretEncType]
        if (!label || !creationMsgKey?.id) {
            logger?.warn({ creationMsgKey, secretEncType }, 'unknown secret addon type, ignoring')
        }
        else {

            // The target key is encoded from the addon sender's side. When someone adds an option to OUR poll, it reads { remoteJid:
            // <our LID>, fromMe: false } — the chat is us, not the conversation — so neither getMessage nor the secret store (keyed by…
            const targetAuthor = creationMsgKey.participant || creationMsgKey.remoteJid
            const creatorIsMe = !creationMsgKey.fromMe && targetAuthor
                && (WABinary_1.areJidsSameAccount(targetAuthor, meId)
                    || (!!meLid && WABinary_1.areJidsSameAccount(targetAuthor, meLid)))
            const flippedKey = creatorIsMe
                ? {
                    remoteJid: message.key.remoteJid,
                    ...(message.key.remoteJidAlt ? { remoteJidAlt: message.key.remoteJidAlt } : {}),
                    ...(WABinary_1.isJidGroup(message.key.remoteJid) ? { participant: WABinary_1.jidNormalizedUser(meId) } : {}),
                    fromMe: true,
                    id: creationMsgKey.id
                }
                : undefined
            // we need to fetch the creation message to get the enc key (messageSecret);
            // a parent without the secret does not stop the search
            const parentCandidates = [flippedKey, creationMsgKey]
            for (const candidate of [...parentCandidates]) {
                if (!candidate) continue
                const alt = await getParentAltKey(candidate).catch(() => undefined)
                if (alt) parentCandidates.push(alt)
                if (candidate.remoteJidAlt) {
                    parentCandidates.push({ ...candidate, remoteJid: candidate.remoteJidAlt, remoteJidAlt: candidate.remoteJid })
                }
            }
            let parentMsg
            let encKey
            const seenCandidates = new Set()
            for (const candidate of parentCandidates) {
                if (!candidate) continue
                const dedupe = JSON.stringify(candidate)
                if (seenCandidates.has(dedupe)) continue
                seenCandidates.add(dedupe)
                const found = await getParentMessage(candidate).catch(() => undefined)
                if (!found) continue
                parentMsg = parentMsg || found
                const foundContent = messages_1.normalizeMessageContent(found.message)
                encKey = found.message?.messageContextInfo?.messageSecret
                    || found.messageContextInfo?.messageSecret
                    || foundContent?.messageContextInfo?.messageSecret
                if (encKey) {
                    parentMsg = found
                    break
                }
            }
            if (!parentMsg) {
                logger?.warn({ creationMsgKey, secretEncType }, 'creation message not found, cannot decrypt secret addon')
            }
            else {
                try {
                    if (!encKey) {
                        logger?.warn({ creationMsgKey, secretEncType }, 'secret addon: missing messageSecret for decryption')
                    }
                    else {
                        // JID forms (LID/PN) of an author; the derivation must use the exact forms the sender encrypted with, so try every pair,
                        // same addressing mode first.
                        const authorForms = async (key) => {
                            const raw = key?.fromMe
                                ? [meId, meLid]
                                : [key?.participantAlt, key?.participant,
                                    ...(key?.participant ? [] : [key?.remoteJidAlt, key?.remoteJid])]
                            const forms = []
                            const add = (jid) => {
                                const norm = jid && WABinary_1.jidNormalizedUser(jid)
                                if (norm && !forms.includes(norm)) forms.push(norm)
                            }
                            raw.forEach(add)
                            for (const form of [...forms]) {
                                try {
                                    add(WABinary_1.isLidUser(form)
                                        ? await signalRepository?.lidMapping?.getPNForLID(form)
                                        : await signalRepository?.lidMapping?.getLIDForPN(form))
                                } catch { }
                            }
                            return forms
                        }
                        const senderForms = await authorForms(message.key)
                        // targetMessageKey is encoded from the addon sender's side:
                        // fromMe there means the sender also created the original.
                        let creatorForms = creationMsgKey.fromMe
                            ? senderForms
                            : await authorForms(creationMsgKey)
                        if (parentMsg.key) {
                            for (const form of await authorForms(parentMsg.key)) {
                                if (!creatorForms.includes(form)) creatorForms.push(form)
                            }
                        }
                        const pairs = []
                        for (const creatorJid of creatorForms) {
                            for (const senderJid of senderForms) {
                                const pair = { creatorJid, senderJid }
                                if (creatorJid.split('@')[1] === senderJid.split('@')[1]) pairs.unshift(pair)
                                else pairs.push(pair)
                            }
                        }
                        let decoded
                        let lastErr
                        for (const pair of pairs) {
                            try {
                                decoded = decryptSecretAddon(encAddon, {
                                    ...pair, msgId: creationMsgKey.id, encKey, label
                                })
                                break
                            } catch (err) { lastErr = err }
                        }
                        if (!decoded) throw lastErr || new Error('no JID candidates for secret addon')

                        if (secretEncType === 'POLL_ADD_OPTION') {
                            const pollAddOption = decoded.pollAddOptionMessage
                            const optionKeyId = pollAddOption?.pollCreationMessageKey?.id
                            const parentPollContent = messages_1.normalizeMessageContent(parentMsg.message)
                            const parentPoll = parentPollContent?.pollCreationMessage || parentPollContent?.pollCreationMessageV2
                                || parentPollContent?.pollCreationMessageV3 || parentPollContent?.pollCreationMessageV5
                                || parentPollContent?.pollCreationMessageV6
                            if (parentPoll && parentPoll.allowAddOption !== true) {
                                logger?.warn({ creationMsgKey }, 'poll add-option on a poll that does not allow it, ignoring')
                            }
                            else if (!pollAddOption?.addOption?.optionName || (optionKeyId && optionKeyId !== creationMsgKey.id)) {
                                logger?.warn({ creationMsgKey }, 'decrypted poll add-option carries no valid option')
                            }
                            else {
                                ev.emit('messages.update', [{
                                    key: await normalizeKeyJids({ ...(flippedKey || creationMsgKey) }),
                                    update: {
                                        pollAddOption: {
                                            ...pollAddOption,
                                            pollAddOptionMessageKey: message.key,
                                            senderTimestampMs: generics_1.toNumber(message.messageTimestamp) * 1000
                                        }
                                    }
                                }])
                            }
                        }
                        else {
                            // EVENT_EDIT / POLL_EDIT: plaintext is a protocolMessage edit
                            const decodedContent = messages_1.normalizeMessageContent(decoded)
                            const protocolMsg = decodedContent?.protocolMessage
                            if (!protocolMsg?.editedMessage) {
                                logger?.warn({ creationMsgKey, secretEncType }, 'decrypted edit carries no edited message')
                            }
                            else {
                                const editAuthorization = await messageSecurityStore?.checkEditAuthorization(
                                    creationMsgKey.id, message, creds.me
                                )
                                if (editAuthorization === false) {
                                    ev.emit('messages.fake-chat', {
                                        key: await normalizeKeyJids({ ...(flippedKey || creationMsgKey) }),
                                        editKey: message.key,
                                        reason: 'edit-author-mismatch'
                                    })
                                }
                                else ev.emit('messages.update', [{
                                    key: { ...message.key, id: protocolMsg.key?.id || creationMsgKey.id, fromThis: false, device: undefined, deviceId: undefined },
                                    update: {
                                        status: 7,
                                        message: {
                                            messageContextInfo: decoded.messageContextInfo,
                                            editedMessage: { message: protocolMsg.editedMessage }
                                        },
                                        ...(secretEncType === 'POLL_EDIT' ? {
                                            pollEdit: {
                                                targetMessageKey: await normalizeKeyJids({ ...creationMsgKey }),
                                                encrypted: true,
                                                contentAvailable: true
                                            }
                                        } : {}),
                                        messageTimestamp: protocolMsg.timestampMs
                                            ? Math.floor(generics_1.toNumber(protocolMsg.timestampMs) / 1000)
                                            : message.messageTimestamp
                                    }
                                }])
                            }
                        }
                    }
                }
                catch (err) {
                    logger?.warn({ err, creationMsgKey, secretEncType }, 'failed to decrypt secret addon')
                }
            }
        }
    }
    else if (content?.encEventResponseMessage) {
        const encEventResponse = content.encEventResponseMessage
        const creationMsgKey = encEventResponse.eventCreationMessageKey

        // we need to fetch the event creation message to get the event enc key
        const eventMsg = await getParentMessage(creationMsgKey)
        if (eventMsg) {
            try {
                const eventEncKey = getParentSecret(eventMsg)

                if (!eventEncKey) {
                    logger?.warn({ encEventResponse, creationMsgKey }, 'event response: missing messageSecret for decryption')
                } else {
                    const responseMsg = tryEncAddon(creationMsgKey, ({ creatorJid, senderJid }) =>
                        decryptEventResponse(encEventResponse, {
                            eventEncKey,
                            eventCreatorJid: creatorJid,
                            eventMsgId: creationMsgKey.id,
                            responderJid: senderJid
                        }))

                    const eventResponse = {
                        eventResponseMessageKey: message.key,
                        senderTimestampMs: responseMsg.timestampMs,
                        response: responseMsg
                    }

                    ev.emit('messages.update', [
                        {
                            key: creationMsgKey,
                            update: {
                                status: 7,
                                eventResponses: [eventResponse]
                            }
                        }
                    ])
                }
            }
            catch (err) {
                logger?.warn({ err, creationMsgKey, encEventResponse }, 'failed to decrypt event response')
            }
        }
        else {
            logger?.warn({ encEventResponse, creationMsgKey }, 'event creation message not found, cannot decrypt update')
        }
    }
    else if (content?.encCommentMessage) {
        const encComment = content.encCommentMessage
        const creationMsgKey = encComment.targetMessageKey

        // we need to fetch the message to get the reaction enc key
        const commentMsg = await getParentMessage(creationMsgKey)
        if (commentMsg) {
            try {
                const commentEncKey = getParentSecret(commentMsg)

                if (!commentEncKey) {
                    logger?.warn({ encComment, creationMsgKey }, 'comment message: missing messageSecret for decryption')
                } else {
                    const responseMsg = tryEncAddon(creationMsgKey, ({ creatorJid, senderJid }) =>
                        decryptComment(encComment, {
                            commentEncKey,
                            commentCreatorJid: creatorJid,
                            commentMsgId: creationMsgKey.id,
                            commentJid: senderJid
                        }))

                    // a comment's own secret is inside the encrypted payload, so the envelope did not carry it
                    messageSecretStore?.rememberMessages([{ key: message.key, message: responseMsg }])

                    ev.emit('messages.upsert', {
                        messages: [{
                            key: message.key,
                            message: responseMsg
                        }],
                        type: 'append'
                    })
                }
            }
            catch (err) {
                logger?.warn({ err, creationMsgKey, encComment }, 'failed to decrypt comment message')
            }
        }
        else {
            logger?.warn({ encComment, creationMsgKey }, 'creation message not found, cannot decrypt')
        }
    }
    else if (content?.encReactionMessage) {
        const encReaction = content.encReactionMessage
        const creationMsgKey = encReaction.targetMessageKey

        // we need to fetch the message to get the reaction enc key
        const reactMsg = await getParentMessage(creationMsgKey)
        if (reactMsg) {
            try {
                const reactionEncKey = getParentSecret(reactMsg)

                if (!reactionEncKey) {
                    logger?.warn({ encReaction, creationMsgKey }, 'reaction: missing messageSecret for decryption')
                } else {
                    const responseMsg = tryEncAddon(creationMsgKey, ({ creatorJid, senderJid }) =>
                        decryptReaction(encReaction, {
                            reactionEncKey,
                            reactionCreatorJid: creatorJid,
                            reactionMsgId: creationMsgKey.id,
                            reactionJid: senderJid
                        }))

                    const Reaction = {
                        key: message.key,
                        message: {
                            reactionMessage: {
                                key: creationMsgKey,
                                text: responseMsg.text,
                                senderTimestampMs: responseMsg.senderTimestampMs
                            }
                        }
                    }

                    ev.emit('messages.upsert', {
                        messages: [Reaction],
                        type: 'append'
                    })
                }
            }
            catch (err) {
                logger?.warn({ err, creationMsgKey, encReaction }, 'failed to decrypt reaction')
            }
        }
        else {
            logger?.warn({ encReaction, creationMsgKey }, 'creation message not found, cannot decrypt')
        }
    }
    if (Object.keys(chat).length > 1) {
        ev.emit('chats.update', [chat])
        // #3524: a live message can make a waiting first-sync setting outdated
        getFirstSync(ev)?.addLive(chat)
    }
}

// F5: claim before processing (a redelivered stanza must not re-emit updates/unread/history), but release the claim when
// processing fails so the redelivery can actually repair it instead of being skipped as already-processed.
const processMessage = async (message, context) => {
    const { processedMessageCache, logger } = context
    let claimKey
    if (processedMessageCache && message.message && message.key?.id
        && message.messageStubType !== Types_1.WAMessageStubType.CIPHERTEXT) {
        claimKey = `process:${message.key.id}:${message.key.remoteJid}:${message.key.participant || (message.key.fromMe ? 'me' : '')}`
        if (processedMessageCache.get(claimKey)) {
            logger?.debug({ msgId: message.key.id }, 'skipping already-processed message')
            context.historyChunk?.onDuplicate()
            return
        }
        processedMessageCache.set(claimKey, true)
    }
    try {
        return await processMessageInner(message, context)
    } catch (err) {
        if (claimKey) processedMessageCache.del(claimKey)
        // #3604: the next login starts the chunk again
        context.historyChunk?.onFailed()
        throw err
    }
}

module.exports = {
    readHistoryChunk,
    isHistoryNetworkError,
    cleanMessage,
    WADeviceId,
    isFromThisDevice,
    markFromThis,
    isRealMessage,
    shouldIncrementChatUnread,
    getChatId,
    decryptPollVote,
    decryptPollVoteMessage,
    decryptEventEdit,
    decryptPollEdit,
    decryptPollAddOption,
    decryptSecretAddon,
    decryptEventResponse,
    decryptComment,
    decryptReaction,
    processMessage
}
