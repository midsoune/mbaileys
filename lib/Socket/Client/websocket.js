"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const ws_1 = __importDefault(require("ws"))
const Defaults_1 = require("../../Defaults")
const types_1 = require("./types")

const CLOSE_GRACE_MS = 2000

// F28: explicit WebSocket contract. Only these webSocketOptions keys are honoured; anything else throws instead of being
// silently ignored.
const WS_OPTION_KEYS = new Set(['headers', 'agent', 'origin', 'perMessageDeflate', 'maxPayload', 'handshakeTimeout', 'protocol'])

const validateWebSocketConfig = (url, config = {}) => {
    const parsed = url instanceof URL ? url : new URL(String(url))
    if (parsed.protocol === 'ws:') {
        if (config.allowInsecureWebSocket !== true) {
            throw new Error('waWebSocketUrl must use wss:// (set allowInsecureWebSocket: true only for a local test server)')
        }
    } else if (parsed.protocol !== 'wss:') {
        throw new Error(`waWebSocketUrl must use wss://, got ${parsed.protocol}//`)
    }
    const opts = config.webSocketOptions ?? {}
    if (typeof opts !== 'object' || opts === null || Array.isArray(opts)) {
        throw new TypeError('webSocketOptions must be an object')
    }
    for (const key of Object.keys(opts)) {
        if (!WS_OPTION_KEYS.has(key)) {
            throw new TypeError(`webSocketOptions.${key} is not supported (allowed: ${[...WS_OPTION_KEYS].join(', ')})`)
        }
    }
    if (opts.maxPayload !== undefined && (!Number.isSafeInteger(opts.maxPayload) || opts.maxPayload <= 0)) {
        throw new TypeError('webSocketOptions.maxPayload must be a positive integer number of bytes')
    }
    if (opts.handshakeTimeout !== undefined && (!Number.isFinite(opts.handshakeTimeout) || opts.handshakeTimeout <= 0)) {
        throw new TypeError('webSocketOptions.handshakeTimeout must be a positive number of milliseconds')
    }
    return opts
}

