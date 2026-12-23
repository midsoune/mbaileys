"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const ws_1 = __importDefault(require("ws"))
const Defaults_1 = require("../../Defaults")
const types_1 = require("./types")

const CLOSE_GRACE_MS = 2000

class WebSocketClient extends types_1.AbstractSocketClient {
    constructor() {
        super(...arguments)
        this.socket = null
        /**
         * CONNECTION STABILITY: Store references to the event forwarding
         * functions so they can be removed from the native WebSocket when
         * the connection closes. Without this, the native socket holds
         * references to this.emit which prevents GC of the client.
         */
        this.socketListeners = new Map()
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
    async connect() {
        if (this.socket && this.socket.readyState !== ws_1.default.CLOSED) {
            return
        }
        // a remotely-closed socket was never nulled (close() is only
        // called on our own shutdown), so reconnecting on this client
        // used to no-op against the dead socket forever
        this.socket = null
        this.socketListeners.clear()
        this.socket = new ws_1.default(this.url, {
            origin: Defaults_1.DEFAULT_ORIGIN,
            headers: this.config.options?.headers,
            handshakeTimeout: this.config.connectTimeoutMs,
            timeout: this.config.connectTimeoutMs,
            agent: this.config.agent,
        })
        this.socket.setMaxListeners(0)
        // 'unexpected-response' is deliberately not forwarded: ws only aborts the handshake
        // (and emits 'error' + 'close') when nothing listens to it, so re-emitting it would
        // leave a non-101 upgrade stuck in CONNECTING forever
        const events = ['close', 'error', 'upgrade', 'message', 'open', 'ping', 'pong']
        for (const event of events) {
            const handler = (...args) => this.emit(event, ...args)
            this.socketListeners.set(event, handler)
            this.socket?.on(event, handler)
        }
    }
    async close() {
        const socket = this.socket
        if (!socket) {
            return
        }

        if (socket.readyState === ws_1.default.CLOSED) {
            if (this.socket === socket) {
                this.socket = null
            }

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
                socket.off('close', finish)
                for (const [event, handler] of this.socketListeners) {
                    socket.removeListener(event, handler)
                }
                this.socketListeners.clear()
                resolve()
            }

            // ws waits 30s for a peer's close frame before force-closing; on a half-open
            // TCP connection that stalls end()/reconnect for 30s. Terminate after a short grace window.
            const graceTimer = setTimeout(() => {
                socket.terminate()
                if (socket.readyState === ws_1.default.CLOSED) {
                    finish()
                }
            }, CLOSE_GRACE_MS)
            graceTimer.unref?.()

            socket.once('close', finish)
            // Forwarding listeners stay on until the socket actually
            // closes: removing them first swallowed the 'close' event,
            // so a direct ws.close() never reached socket.js's
            // ws.on('close') -> end() and no connection.update 'close'
            // was emitted (upstream forwards it). They are removed in
            // finish() below, once close has been delivered.
            socket.close()

            if (socket.readyState === ws_1.default.CLOSED) {
                finish()
            }
        })

        if (this.socket === socket) {
            this.socket = null
        }
    }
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
  WebSocketClient
}