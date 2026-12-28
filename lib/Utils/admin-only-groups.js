"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")

// Original Baileys #3259: in admin-only (announce) groups a modified client can still get a
// message in; WhatsApp delivers it to bots/linked devices but the official app never shows it
// to members. dropNonAdminMessages drops those at receive time instead of emitting them.

// what members may still send while only admins can send messages
const MEMBER_CONTENT = new Set([
    'senderKeyDistributionMessage',
    'fastRatchetKeySenderKeyDistributionMessage',
    'groupRootKeyShare',
    'rootSecretDistributeMessage',
    'messageContextInfo',
    'reactionMessage',
    'encReactionMessage',
    'pollUpdateMessage',
    'encEventResponseMessage'
])

const { Type } = WAProto_1.proto.Message.ProtocolMessage

// deletions, a member's own tag, and group keys. Edits carry new text, and settings are up to admins
const MEMBER_PROTOCOL_TYPES = new Set([
    Type.REVOKE,
    Type.MESSAGE_UNSCHEDULE,
    Type.GROUP_MEMBER_LABEL_CHANGE,
    Type.GROUP_ROOT_KEY_REQUEST,
    Type.GROUP_ROOT_KEY_SHARE
])

const isMemberProtocolMessage = ({ type, editedMessage }) =>
    !editedMessage && MEMBER_PROTOCOL_TYPES.has(type ?? Type.REVOKE)

// members reply to community announcements with comments
const COMMENT_CONTENT = new Set(['commentMessage', 'encCommentMessage'])

// wrappers that normalizeMessageContent opens; any other one counts as a new message
const WRAPPERS = new Set([
    'ephemeralMessage',
    'viewOnceMessage',
    'documentWithCaptionMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'editedMessage',
    'associatedChildMessage',
    'pollCreationOptionImageMessage',
    'groupStatusMessage',
    'groupStatusMessageV2',
    'audioStickerMessage'
])

// as many wrappers as normalizeMessageContent opens
const MAX_WRAPPERS = 5

const isMemberContent = (content, metadata, wrappersLeft = MAX_WRAPPERS) => {
    if (!content) {
        return true
    }
    // check every field of every layer, so an allowed one can't carry another one along
    return Object.entries(content).every(([key, value]) =>
        !value ||
        MEMBER_CONTENT.has(key) ||
        (key === 'protocolMessage' && isMemberProtocolMessage(value)) ||
        (metadata.isCommunityAnnounce && COMMENT_CONTENT.has(key)) ||
        (wrappersLeft > 0 && WRAPPERS.has(key) && isMemberContent(value.message, metadata, wrappersLeft - 1))
    )
}

const collectUserIds = (...jids) => {
    const ids = {}
    for (const jid of jids) {
        if (!jid) continue
        if (WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser(jid)) {
            ids.lid ||= WABinary_1.jidDecode(jid)?.user
        } else if (WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)) {
            ids.pn ||= WABinary_1.jidDecode(jid)?.user
        }
    }
    return ids
}

const isAdmin = ({ admin, isAdmin, isSuperAdmin }) => !!(admin || isAdmin || isSuperAdmin)

const isSameUser = (a, b) => (!!a.lid && a.lid === b.lid) || (!!a.pn && a.pn === b.pn)

const canCompare = (a, b) => (!!a.lid && !!b.lid) || (!!a.pn && !!b.pn)

/**
 * Makes the check behind dropNonAdminMessages. Resolves true only when the cached metadata shows
 * the group is admin-only and the sender is not an admin. Missing/incomplete metadata keeps the
 * message; cachedGroupMetadata is the only source, WhatsApp is never queried for this.
 */
const makeNonAdminMessageCheck = ({ dropNonAdminMessages, cachedGroupMetadata }, lidMapping, logger) => {
    return async (message) => {
        const { remoteJid, participant, participantAlt, fromMe } = message.key
        if (!dropNonAdminMessages || fromMe || !participant || !remoteJid || !WABinary_1.isJidGroup(remoteJid)) {
            return false
        }
        try {
            const metadata = await cachedGroupMetadata(remoteJid)
            if (!metadata?.announce || isMemberContent(message.message, metadata)) {
                return false
            }
            const admins = (metadata.participants || []).filter(isAdmin).map(p => collectUserIds(p.id, p.lid, p.phoneNumber))
            if (!admins.length) {
                return false
            }
            let sender = collectUserIds(participant, participantAlt)
            if (!admins.every(admin => canCompare(admin, sender))) {
                const alt = sender.lid
                    ? await lidMapping.getPNForLID(participant)
                    : await lidMapping.getLIDForPN(participant, { useUSync: false })
                sender = collectUserIds(participant, participantAlt, alt)
            }
            return admins.every(admin => canCompare(admin, sender) && !isSameUser(admin, sender))
        } catch (error) {
            logger.warn({ error, key: message.key }, 'failed to check the sender against the cached group admins')
            return false
        }
    }
}

exports.makeNonAdminMessageCheck = makeNonAdminMessageCheck
