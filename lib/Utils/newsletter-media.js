"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

// Port of upstream Baileys 7.1.1 PR #2992 (src/Utils/newsletter-media.ts),
// adapted to CommonJS. Upstream defines newsletterAckKey in
// Socket/messages-send.ts; it lives here instead because messages-send.js
// is outside this port's edit scope — the reported messages-send.js hunks
// import it from here, so there is exactly one definition.

// The upload handle belongs to the publish stanza and has no protobuf field.
// Key it by the media payload, which survives protobuf message wrapper creation.
// The upload paths are recorded so a handle is not reused after the payload's upload changes.

const newsletterMediaHandles = new WeakMap()

const uploadPaths = (payload) => ({
    directPath: 'directPath' in payload ? payload.directPath : undefined,
    url: 'url' in payload ? payload.url : undefined
})

const registerNewsletterMediaHandle = (payload, handle) => {
    newsletterMediaHandles.set(payload, { handle, ...uploadPaths(payload) })
}

/** True when `payload` still points at the upload recorded in `entry`. */
const isSameNewsletterUpload = (entry, payload) => {
    const { directPath, url } = uploadPaths(payload)
    // Both paths must match, so a path added or changed after the upload also drops the handle.
    return (
        !!(entry.directPath || entry.url) &&
        (entry.directPath ?? undefined) === (directPath ?? undefined) &&
        (entry.url ?? undefined) === (url ?? undefined)
    )
}

/** Key for the pending-ACK map and the server-ID cache: [channel JID, client message ID]. */
const newsletterAckKey = (jid, id) => JSON.stringify([jid, id])

module.exports = {
    newsletterMediaHandles,
    registerNewsletterMediaHandle,
    isSameNewsletterUpload,
    newsletterAckKey
}
