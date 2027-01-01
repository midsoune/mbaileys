"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")
const generics_1 = require("./generics")
const group_status_1 = require("./group-status")
const { hasContent } = require("./message-fields")
const messages_1 = require("./messages")
const message_retry_manager_1 = require("./message-retry-manager")
const { inboundDecryptions } = require("./inbound-decryption")

const NO_MESSAGE_FOUND_ERROR_TEXT = 'Message absent from node'

const MISSING_KEYS_ERROR_TEXT = 'Key used already or never filled'

// Retry configuration for failed decryption
const DECRYPTION_RETRY_CONFIG = {
    sessionRecordErrors: ['No session record', 'SessionError: No session record']
}

const NACK_REASONS = {
    ParsingError: 487,
    UnrecognizedStanza: 488,
    UnrecognizedStanzaClass: 489,
    UnrecognizedStanzaType: 490,
    InvalidProtobuf: 491,
    InvalidHostedCompanionStanza: 493,
    MissingMessageSecret: 495,
    SignalErrorOldCounter: 496,
    MessageDeletedOnPeer: 499,
    UnhandledError: 500,
    UnsupportedAdminRevoke: 550,
    UnsupportedLIDGroup: 551,
    DBOperationFailed: 552
}

const extractAddressingContext = (stanza) => {
    let senderAlt
    let recipientAlt
    
    const sender = stanza.attrs.participant || stanza.attrs.from
    const addressingMode = stanza.attrs.addressing_mode || (sender?.endsWith('lid') ? 'lid' : 'pn')
    
    if (addressingMode === 'lid') {
        senderAlt = stanza.attrs.participant_pn || stanza.attrs.sender_pn || stanza.attrs.peer_recipient_pn
        recipientAlt = stanza.attrs.recipient_pn
    }
    else {
        senderAlt = stanza.attrs.participant_lid || stanza.attrs.sender_lid || stanza.attrs.peer_recipient_lid
        recipientAlt = stanza.attrs.recipient_lid
    }
    return {
        addressingMode,
        senderAlt,
        recipientAlt
    }
}

const getDecryptionJid = async (sender, repository) => {
    if (!sender || WABinary_1.isLidUser(sender) || WABinary_1.isHostedLidUser(sender)) {
        return sender
    }
    const mapped = await repository.lidMapping.getLIDForPN(sender)
    return mapped || sender
}
const findChildByTag = (node, tag) => {
    if (!node || !Array.isArray(node.content)) {
        return undefined;
    }
    return node.content.find(child => child?.tag === tag);
};
const readIntAttr = (attrs, key) => {
    const raw = attrs?.[key];
    if (raw === undefined || raw === null || raw === '') {
        return undefined;
    }
    const parsed = Number.parseInt(String(raw), 10);
    return Number.isFinite(parsed) ? parsed : undefined;
};

const extractNewsletterMessageMeta = (stanza) => {
    const meta = findChildByTag(stanza, 'meta');
    if (!meta) {
        return undefined;
    }
    const result = {};
    const adminProfile = findChildByTag(meta, 'admin_profile');
    if (adminProfile) {
        const name = findChildByTag(adminProfile, 'name');
        const picture = findChildByTag(adminProfile, 'picture');
        const content = name?.content;
        result.adminProfile = {
            id: adminProfile.attrs?.id,
            name: typeof content === 'string'
                ? content
                : content instanceof Uint8Array
                    ? Buffer.from(content).toString('utf-8')
                    : undefined,
            pictureId: picture?.attrs?.id,
            pictureDirectPath: picture?.attrs?.direct_path
        };
    }
    if (findChildByTag(meta, 'paid_partnership')) {
        result.paidPartnership = true;
    }
    if (findChildByTag(meta, 'ai_content')) {
        result.aiContent = true;
    }
    // Wire classifiers (questiontype/polltype/contenttype have no underscore on the wire).
    const questionType = meta.attrs?.questiontype ?? meta.attrs?.question_type;
    if (questionType) result.questionType = questionType;
    const pollType = meta.attrs?.polltype ?? meta.attrs?.poll_type;
    if (pollType) result.pollType = pollType;
    const contentType = meta.attrs?.contenttype ?? meta.attrs?.content_type;
    if (contentType) result.contentType = contentType;
    if (meta.attrs?.message_association_type) result.messageAssociationType = meta.attrs.message_association_type;
    if (meta.attrs?.is_wamo_sub === 'true') result.isWamoSub = true;
    const editTimestamp = readIntAttr(meta.attrs, 'msg_edit_t');
    if (editTimestamp !== undefined) {
        result.editTimestamp = editTimestamp;
    }
    const originalTimestamp = readIntAttr(meta.attrs, 'original_msg_t');
    if (originalTimestamp !== undefined) {
        result.originalTimestamp = originalTimestamp;
    }
    return Object.keys(result).length ? result : undefined;
};

