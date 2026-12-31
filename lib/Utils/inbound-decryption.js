"use strict"

// Original #3564: leave an undecrypted message to the next socket. When a
// connection ends, held work gets a grace period to reach the app; after the
// socket's listeners are actually removed nobody is listening any more. A
// message still waiting to read its key from the store must then stop before
// using the key, so the server's redelivery can be read by the next socket
// instead of looking like a duplicate whose key is already used up.
//
// Fork adaptation: the fork's libsignal storage is the old interface
// (loadSession/storeSession/removePreKey/...) and every decrypt runs inside
// addTransactionCapability's transaction, whose writes are only buffered
// mutations until commit. So stopping at any load, before any buffered write,
// or right after the decrypt (before the transaction commits) discards the
// whole ratchet step. `hasUsedKey` is therefore only set once the decrypt
// transaction has committed; a two-part message whose first part committed
// is finished on the old socket, as upstream.

// The decryption of one received message. All its parts share it:
// { isLeftToNextSocket(), hasUsedKey?, isStopped? }
const inboundDecryptions = new WeakMap()

// Event emitters of destroyed sockets, which nobody listens to. The fork has
// no ev.destroy(): a socket is destroyed when its event buffer actually
// removes all listeners (after the hold grace period), which is where this
// is marked.
const destroyedEmitters = new WeakSet()

const stopError = () => new Error('The socket was destroyed before the message was decrypted')

// Throws (and marks the message stopped) when the socket is destroyed and
// the server will send the message again, unless a key was already used up.
const assertNotStopped = (inbound) => {
    if (!inbound || inbound.hasUsedKey) return
    inbound.isStopped = inbound.isStopped || inbound.isLeftToNextSocket()
    if (inbound.isStopped) throw stopError()
}

// The store for one received message, which stops its decryption when the
// socket is destroyed. A read may have waited past that, so each one is
// followed by a check; a buffered write is preceded by one. Nothing else may
// use this store.
const stopWhenDestroyed = (store, inbound) => {
    const afterLoad = async (load) => {
        const value = await load()
        assertNotStopped(inbound)
        return value
    }
    const beforeWrite = async (write) => {
        assertNotStopped(inbound)
        return write()
    }
    return {
        ...store,
        loadSession: (id) => afterLoad(() => store.loadSession(id)),
        loadSenderKey: (id) => afterLoad(() => store.loadSenderKey(id)),
        loadPreKey: (id) => afterLoad(() => store.loadPreKey(id)),
        isTrustedIdentity: (identifier, identityKey) =>
            afterLoad(() => store.isTrustedIdentity(identifier, identityKey)),
        storeSession: (id, session) => beforeWrite(() => store.storeSession(id, session)),
        storeSenderKey: (id, key) => beforeWrite(() => store.storeSenderKey(id, key)),
        removePreKey: (id) => beforeWrite(() => store.removePreKey(id))
    }
}

module.exports = {
    inboundDecryptions,
    destroyedEmitters,
    assertNotStopped,
    stopWhenDestroyed
}
