"use strict"

// Original #3693: tell whether a session is newer than the keys WhatsApp
// answers with. A contact can register again after we asked for their keys
// and write to us before the answer is used; their message starts a session
// with the new identity, and the keys in the answer are of the old one, so
// the answer must not replace that session. Requests and identity sightings
// are numbered (not timed: the system clock can change), and what is noted
// is dropped as soon as no request of these credentials is open any more.
const { AsyncLocalStorage } = require("async_hooks")

/** Only while a request of these credentials is open: which identities were seen, and when */
const openRequests = new WeakMap() // creds -> { count, seen: Map<name, order> }
let order = 0

/** The request that an answer, or the keys of one device in it, belongs to */
const keyRequests = new WeakMap() // answer/bundle object -> { creds, order }

const nameOf = (identity) => Buffer.from(identity.subarray(-32)).toString('base64')

const endKeyRequest = (answer, request = keyRequests.get(answer)) => {
    if (!request || !keyRequests.delete(answer)) return
    const open = openRequests.get(request.creds)
    if (open && !--open.count) openRequests.delete(request.creds)
}

/** Asks for keys. The request is open until parseAndInjectE2ESessions is done with the answer. */
const askForKeys = async (creds, ask) => {
    const open = openRequests.get(creds) ?? { count: 0, seen: new Map() }
    open.count++
    openRequests.set(creds, open)
    const request = { creds, order: ++order }
    // stands for the answer until there is one
    keyRequests.set(request, request)
    try {
        const answer = await ask()
        keyRequests.set(answer, request)
        keyRequests.delete(request)
        return answer
    } catch (error) {
        endKeyRequest(request)
        throw error
    }
}

// Identities being saved that say nothing about now: the keys of an answer
// (dated by their request instead) and a message sent while we were offline.
// The fork's libsignal reports an identity through isTrustedIdentity with a
// copy of the key, so the object itself can't be marked; the work that saves
// it runs in this context instead.
const undated = new AsyncLocalStorage()
const runUndated = (work) => undated.run(true, work)

/** Notes that a device has this identity: it has just sent it, or `request` has given it. */
const seeIdentity = (creds, identity, request) => {
    const seen = openRequests.get(creds)?.seen
    if (!seen || !identity || identity.length < 32 || (!request && undated.getStore())) return
    const name = nameOf(identity)
    seen.set(name, Math.max(seen.get(name) ?? 0, request?.order ?? ++order))
}

/** Whether a device has sent this identity, or a later request has given it, since `request` */
const isNewerThan = (request, identity) =>
    !!identity && identity.length >= 32 &&
    (openRequests.get(request.creds)?.seen.get(nameOf(identity)) ?? 0) > request.order

module.exports = { askForKeys, endKeyRequest, isNewerThan, keyRequests, runUndated, seeIdentity }