const storeMappingFromEnvelope = async (stanza, sender, decryptionJid, repository, logger) => {
    const { senderAlt } = extractAddressingContext(stanza)
    const validUser = (jid) => /^\d+(:\d+)?@/.test(jid || '')
    if (!(senderAlt && validUser(senderAlt) && validUser(sender) && WABinary_1.isLidUser(senderAlt) && WABinary_1.isPnUser(sender) && decryptionJid === sender)) {
        return
    }
    try {
        const existingPn = await repository.lidMapping.getPNForLID?.(senderAlt)
        if (existingPn && WABinary_1.jidNormalizedUser(existingPn) !== WABinary_1.jidNormalizedUser(sender)) {
            logger.warn({ sender, senderAlt, existingPn }, 'Refusing conflicting LID mapping from envelope')
            return
        }
        await repository.lidMapping.storeLIDPNMappings([{ lid: senderAlt, pn: sender }])
        await repository.migrateSession?.(sender, senderAlt)
        logger.debug({ sender, senderAlt }, 'Stored LID mapping from envelope')
    }
    catch (error) {
        logger.warn({ sender, senderAlt, error }, 'Failed to store LID mapping')
    }
}

// Decode the received node as a message. @note this will only parse the message, not decrypt it
function decodeMessageNode(stanza, meId, meLid) {
    let msgType
    let chatId
    let author
    let fromMe = false
    const msgId = stanza.attrs?.id
    const from = stanza.attrs?.from
    if (!msgId) {
        throw new boom_1.Boom('Invalid message stanza: missing id attribute', { data: stanza })
    }
    if (!from) {
        throw new boom_1.Boom('Invalid message stanza: missing from attribute', { data: stanza })
    }
    const participant = stanza.attrs.participant
    const senderJid = WABinary_1.isJidGroup(from) || WABinary_1.isJidBroadcast(from)
        ? participant
        : from
    // Channels and bots have no sender device (#3615): undefined, not 0.
    const deviceId = WABinary_1.isJidNewsletter(from) || WABinary_1.isJidBot(senderJid)
        ? undefined
        : WABinary_1.jidDecode(senderJid)?.device ?? 0
    const recipient = stanza.attrs.recipient
    const addressingContext = extractAddressingContext(stanza) 
    // #3421: areJidsSameUser compares only the user part, and a phone number can share its digits with a LID; compare within
    // the same addressing kind (areJidsSameAccount, from the 7.3.1 fixes)
    // #3583: check each address once
    const isMe = (jid) => WABinary_1.areJidsSameAccount(jid, meId)
        || (!!meLid && WABinary_1.areJidsSameAccount(jid, meLid))
    const fromIsGroup = WABinary_1.isJidGroup(from)
    const fromIsBroadcast = WABinary_1.isJidBroadcast(from)
    const fromIsStatusBroadcast = WABinary_1.isJidStatusBroadcast(from)
    if (WABinary_1.isPnUser(from) || WABinary_1.isLidUser(from) || WABinary_1.isHostedLidUser(from) || WABinary_1.isHostedPnUser(from) || WABinary_1.isJidMetaAI(from)) {
        if (recipient && !WABinary_1.isJidMetaAI(recipient)) {
            if (!isMe(from)) {
                throw new boom_1.Boom('receipient present, but msg not from me', { data: stanza })
            }
            fromMe = isMe(from)
            chatId = recipient
        }
        else {
            fromMe = isMe(from)
            chatId = from
        }
        msgType = 'chat'
        author = from
    }
    else if (fromIsGroup) {
        if (!participant) {
            throw new boom_1.Boom('No participant in group message')
        }
        fromMe = isMe(participant)
        msgType = 'group'
        author = participant
        chatId = from
    }
    else if (fromIsBroadcast) {
        if (!participant) {
            throw new boom_1.Boom('No participant in group message')
        }
        const isParticipantMe = isMe(participant)
        if (fromIsStatusBroadcast) {
            msgType = isParticipantMe ? 'direct_peer_status' : 'other_status'
        }
        else {
            msgType = isParticipantMe ? 'peer_broadcast' : 'other_broadcast'
        }
        fromMe = isParticipantMe
        chatId = from
        author = participant
    }
    else if (WABinary_1.isJidNewsletter(from)) {
        msgType = 'newsletter'
        chatId = from
        author = from
        fromMe = isMe(from)
    }
    else {
        throw new boom_1.Boom('Unknown message type', { data: stanza })
    }
    
    const pushname = stanza?.attrs?.notify
    // #3155: incoming 1:1 messages carry the sender's username in `username`, while peer-sent `fromMe` messages carry the
    // recipient's in `peer_recipient_username` / `recipient_username` (never fall back to our own username).
    const remoteJidUsername = !WABinary_1.isJidGroup(chatId) && !WABinary_1.isJidBroadcast(chatId)
        ? fromMe
            ? stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username
            : stanza.attrs.username || stanza.attrs.peer_recipient_username || stanza.attrs.recipient_username
        : undefined
    const key = {
        remoteJid: chatId,
        remoteJidAlt: !WABinary_1.isJidGroup(chatId) && !WABinary_1.isJidBroadcast(chatId) ? (fromMe ? addressingContext.recipientAlt : addressingContext.senderAlt) : undefined,
        remoteJidUsername,
        fromMe,
        username: remoteJidUsername,
        id: msgId,
        device: deviceId,
        deviceId,
        participant,
        participantAlt: WABinary_1.isJidGroup(chatId) || WABinary_1.isJidBroadcast(chatId)
            ? addressingContext.senderAlt
            : undefined,
        participantUsername: stanza.attrs.participant
            ? stanza.attrs.participant_username ||
                (WABinary_1.isJidStatusBroadcast(chatId) && !fromMe ? stanza.attrs.username : undefined)
            : undefined,
        addressingMode: addressingContext.addressingMode,
        ...(msgType === 'newsletter' && stanza.attrs.server_id ? { server_id: stanza.attrs.server_id } : {})
    }
    const ATTRS_WHITELIST = ['id', 'from', 'participant', 'recipient', 't', 'type', 'category', 'notify', 'edit', 'addressing_mode', 'sender_pn', 'participant_pn', 'peer_recipient_pn', 'recipient_pn', 'sender_lid', 'participant_lid', 'peer_recipient_lid', 'recipient_lid', 'username', 'peer_recipient_username', 'recipient_username', 'participant_username', 'server_id', 'is_sender', 'verified_name', 'verified_level']
    const safeAttrs = Object.fromEntries(ATTRS_WHITELIST.filter(k => stanza.attrs[k] !== undefined).map(k => [k, stanza.attrs[k]]))
    const parsedTimestamp = Number(stanza.attrs.t)
    const fullMessage = {
        key,
        attrs: safeAttrs,
        messageTimestamp: Number.isFinite(parsedTimestamp) ? parsedTimestamp : 0,
        pushName: pushname,
        statusKind: WABinary_1.isJidStatusBroadcast(from)
            ? 'personal'
            : stanza.tag === 'status'
                ? WABinary_1.isJidGroup(from)
                    ? 'group'
                    : WABinary_1.isJidNewsletter(from)
                        ? 'channel'
                        : undefined
                : undefined,
        broadcast: WABinary_1.isJidBroadcast(from),
        newsletter: WABinary_1.isJidNewsletter(from)
    }
    if (group_status_1.isGroupStatusStanza(stanza)) {
        fullMessage.isGroupStatus = true
    }
    if (msgType === 'newsletter') {
        const meta = extractNewsletterMessageMeta(stanza);
        if (meta) {
            fullMessage.newsletterMeta = meta;
            if (meta.adminProfile?.name) {
                fullMessage.pushName = fullMessage.pushName || meta.adminProfile.name;
            }
        }
        if (stanza.attrs.is_sender === 'true') {
            fullMessage.key.fromMe = true;
            fullMessage.key.isNewsletterSender = true;
        }
    }
    if (key.fromMe) {
        fullMessage.status = WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK
    }
    if (!key.fromMe) {
        fullMessage.platform = messages_1.getDevice(key.id) 
    }
    return {
        fullMessage,
        author,
        sender: msgType === 'chat' ? author : chatId,
        msgType
    }
}

