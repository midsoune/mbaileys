"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
exports.sendDueEvents = exports.registerDueEvents = void 0
// #3518: how to send the events that only wait for the short delay of their event buffer, by event emitter. Not a method
// of the emitter, because apps can implement that type themselves.
const dueEvents = new WeakMap()
const registerDueEvents = (ev, send, whenSent) => {
    dueEvents.set(ev, { send, whenSent })
}
exports.registerDueEvents = registerDueEvents
// Sends the held events now if they only wait for that delay. Does nothing while anything still holds them back.
const sendDueEvents = (ev) => { var _a; return (_a = dueEvents.get(ev)) === null || _a === void 0 ? void 0 : _a.send() }
exports.sendDueEvents = sendDueEvents
// #3604: waits until the app got the event that was just emitted. Gives nothing if it was not held back.
const whenEventSent = (ev) => { var _a; return (_a = dueEvents.get(ev)) === null || _a === void 0 ? void 0 : _a.whenSent() }
exports.whenEventSent = whenEventSent
