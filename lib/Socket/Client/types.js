"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const events_1 = require("events")

class AbstractSocketClient extends events_1.EventEmitter {
    /**
     * Called when an async listener on this client rejects. Stanza listeners are async,
     * and without this a rejection is unhandled, which ends the process on default Node.
     */
    /** Whether the connection was lost/closed by the server, as opposed to closed from this side (#3373). */
    get hasFailed() {
        return false
    }
    constructor(url, config) {
        super({ captureRejections: true })
        this.url = url
        this.config = config
        this.setMaxListeners(0)
    }
    [events_1.captureRejectionSymbol](err, event) {
        if (this.onListenerError) {
            this.onListenerError(err, event)
        } else {
            this.emit('error', err)
        }
    }
}

module.exports = {
  AbstractSocketClient
}