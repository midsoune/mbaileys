"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.defaultReconnectPolicy = void 0

const Types_1 = require("../Types")

// Status codes after which reconnecting cannot help: the session is gone or another client took over.
const FATAL_STATUS_CODES = new Set([
    Types_1.DisconnectReason.loggedOut,
    Types_1.DisconnectReason.forbidden,
    Types_1.DisconnectReason.connectionReplaced,
    Types_1.DisconnectReason.multideviceMismatch
])

const MAX_BACKOFF_MS = 30_000

// A connection that was open this long worked, so there is no reason to wait (WhatsApp Web uses the same time) (#3522)
const STABLE_AFTER_MS = 10_000

// Status codes of a connection that was lost, or that the server ended without naming an error
const LOST_STATUS_CODES = new Set([Types_1.DisconnectReason.connectionClosed, Types_1.DisconnectReason.connectionLost])

/**
 * The reconnect policy for a socket that ended by itself. This fork's socket does not reconnect on its own, so a
 * caller that recreates the socket can ask this how long to wait first. The context is
 * `{ error, statusCode, initiatedBy ('local' | 'server' | 'transport'), attempt (1 for the first retry),
 * isLoggedIn, openForMs }`, where `openForMs` is how long the connection was open in ms (not set if it closed
 * before it opened).
 * - restart required (515, sent after pairing): reconnect at once
 * - logged out, forbidden, replaced by another client, multi-device mismatch: stop
 * - closed by `disconnect()` or `logout()`: stop
 * - not paired yet (for example the QR codes ran out): stop, so a QR loop does not run forever
 * - anything else: back off 1 s, 2 s, 4 s ... up to 30 s, plus up to 250 ms of jitter. The first attempt doesn't
 *   wait that 1 s if the connection was lost (408, 428) after it was open for 10 s (#3522)
 *
 * @returns how long to wait in milliseconds, or `false` to stop
 */
const defaultReconnectPolicy = ({ statusCode, initiatedBy, attempt, isLoggedIn, openForMs = 0 }) => {
    if (statusCode === Types_1.DisconnectReason.restartRequired) {
        return 0
    }

    if (initiatedBy === 'local' || (statusCode !== undefined && FATAL_STATUS_CODES.has(statusCode))) {
        return false
    }

    if (!isLoggedIn) {
        return false
    }

    const isLost = statusCode !== undefined && LOST_STATUS_CODES.has(statusCode)
    const isAtOnce = isLost && attempt === 1 && openForMs >= STABLE_AFTER_MS
    const backoff = isAtOnce ? 0 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5))
    return backoff + Math.floor(Math.random() * 250)
}
exports.defaultReconnectPolicy = defaultReconnectPolicy