// Unwrap a message our phone sent (`deviceSentMessage`). The phone moves the whole `messageContextInfo` (and with it the
// `messageSecret`) onto the wrapper, so merge it back the way WA Web does…
const unwrapDeviceSentMessage = (msg) => {
    const inner = msg.deviceSentMessage?.message
    if (!inner) {
        return msg
    }
    const outerContext = msg.messageContextInfo
    if (!outerContext) {
        return inner
    }
    // The sending device can put message-level context beside `deviceSentMessage`.
    const innerContext = inner.messageContextInfo
    const context = {
        ...outerContext,
        ...Object.fromEntries(Object.entries(innerContext ?? {}).filter(([, value]) => value !== null && value !== undefined))
    }
    if (!innerContext?.threadId?.length && outerContext.threadId?.length) {
        context.threadId = outerContext.threadId
    }
    inner.messageContextInfo = context
    return inner
}

const UNSUPPORTED_STATUS_SESSION_ERROR_TEXT = 'Signal repository does not support status sessions'
function assertStatusSessionSupport(repository, scope) {
    if (scope && !repository.supportsStatusSessions)
        throw new Error(UNSUPPORTED_STATUS_SESSION_ERROR_TEXT)
}
const decryptMessageNode = (stanza, meId, meLid, repository, logger, statusSessionMode = 1, inbound) => {
    // #3564: the options belong to this message only during the call: an app
    // may use the same object again. `decrypt()` then throws when the socket
    // was destroyed before a message key was used up.
    const open = async (options, call) => {
        if (!inbound) return call(options)
        inboundDecryptions.set(options, inbound)
        try {
            return await call(options)
        } finally {
            inboundDecryptions.delete(options)
        }
    }
    const { fullMessage, author, sender, msgType } = decodeMessageNode(stanza, meId, meLid)
    let firstFailure
    return {
        fullMessage,
        category: stanza.attrs.category,
        author,
        msgType,
        // After `decrypt()`: the reason to put in a retry receipt, when it failed with one WA Web reports.
        getRetryReason: () => firstFailure?.reason,
        async decrypt() {
            let decryptables = 0
            let isGroupPartRead = false
            if (Array.isArray(stanza.content)) {
                for (const { tag, attrs, content } of stanza.content) {
                    if (tag === 'verified_name' && content instanceof Uint8Array) {
                        try {
                            const cert = WAProto_1.proto.VerifiedNameCertificate.decode(content)
                            const details = WAProto_1.proto.VerifiedNameCertificate.Details.decode(cert.details)
                            const hasSignature = cert.signature?.length === 64 || cert.serverSignature?.length === 64
                            if (hasSignature && details.issuer && details.verifiedName && details.verifiedName.length <= 100) {
                                fullMessage.verifiedBizName = details.verifiedName
                                fullMessage.verifiedLevel = attrs.verified_level || stanza.attrs.verified_level
                                fullMessage.verifiedNameSerial = details.serial?.toString()
                            }
                            else {
                                logger.warn({ key: fullMessage.key }, 'ignoring verified name certificate without valid signature fields')
                            }
                        }
                        catch (err) {
                            logger.error({ key: fullMessage.key, err }, 'failed to decode verified name certificate')
                        }
                    }
                    if (tag === 'unavailable' && attrs.type === 'view_once') {
                        fullMessage.key.isViewOnce = true; // TODO: remove from here and add a STUB TYPE
                    }
                    if (tag !== 'enc' && tag !== 'plaintext') {
                        continue
                    }
                    if (!(content instanceof Uint8Array)) {
                        continue
                    }
                    // group direct sends (history bundles) carry an empty skmsg <enc> next to the pairwise one
                    if (tag === 'enc' && attrs.type === 'skmsg' && attrs.mediatype === 'group_history' && !content.length) {
                        continue
                    }
                    decryptables += 1
                    let msgBuffer
                    // Decryption identity is always the author: for chat sender === author, for group/broadcast/status sender is the chat
                    // JID and author is the participant, for newsletter both are the channel.
                    const user = author
                    const decryptionJid = await getDecryptionJid(user, repository)
                    
                    if (tag !== 'plaintext') {
                        await storeMappingFromEnvelope(stanza, user, decryptionJid, repository, logger)
                    }
                    try {
                        const e2eType = tag === 'plaintext' ? 'plaintext' : attrs.type
                        switch (e2eType) {
                            case 'skmsg':
                                msgBuffer = await open({
                                    group: sender,
                                    authorJid: author,
                                    msg: content
                                }, options => repository.decryptGroupMessage(options))
                                break
                            case 'pkmsg':
                            case 'msg':
                                assertStatusSessionSupport(repository, getStatusSessionScope(stanza, statusSessionMode))
                                msgBuffer = await open({
                                    jid: decryptionJid,
                                    type: e2eType,
                                    ciphertext: content,
                                    sessionScope: getStatusSessionScope(stanza, statusSessionMode)
                                }, options => repository.decryptMessage(options))
                                break
                            case 'plaintext':
                                msgBuffer = content
                                break
                            default:
                                throw new Error(`Unknown e2e type: ${e2eType}`)
                        }
                        let msg = WAProto_1.proto.Message.decode(e2eType !== 'plaintext' ? generics_1.unpadRandomMax16(msgBuffer) : msgBuffer)
                        msg = unwrapDeviceSentMessage(msg)
                        if (msg.groupStatusMessageV2?.message && WABinary_1.isJidGroup(fullMessage.key.remoteJid ?? undefined)) {
                            fullMessage.statusKind = 'group'
                        }
                        if (msg.senderKeyDistributionMessage) {
                            //eslint-disable-next-line max-depth
                            try {
                                await repository.processSenderKeyDistributionMessage({
                                    authorJid: author,
                                    item: msg.senderKeyDistributionMessage
                                })
                            }
                            catch (err) {
                                logger.error({ key: fullMessage.key, err }, 'failed to process sender key distribution message')
                            }
                        }
                        // #3563: only a group part that opened makes the message complete
                        if (e2eType === 'skmsg') {
                            isGroupPartRead = hasContent(msg)
                        }
                        if (fullMessage.message) {
                            Object.assign(fullMessage.message, msg)
                        }
                        else {
                            fullMessage.message = msg
                        }
                    }
                    catch (err) {
                        // #3564: left for the next socket, not a decrypt failure
                        if (inbound?.isStopped) throw err
                        const errorContext = {
                            key: fullMessage.key,
                            err,
                            messageType: tag === 'plaintext' ? 'plaintext' : attrs.type,
                            sender,
                            author,
                            isSessionRecordError: isSessionRecordError(err)
                        }
                        logger.error(errorContext, 'failed to decrypt message')
                        fullMessage.messageStubType = WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT
                        const errorMessage = err instanceof Error ? err.message : String(err?.message ?? err)
                        fullMessage.messageStubParameters = [errorMessage]
                        // WA Web stops at a failed pairwise <enc>, so that failure is the one it reports,
                        // not the missing sender key it causes. An already used message key does not stop it.
                        if (errorMessage !== MISSING_KEYS_ERROR_TEXT) firstFailure ??= { reason: toRetryReason(err) }
                        if (errorMessage === UNSUPPORTED_STATUS_SESSION_ERROR_TEXT)
                            return
                    }
                }
            }
            if (msgType === 'group' && group_status_1.hasGroupStatusWrapper(fullMessage.message)) {
                fullMessage.isGroupStatus = true
            }
            
            // #3563: every failure was a part used before, so the message is complete.
            // Decided after all parts, because each failure replaces the stub before it.
            if (isGroupPartRead && !firstFailure) {
                delete fullMessage.messageStubType
                delete fullMessage.messageStubParameters
            }
            // if nothing was found to decrypt
            if (!decryptables) {
                fullMessage.messageStubType = WAProto_1.proto.WebMessageInfo.StubType.CIPHERTEXT
                fullMessage.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT]
            }
        }
    }
}

