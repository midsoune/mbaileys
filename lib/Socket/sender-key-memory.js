"use strict"

// #3237 (partial): forget one device's group sender-key memory entry, matching on device number AND addressing
// namespace.
const { areJidsSameUser, isHostedLidUser, isLidUser, jidDecode, transferDevice } = require("../WABinary")

const isLidAddress = (jid) => !!isLidUser(jid) || !!isHostedLidUser(jid)

const isSameDevice = (memoryJid, deviceJid, alternateJid) =>
    [deviceJid, alternateJid].some(
        (device) =>
            !!device &&
            isLidAddress(memoryJid) === isLidAddress(device) &&
            areJidsSameUser(memoryJid, device) &&
            (jidDecode(memoryJid)?.device ?? 0) === (jidDecode(device)?.device ?? 0)
    )

// What to store for a group after forgetting `deviceJid`: the device stays listed with false (#3675); when it was
// not listed and no LID/PN mapping is known everyone is marked false, as it may be listed under an unknown address.
const forgetDeviceFromMemory = (memory, deviceJid, alternateJid) => {
    if (!memory || typeof memory !== "object") {
        return undefined
    }
    // a user-level mapping result carries no device: it is the same device
    // in the other addressing, so give it the requester's device number
    if (alternateJid && jidDecode(alternateJid)?.device === undefined) {
        alternateJid = transferDevice(deviceJid, alternateJid)
    }
    // #3675: the device stays listed with false, so the next message sends it the key
    // again and a later departure still replaces the key for it
    const entries = Object.entries(memory)
    const found = entries.some(([jid]) => isSameDevice(jid, deviceJid, alternateJid))
    if (found) {
        if (!entries.some(([jid, hasKey]) => hasKey && isSameDevice(jid, deviceJid, alternateJid))) {
            return undefined
        }
        return Object.fromEntries(entries.map(([jid, hasKey]) => [jid, hasKey && !isSameDevice(jid, deviceJid, alternateJid)]))
    }
    if (alternateJid) return undefined
    // not listed and no mapping: it may be listed under an address we can't match,
    // so everyone gets the key again, but all stay listed
    if (!entries.some(([, hasKey]) => hasKey)) return undefined
    return Object.fromEntries(entries.map(([jid]) => [jid, false]))
}

// Orders group sends against forgetGroupSenderKey for the same group without serializing sends against each other (the
// auth-key transaction already does that): a forget waits for in-flight group sends to finish marking sender-key memory, and…
const makeSenderKeyMemoryGate = () => {
    const gates = new Map()
    const getGate = (groupJid) => {
        let gate = gates.get(groupJid)
        if (!gate) {
            gate = { activeSends: 0, pendingForgets: 0, forgetChain: Promise.resolve(), sendWaiters: [] }
            gates.set(groupJid, gate)
        }
        return gate
    }
    const cleanup = (groupJid, gate) => {
        if (!gate.activeSends && !gate.pendingForgets && gates.get(groupJid) === gate) {
            gates.delete(groupJid)
        }
    }
    const enterSend = async (groupJid) => {
        const gate = getGate(groupJid)
        await gate.forgetChain
        gate.activeSends++
        let released = false
        return () => {
            if (released) return
            released = true
            gate.activeSends--
            if (!gate.activeSends) {
                for (const wake of gate.sendWaiters.splice(0)) wake()
            }
            cleanup(groupJid, gate)
        }
    }
    const runForget = async (groupJid, work) => {
        const gate = getGate(groupJid)
        gate.pendingForgets++
        const run = gate.forgetChain.then(async () => {
            while (gate.activeSends > 0) {
                await new Promise((resolve) => gate.sendWaiters.push(resolve))
            }
            return work()
        })
        gate.forgetChain = run.catch(() => {})
        try {
            return await run
        } finally {
            gate.pendingForgets--
            cleanup(groupJid, gate)
        }
    }
    return { enterSend, runForget }
}

module.exports = { isLidAddress, isSameDevice, forgetDeviceFromMemory, makeSenderKeyMemoryGate }
