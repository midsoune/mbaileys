"use strict"

// Original #3444: private fast path for saving a whole member list of
// LID<->PN pairs in one store step, plus a watch for sessions that may
// change while such a list is being saved.
//
// Member = { pnUser, lidUser }. On success insert returns the PNs that
// were already stored. An undefined result means nothing was written and
// the caller must use the normal store path.
//
// Keep the shortcut private. A wrapped or overridden store must see normal
// get/set calls, even when it copied all the properties of a built-in store.
const inserts = new WeakMap()

function withMemberInsert(keys, insert) {
    inserts.set(keys, { get: keys.get, set: keys.set, insert })
    return keys
}

const memberInsert = (keys) => {
    if (!keys || (typeof keys !== 'object' && typeof keys !== 'function')) return undefined
    const saved = inserts.get(keys)
    if (saved && saved.get === keys.get && saved.set === keys.set) return saved.insert
    return undefined
}

// Runs work, and gives the users whose sessions a transaction may have
// changed in the meantime. Only for a store that addTransactionCapability
// made; without one there is nothing watching, so work just runs.
const sessionWatches = new WeakMap()

const withSessionWatch = (keys, watch) => { sessionWatches.set(keys, watch) }

const watchSessions = (keys, work) => {
    const watch = keys && (typeof keys === 'object' || typeof keys === 'function')
        ? sessionWatches.get(keys)
        : undefined
    return watch ? watch(work) : work().then(() => new Set())
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.withMemberInsert = withMemberInsert
exports.memberInsert = memberInsert
exports.withSessionWatch = withSessionWatch
exports.watchSessions = watchSessions