// Utility function to check if an error is related to missing session record
// Mirrors WAWebSendRetryReceiptJob.getRetryReasonFromError, which reports no reason for other errors.
function toRetryReason(error) {
    const message = error?.message || error?.toString() || ''
    const R = message_retry_manager_1.RetryReason
    if (/No session record|No SenderKeyRecord|No session found|No session state/.test(message)) return R.SignalErrorNoSession
    if (/InvalidKey|invalid key/i.test(message)) return R.SignalErrorInvalidKey
    if (/Bad MAC|BadMac|authentication failed/.test(message)) return R.SignalErrorBadMac
    if (/exceeds future limit|into the future/.test(message)) return R.SignalErrorFutureMessage
    if (/Invalid signature/.test(message)) return R.SignalErrorInvalidSignature
    if (/InvalidMessage/.test(message)) return R.SignalErrorInvalidMessage
    return undefined
}

function isSessionRecordError(error) {
    const errorMessage = error?.message || error?.toString() || ''
    return DECRYPTION_RETRY_CONFIG.sessionRecordErrors.some(errorPattern => errorMessage.includes(errorPattern))
}

// A group status requires explicit scope metadata even in forced mode.
function getStatusSessionScope(stanza, mode = 1) {
    const from = stanza.attrs.from
    if (!from)
        return undefined
    const scope = WABinary_1.getBinaryNodeChild(stanza, 'meta')?.attrs.session_scope
    const statusContext = WABinary_1.isJidStatusBroadcast(from) || (stanza.tag === 'status' && WABinary_1.isJidGroup(from) && scope === 'status')
    return statusContext && (mode === 3 || (mode !== 0 && scope === 'status')) ? 'status' : undefined
}

module.exports = {
  NACK_REASONS,
  extractNewsletterMessageMeta,
  decodeMessageNode,
  decryptMessageNode,
  unwrapDeviceSentMessage,
  extractAddressingContext,
  MISSING_KEYS_ERROR_TEXT,
  DECRYPTION_RETRY_CONFIG,
  NO_MESSAGE_FOUND_ERROR_TEXT,
  UNSUPPORTED_STATUS_SESSION_ERROR_TEXT,
  getStatusSessionScope
}