class WebSocketClient extends types_1.AbstractSocketClient {
    constructor(url, config) {
        validateWebSocketConfig(url, config)
        super(url, config)
        this.socket = null
        // CONNECTION STABILITY: Store references to the event forwarding functions so they can be removed from the native
        // WebSocket when the connection closes.
        this.socketListeners = new Map()
        // the socket that this side closed while it still worked (#3373)
        this.closedHere = undefined
        // the last connection failed, and its socket is already gone (#3378)
        this.hadFailed = false
        // ws close code/reason of the last close, for 428 diagnostics
        this.lastClose = undefined
        // in-flight connect()/close(), so concurrent callers share one (H4)
        this.connectPromise = null
        this.closePromise = null
        this.closingSocket = null
    }
    get isOpen() {
        return this.socket?.readyState === ws_1.default.OPEN
    }
    get isClosed() {
        return this.socket?.readyState === ws_1.default.CLOSED
    }
    get isClosing() {
        return this.socket?.readyState === ws_1.default.CLOSING
    }
    get isConnecting() {
        return this.socket?.readyState === ws_1.default.CONNECTING
    }
    get hasFailed() {
        const socket = this.socket
        if (!socket) {
            return this.hadFailed
        }
        if (socket === this.closedHere) {
            return false
        }
        // On Node a failed write shows on the TCP socket before the WebSocket reports it.
        const tcp = socket._socket
        return socket.readyState !== ws_1.default.OPEN || tcp?.writable === false
    }
    async connect() {
        // Concurrent connect() calls share the one attempt; without this, two calls queued behind a CLOSING socket would each
        // create a socket and leak the first.
        if (this.connectPromise) {
            return this.connectPromise
        }
        const promise = this.connectOnce()
        this.connectPromise = promise
        try {
            await promise
        }
        finally {
            if (this.connectPromise === promise) {
                this.connectPromise = null
            }
        }
    }
    async connectOnce() {
        // H4: while the old socket is CLOSING, wait for it to finish and then really connect. The old code returned at once, so
        // the caller believed a reconnect had started when none existed.
        while (this.socket && this.socket.readyState !== ws_1.default.CLOSED) {
            if (this.socket.readyState !== ws_1.default.CLOSING) {
                return
            }
            await this.waitForSocketClose(this.socket)
        }
        // a remotely-closed socket was never nulled (close() is only called on our own shutdown), so reconnecting on this client
        // used to no-op against the dead socket forever
        this.socket = null
        this.socketListeners.clear()
        this.hadFailed = false
        this.lastClose = undefined
        this.socket = new ws_1.default(this.url, {
            origin: Defaults_1.DEFAULT_ORIGIN,
            headers: this.config.options?.headers,
            handshakeTimeout: this.config.connectTimeoutMs,
            timeout: this.config.connectTimeoutMs,
            agent: this.config.agent,
            // F9: explicit cap, aligned with the noise handler's 10MB
            // accumulation budget (ws defaults to 100MB)
            maxPayload: this.config.webSocketOptions?.maxPayload ?? 16 * 1024 * 1024,
        })
        this.socket.setMaxListeners(0)
        // 'unexpected-response' is deliberately not forwarded: ws only aborts the handshake (and emits 'error' + 'close') when
        // nothing listens to it, so re-emitting it would leave a non-101 upgrade stuck in CONNECTING forever
        this.socket.on('close', (code, reason) => {
            this.lastClose = { code, reason: reason?.toString() || undefined }
        })
        const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong']
        for (const event of events) {
            const handler = (...args) => this.emit(event, ...args)
            this.socketListeners.set(event, handler)
            this.socket?.on(event, handler)
        }
    }
    // Resolves once `socket` is CLOSED, terminating it if the peer never answers the close frame.
    async waitForSocketClose(socket) {
        if (this.closePromise && this.closingSocket === socket) {
            await this.closePromise
            return
        }
        await new Promise(resolve => {
            let settled = false
            const finish = () => {
                if (settled) {
                    return
                }
                settled = true
                clearTimeout(graceTimer)
                socket.off?.('close', finish)
                resolve()
            }
            const graceTimer = setTimeout(() => {
                try {
                    socket.terminate?.()
                }
                catch { }
                finish()
            }, CLOSE_GRACE_MS)
            graceTimer.unref?.()
            socket.once('close', finish)
            if (socket.readyState === ws_1.default.CLOSED) {
                finish()
            }
        })
        if (this.socket === socket) {
            this.socket = null
        }
    }
    async close() {
        // Concurrent close() calls share the one shutdown, and connect()
        // queued behind a CLOSING socket awaits this same promise (H4).
        if (this.closePromise) {
            return this.closePromise
        }
        const promise = this.closeOnce()
        this.closePromise = promise
        try {
            await promise
        }
        finally {
            if (this.closePromise === promise) {
                this.closePromise = null
                this.closingSocket = null
            }
        }
    }
    async closeOnce() {
        const socket = this.socket
        if (!socket) {
            return
        }
        this.closingSocket = socket

        // #3378: still tell after close() whether the peer ended it
        this.hadFailed = this.hasFailed

        if (socket.readyState === ws_1.default.CLOSED) {
            if (this.socket === socket) {
                for (const [event, handler] of this.socketListeners) {
                    socket.removeListener(event, handler)
                }
                this.socketListeners.clear()
                this.socket = null
            }

            return
        }

        if (socket.readyState === ws_1.default.OPEN) {
            this.closedHere = socket
        }

        await new Promise((resolve, reject) => {
            let settled = false
            const finish = () => {
                if (settled) {
                    return
                }

                settled = true
                clearTimeout(graceTimer)
                socket.off('close', finish)
                // only clear the forwarding map while it still belongs to
                // this socket, never a newer connection's listeners
                if (this.socket === socket) {
                    for (const [event, handler] of this.socketListeners) {
                        socket.removeListener(event, handler)
                    }
                    this.socketListeners.clear()
                }
                resolve()
            }

            // #3624: if close/terminate throws, reject and force the socket down instead of hanging
            const tryClose = (method) => {
                try {
                    socket[method]()
                } catch (err) {
                    if (!settled) {
                        settled = true
                        clearTimeout(graceTimer)
                        socket.off('close', finish)
                        reject(err)
                    }
                    if (method === 'close') {
                        try { socket.terminate() } catch { }
                    }
                    return
                }
                if (socket.readyState === ws_1.default.CLOSED) {
                    finish()
                }
            }

            // ws waits 30s for a peer's close frame before force-closing; on a half-open
            // TCP connection that stalls end()/reconnect for 30s. Terminate after a short grace window.
            const graceTimer = setTimeout(() => tryClose('terminate'), CLOSE_GRACE_MS)
            graceTimer.unref?.()

            socket.once('close', finish)
            // Forwarding listeners stay on until the socket actually closes: removing them first swallowed the 'close' event, so a
            // direct ws.close() never reached socket.js's ws.on('close') -> end() and no connection.update 'close' was emitted (upstream…
            tryClose('close')
        })

        if (this.socket === socket) {
            this.socket = null
        }
        if (this.closedHere === socket) {
            this.closedHere = undefined
        }
    }
    pause() { try { this.socket?.pause?.() } catch {} }
    resume() { try { this.socket?.resume?.() } catch {} }
    send(str, cb) {
        if (!this.socket) {
            // the callback must fire, or a promisified send hangs forever
            cb?.(new Error('WebSocket is not open'))
            return false
        }

        this.socket.send(str, cb)
        return true
    }
}

module.exports = {
  WebSocketClient,
  validateWebSocketConfig
}