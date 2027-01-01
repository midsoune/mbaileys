"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { jidNormalizedUser } = require("../WABinary")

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

module.exports = {
    stringifyMessageIdentity,
    messageIdentityWithoutAuthor
}
