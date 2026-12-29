"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
exports.flushEvents = void 0
// Original #3561: sends held events when the app didn't ask for it. A listener
// error is logged, so it doesn't stop what the library does next.
const flushEvents = (ev, logger) => {
    try {
        ev.flush()
    }
    catch (err) {
        logger.error({ err }, 'a listener failed on held events')
    }
}
exports.flushEvents = flushEvents
