"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.withRestartRetry = void 0

/**
 * Pairing always ends with a 515 (restartRequired) close: WhatsApp expects
 * the client to recreate the socket with the SAME auth state and reconnect.
 * Consumers that only create the socket once stop there and never connect.
 *
 * withRestartRetry owns that loop: it calls createSocket(), and whenever the
 * socket closes with 515/516 it recreates it (same auth, because createSocket
 * closes over the same state) after a short delay. Any other close code is
 * left to the consumer. onSocket(sock) runs for every new socket so listeners
 * can be re-attached. Returns { sock, stop } — sock is a getter for the
 * current socket.
 */
const withRestartRetry = (createSocket, { onSocket, delayMs = 1000, maxRestarts = 10 } = {}) => {
    let sock = null
    let stopped = false
    let restarts = 0
    let timer = null

    const start = () => {
        if (stopped) return
        sock = createSocket()
        onSocket?.(sock)
        sock.ev.on('connection.update', (u) => {
            if (u.connection !== 'close' || stopped) return
            const code = u.lastDisconnect?.error?.output?.statusCode
            if ((code === 515 || code === 516) && restarts < maxRestarts) {
                restarts += 1
                try { sock.ev.removeAllListeners?.() } catch {}
                try { sock.ws?.close?.() } catch {}
                timer = setTimeout(start, delayMs)
            }
        })
        sock.ev.on('connection.update', (u) => {
            if (u.connection === 'open') restarts = 0
        })
    }
    start()

    return {
        get sock() { return sock },
        stop() {
            stopped = true
            if (timer) clearTimeout(timer)
            try { sock?.ev?.removeAllListeners?.() } catch {}
            try { sock?.ws?.close?.() } catch {}
        }
    }
}
exports.withRestartRetry = withRestartRetry
