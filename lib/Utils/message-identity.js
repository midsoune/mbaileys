"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { jidNormalizedUser, areJidsSameAccount, isJidGroup, isJidBroadcast } = require("../WABinary")

// #3684-#3686: message IDs are chosen by the sender, so an ID alone does not
// say which message it is. One string for the full identity (chat, ID,
// fromMe, participant), for use as a map or cache key. Device suffixes are
// dropped, so copies of one message from different devices match. The same
// author under a LID and a phone number stays two identities: that can
// duplicate, never merge two authors.
const stringifyMessageIdentity = (key) => JSON.stringify([
    jidNormalizedUser(key?.remoteJid) || '',
    key?.id || '',
    key?.fromMe ? 1 : 0,
    jidNormalizedUser(key?.participant) || ''
])

// The identity without its author, as the phone's placeholder-resend answer
// may carry it. Only an index into waiting requests, never a message key.
const messageIdentityWithoutAuthor = (key) => JSON.stringify([
    'placeholder-alias',
    jidNormalizedUser(key?.remoteJid) || '',
    key?.id || '',
    key?.fromMe ? 1 : 0
])

// #3691: whether two keys with the same ID are one message, comparing the
// alt address too (a claim saved under the author's LID, the phone's answer
// naming the phone number). undefined when it cannot be told, as one side
// has only the LID and the other only the phone number, or no author.
const sameAddress = (first, second) => {
    let same
    for (const a of first) {
        for (const b of second) {
            if (!a || !b) continue
            if (areJidsSameAccount(a, b)) return true
            // comparable only within one addressing kind: LID vs PN says nothing
            const kind = (jid) => /@(lid|hosted\.lid)$/.test(jid) ? 'lid'
                : /@(s\.whatsapp\.net|hosted|c\.us)$/.test(jid) ? 'pn' : jid.split('@')[1]
            if (kind(a) === kind(b)) same = false
        }
    }
    return same
}
const isSameMessageIdentity = (first, second) => {
    if (!first || !second) return undefined
    if (first.id && second.id && first.id !== second.id) return false
    if (!!first.fromMe !== !!second.fromMe) return false
    const sameChat = sameAddress(
        [first.remoteJid, first.remoteJidAlt], [second.remoteJid, second.remoteJidAlt])
    const hasAuthor = isJidGroup(first.remoteJid || '') || isJidBroadcast(first.remoteJid || '')
        || isJidGroup(second.remoteJid || '') || isJidBroadcast(second.remoteJid || '')
    if (sameChat !== true || !hasAuthor || first.fromMe) return sameChat
    return sameAddress(
        [first.participant, first.participantAlt], [second.participant, second.participantAlt])
}

// Index of waiting placeholder claims by ID alone (#3691): the phone's
// answer may name the chat/author by the other address, so neither the
// full identity nor the author-less alias (which carries the chat) finds
// the claim. Values are candidate cache keys, matched by alt/requestId.
const messageIdentityById = (key) => JSON.stringify([
    'placeholder-id', key?.id || '', key?.fromMe ? 1 : 0
])

module.exports = {
    stringifyMessageIdentity,
    messageIdentityWithoutAuthor,
    isSameMessageIdentity,
    messageIdentityById
}
