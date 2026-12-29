"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const events_1 = require("events")

// The attributes that `CB:` listeners look at, by stanza tag, with '' for the first child. Only names with these have to
// be made for a frame. All sockets share it, as they listen to nearly the same, and nothing is taken out again: one too
// many only means that a few names are made for nothing. So that it can't grow forever, it is given up when there are
// more than any bot needs, and every name is made from then on. (#3448)
const watchedAttributes = new Map()
let watchedCount = 0
const MAX_WATCHED = 1_000
// True once there were more, so that a frame needs all its names
let isEveryNameWatched = false

const NO_ATTRIBUTES = new Set()

const noteListener = (event) => {
    if (isEveryNameWatched || typeof event !== 'string' || !event.startsWith('CB:')) return
    // CB:tag,attribute:value,child
    const tagEnd = event.indexOf(',')
    if (tagEnd < 0) return
    const tag = event.slice(3, tagEnd)
    const name = /[^:,]*/.exec(event.slice(tagEnd + 1))[0]
    const attributes = watchedAttributes.get(tag) ?? new Set()
    if (attributes.has(name)) return
    watchedAttributes.set(tag, attributes.add(name))
    if (++watchedCount > MAX_WATCHED) {
        isEveryNameWatched = true
        watchedAttributes.clear()
    }
}

// The attributes of this stanza that a `CB:` listener may look at. `undefined` if it can be any.
const getWatchedAttributes = (tag) => {
    // a listener's name doesn't tell where a tag with a comma ends
    if (isEveryNameWatched || tag.includes(',')) return undefined
    return watchedAttributes.get(tag) ?? NO_ATTRIBUTES
}

class AbstractSocketClient extends events_1.EventEmitter {
    // Called when an async listener on this client rejects. Stanza listeners are async, and without this a rejection is
    // unhandled, which ends the process on default Node.
    // Whether the connection was lost/closed by the server, as opposed to closed from this side (#3373).
    get hasFailed() {
        return false
    }
    constructor(url, config) {
        super({ captureRejections: true })
        this.url = url
        this.config = config
        this.setMaxListeners(0)
    }
    // `once` and `prependOnceListener` go through these too
    on(event, listener) {
        noteListener(event)
        return super.on(event, listener)
    }
    addListener(event, listener) {
        noteListener(event)
        return super.addListener(event, listener)
    }
    prependListener(event, listener) {
        noteListener(event)
        return super.prependListener(event, listener)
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
  AbstractSocketClient,
  getWatchedAttributes
}
// a live binding, as the flag flips for the whole process once too many names were noted
Object.defineProperty(module.exports, 'isEveryNameWatched', { enumerable: true, get: () => isEveryNameWatched })