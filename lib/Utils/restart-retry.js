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
 * closes over the same state) after a backoff delay. Any other close code is
 * left to the consumer. onSocket(sock) runs for every new socket so listeners
 * can be re-attached. Returns { sock, stop } — sock is a getter for the
 * current socket.
 *
 * F8: the restart budget only resets after the connection stayed open for
 * stableMs (a 515 -> open -> 515 loop cannot run forever), only this
 * helper's own listener is detached (consumer listeners, e.g. saveCreds,
 * are never removed), every timer is tracked and cancelled by stop(), and
 * a createSocket() that throws on a restart is retried within the same
 * budget instead of escaping as an unhandled throw in a timer.
 */
const withRestartRetry = (createSocket, { onSocket, onError, delayMs = 1000, maxRestarts = 10, stableMs = 60000 } = {}) => {
    if (typeof createSocket !== 'function') throw new TypeError('withRestartRetry requires a createSocket function')
    if (!Number.isFinite(delayMs) || delayMs < 0) throw new TypeError('delayMs must be a finite number >= 0')
    if (!Number.isInteger(maxRestarts) || maxRestarts < 0) throw new TypeError('maxRestarts must be an integer >= 0')
    if (!Number.isFinite(stableMs) || stableMs < 0) throw new TypeError('stableMs must be a finite number >= 0')
    let sock = null
    let stopped = false
    let restarts = 0
    let generation = 0
    const timers = new Set()
    const later = (fn, ms) => {
        const timer = setTimeout(() => { timers.delete(timer); fn() }, ms)
        timer.unref?.()
        timers.add(timer)
        return timer
    }
    const detach = (target, handler) => {
        try { (target.ev.off || target.ev.removeListener)?.call(target.ev, 'connection.update', handler) } catch {}
    }

    const scheduleRestart = () => {
        if (stopped || restarts >= maxRestarts) return false
        restarts += 1
        const backoff = Math.min(30000, delayMs * 2 ** (restarts - 1))
        later(() => start(false), backoff * (0.8 + Math.random() * 0.4))
        return true
    }

    const start = (initial) => {
        if (stopped) return
        const gen = ++generation
        let current
        try {
            current = createSocket()
        } catch (err) {
            if (initial) throw err
            onError?.(err)
            scheduleRestart()
            return
        }
        sock = current
        try {
            onSocket?.(current)
        } catch (err) {
            if (initial) throw err
            onError?.(err)
        }
        let stableTimer = null
        const handler = (u) => {
            if (stopped || gen !== generation) return
            if (u.connection === 'open') {
                if (stableTimer) { clearTimeout(stableTimer); timers.delete(stableTimer) }
                stableTimer = later(() => { stableTimer = null; restarts = 0 }, stableMs)
                return
            }
            if (u.connection !== 'close') return
            if (stableTimer) { clearTimeout(stableTimer); timers.delete(stableTimer); stableTimer = null }
            const code = u.lastDisconnect?.error?.output?.statusCode
            if (code !== 515 && code !== 516) return
            detach(current, handler)
            try { current.ws?.close?.() } catch {}
            scheduleRestart()
        }
        current.ev.on('connection.update', handler)
    }
    start(true)

    return {
        get sock() { return sock },
        stop() {
            stopped = true
            generation++
            for (const timer of timers) clearTimeout(timer)
            timers.clear()
            const current = sock
            sock = null
            if (!current) return
            // end() reports the close to consumer listeners itself; never
            // removeAllListeners() here (that ate saveCreds).
            try {
                if (typeof current.end === 'function') void current.end()
                else current.ws?.close?.()
            } catch {}
        }
    }
}
exports.withRestartRetry = withRestartRetry
