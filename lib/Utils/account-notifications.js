"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { OnDemandLRU } = require("./bounded-lru")
const WABinary_1 = require("../WABinary")
// not ./generics: requiring it from here closes a load cycle through
// Utils/index -> Defaults -> Signal/libsignal and captures empty exports
const toNumber = (t) => {
    if (typeof t === 'number') return t
    if (t && typeof t === 'object') {
        if ('toNumber' in t) return t.toNumber()
        if ('low' in t && 'high' in t) return t.high * 4294967296 + (t.low >>> 0)
    }
    return Number(t)
}

// a whole number from an attribute, or `undefined` when it is missing or malformed; zero is a value
const readInt = (value) => {
    const parsed = value ? Number(value) : NaN
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

// reads the timer for new chats, or `undefined` when the node only says that it changed
const parseDisappearingMode = (node) => {
    const duration = readInt(node?.attrs?.duration)
    const timestamp = readInt(node?.attrs?.t)
    return duration === undefined || timestamp === undefined ? undefined : { duration, timestamp }
}

// the account settings with a new timer, or `undefined` when they already have it or a newer one
const withDisappearingMode = (settings = {}, { duration, timestamp }) => {
    const current = settings.defaultDisappearingMode
    const currentTimestamp = toNumber(current?.ephemeralSettingTimestamp)
    if (current && Number.isFinite(currentTimestamp)) {
        const isSame = currentTimestamp === timestamp && current.ephemeralExpiration === duration
        if (isSame || currentTimestamp > timestamp) return undefined
    }
    return {
        ...settings,
        defaultDisappearingMode: { ephemeralExpiration: duration, ephemeralSettingTimestamp: timestamp }
    }
}

// reads the `<modify>` of a contacts notification, or `undefined` when an address is missing or malformed
const parseNumberChange = (modify, t) => {
    const oldJid = WABinary_1.jidNormalizedUser(modify?.attrs?.old)
    const newJid = WABinary_1.jidNormalizedUser(modify?.attrs?.new)
    const isPn = (jid) => WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)
    if (!isPn(oldJid) || !isPn(newJid)) return undefined

    const oldLid = WABinary_1.jidNormalizedUser(modify.attrs.old_lid)
    const newLid = WABinary_1.jidNormalizedUser(modify.attrs.new_lid)
    const timestamp = readInt(t)
    return {
        oldJid,
        newJid,
        ...(WABinary_1.isLidUser(oldLid) && { oldLid }),
        ...(WABinary_1.isLidUser(newLid) && { newLid }),
        ...(timestamp !== undefined && { timestamp })
    }
}

// Makes the check that lets a change of an address through once, and never after a newer change of an address in it. The
// server can send a notification again, and an old one must not undo what came later.
const makeAddressChangeFilter = () => {
    // the time of the last change of each address; apart from `handled`, which would push them out
    const lastChanges = new OnDemandLRU(8192)
    const handled = new OnDemandLRU(2048)
    return (from, to, timestamp = 0, otherAddresses = []) => {
        const change = `${from}>${to}@${timestamp}`
        const addresses = [from, to, ...otherAddresses].filter(address => address !== undefined)
        if (handled.has(change) || addresses.some(address => timestamp < (lastChanges.get(address) ?? 0))) return undefined

        for (const address of addresses) lastChanges.set(address, timestamp)
        return () => {
            handled.set(change, true)
        }
    }
}

// reads the answer to `<get_user_disclosures>` (WASmaxUserNoticeGetDisclosuresRPC)
const parseAccountDisclosures = (reply) =>
    WABinary_1.getBinaryNodeChildren(reply, 'notice').flatMap(({ attrs }) => {
        if (!attrs?.id) return []
        const stage = readInt(attrs.stage)
        const timestamp = readInt(attrs.t)
        return [{
            id: attrs.id,
            ...(attrs.type && { type: attrs.type }),
            ...(stage !== undefined && { stage }),
            ...(attrs.version && { version: attrs.version }),
            ...(timestamp !== undefined && { timestamp })
        }]
    })

module.exports = { parseDisappearingMode, withDisappearingMode, parseNumberChange, makeAddressChangeFilter, parseAccountDisclosures }
