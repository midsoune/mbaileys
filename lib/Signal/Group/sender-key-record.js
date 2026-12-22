"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

// lazy: generics pulls in Defaults -> libsignal -> Group, so a top-level
// require here makes deep imports of this file crash on the cycle
const bufferJsonReviver = () => require("../../Utils/generics").BufferJSON.reviver
const sender_key_state_1 = require("./sender-key-state")
const sender_chain_key_1 = require("./sender-chain-key")

const MAX_STATES = 5
const MAX_MESSAGE_KEYS = 2000
// How far a redistribution may be from the stored chain and still be
// derive-compared against it (same bound GroupCipher puts on future
// iterations). Beyond it we cannot afford the HMAC walk.
const MAX_DERIVE_DISTANCE = 2000

const signingKeyOf = (state) => {
    try {
        return state.getSigningKeyPublic()
    } catch {
        return Buffer.alloc(0)
    }
}
const chainSeedOf = (state) => {
    try {
        return state.getSenderChainKey().getSeed()
    } catch {
        return Buffer.alloc(0)
    }
}
const toSeedBuffer = (value) => {
    if (Buffer.isBuffer(value)) {
        return value
    }
    if (value instanceof Uint8Array || Array.isArray(value)) {
        return Buffer.from(value)
    }
    // {type:'Buffer',data:[...]} from a store that JSON-parsed without
    // the Buffer reviver
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) {
        return Buffer.from(value.data)
    }
    return null
}
// A stored state is usable only with a real 32-byte chain seed, a real
// signing key and sane counters. Anything else is corrupt/poisoned:
// keeping it meant decrypting with known keys (empty seed) or never
// decrypting again (garbage signing key), and a legitimate
// redistribution could not displace it. Drop it on load so the next
// redistribution starts clean; valid sibling states are untouched.
const sanitizeState = (state) => {
    if (!Number.isInteger(state.getKeyId()) || state.getKeyId() < 0) {
        return null
    }
    const rawStructure = state.getStructure()
    for (const [section, field] of [['senderChainKey', 'seed'], ['senderSigningKey', 'public'], ['senderSigningKey', 'private']]) {
        const normalized = rawStructure[section] && toSeedBuffer(rawStructure[section][field])
        if (normalized) {
            rawStructure[section][field] = normalized
        }
    }
    try {
        state.getSenderChainKey() // throws on bad iteration / seed length
    } catch {
        return null
    }
    const signingPublic = signingKeyOf(state)
    if (signingPublic.length !== 33 || signingPublic[0] !== 0x05) {
        return null
    }
    const signingPrivate = state.getSigningKeyPrivate()
    if (signingPrivate !== undefined && signingPrivate.length !== 32) {
        return null
    }
    // Enforce the message-key cap on load too, not only on add: a
    // crafted/corrupt record could otherwise pin unbounded memory.
    // Keep the newest entries; drop malformed ones.
    const structure = state.getStructure()
    const rawKeys = Array.isArray(structure.senderMessageKeys)
        ? structure.senderMessageKeys.slice(-MAX_MESSAGE_KEYS * 2)
        : []
    const byIteration = new Map()
    for (const entry of rawKeys) {
        const seed = entry && toSeedBuffer(entry.seed)
        if (entry && Number.isInteger(entry.iteration) && entry.iteration >= 0 && seed && seed.length === 32) {
            byIteration.set(entry.iteration, { iteration: entry.iteration, seed })
        }
    }
    structure.senderMessageKeys = [...byIteration.values()]
        .sort((a, b) => a.iteration - b.iteration)
        .slice(-MAX_MESSAGE_KEYS)
    return state
}

class SenderKeyRecord {
    constructor(serialized) {
        this.MAX_STATES = MAX_STATES
        this.senderKeyStates = []
        if (serialized) {
            if (!Array.isArray(serialized)) {
                throw new Error('Corrupt sender key record: expected an array of states')
            }
            // Enforce MAX_STATES on load: scan newest-first and stop
            // once enough valid states are collected (bounded work even
            // for a record with a huge number of stored states).
            const collected = []
            let scanned = 0
            for (let i = serialized.length - 1; i >= 0 && collected.length < MAX_STATES && scanned < 100; i--, scanned++) {
                const structure = serialized[i]
                if (!structure || typeof structure !== 'object') {
                    continue
                }
                const state = sanitizeState(new sender_key_state_1.SenderKeyState(null, null, null, null, null, null, structure))
                if (state) {
                    collected.push(state)
                }
            }
            this.senderKeyStates = collected.reverse()
            this.dedupeStates()
        }
    }
    // Records written before duplicate-keyId handling could hold several
    // states with the same id; getSenderKeyState returned the OLDEST, so
    // decryption ran on a stale chain. Collapse each id to its most
    // advanced state, merging skipped message keys from the duplicates.
    dedupeStates() {
        const byId = new Map()
        for (const state of this.senderKeyStates) {
            const existing = byId.get(state.getKeyId())
            if (!existing) {
                byId.set(state.getKeyId(), state)
                continue
            }
            const winner = state.getSenderChainKey().getIteration() >= existing.getSenderChainKey().getIteration()
                ? state
                : existing
            const loser = winner === state ? existing : state
            const winnerKeys = winner.getStructure().senderMessageKeys
            const seen = new Set(winnerKeys.map(key => key.iteration))
            for (const key of loser.getStructure().senderMessageKeys) {
                if (!seen.has(key.iteration)) {
                    winnerKeys.push(key)
                    seen.add(key.iteration)
                }
            }
            winnerKeys.sort((a, b) => a.iteration - b.iteration)
            if (winnerKeys.length > MAX_MESSAGE_KEYS) {
                winnerKeys.splice(0, winnerKeys.length - MAX_MESSAGE_KEYS)
            }
            byId.set(state.getKeyId(), winner)
        }
        this.senderKeyStates = [...byId.values()]
    }
    isEmpty() {
        return this.senderKeyStates.length === 0
    }
    getSenderKeyState(keyId) {
        if (keyId === undefined && this.senderKeyStates.length) {
            return this.senderKeyStates[this.senderKeyStates.length - 1]
        }
        // newest match, never the oldest duplicate
        for (let i = this.senderKeyStates.length - 1; i >= 0; i--) {
            if (this.senderKeyStates[i].getKeyId() === keyId) {
                return this.senderKeyStates[i]
            }
        }
        return undefined
    }
    addSenderKeyState(id, iteration, chainKey, signatureKey) {
        if (!Number.isInteger(id) || id < 0) {
            throw new Error('Invalid sender key state: bad key id')
        }
        if (!Number.isInteger(iteration) || iteration < 0) {
            throw new Error('Invalid sender key state: bad iteration')
        }
        if (!Buffer.isBuffer(chainKey) || chainKey.length !== 32) {
            throw new Error('Invalid sender key state: chain key must be 32 bytes')
        }
        if (!Buffer.isBuffer(signatureKey) ||
            !(signatureKey.length === 32 || (signatureKey.length === 33 && signatureKey[0] === 0x05))) {
            throw new Error('Invalid sender key state: signing key must be 32 bytes (or 33 with 0x05 prefix)')
        }
        const existingIndex = this.senderKeyStates.findIndex(state => state.getKeyId() === id)
        if (existingIndex !== -1) {
            const existing = this.senderKeyStates[existingIndex]
            const sameSigningKey = signingKeyOf(existing).equals(
                signatureKey.length === 32
                    ? Buffer.concat([Buffer.from([0x05]), signatureKey])
                    : signatureKey
            )
            const existingSeed = chainSeedOf(existing)
            if (sameSigningKey && existingSeed.length === 32) {
                const existingIteration = existing.getSenderChainKey().getIteration()
                const distance = Math.abs(iteration - existingIteration)
                if (distance > MAX_DERIVE_DISTANCE && iteration < existingIteration) {
                    // Far-behind replay: cannot derive-compare, and
                    // rolling the chain back that far would re-derive
                    // long-consumed message keys. Ignore it.
                    return
                }
                if (distance <= MAX_DERIVE_DISTANCE) {
                    // Derive the earlier chain forward to the later
                    // iteration and compare seeds. Equal = same chain
                    // (the normal every-send redistribution, or an old
                    // replay): keep the stored state, it already
                    // derives everything offered plus retained skipped
                    // keys. Different = the stored chain is poisoned /
                    // corrupt, and this authenticated redistribution is
                    // the legitimate one: replace it (below) instead of
                    // ignoring it forever.
                    let earlier = iteration <= existingIteration
                        ? new sender_chain_key_1.SenderChainKey(iteration, chainKey)
                        : existing.getSenderChainKey()
                    const laterSeed = iteration <= existingIteration ? existingSeed : chainKey
                    while (earlier.getIteration() < Math.max(iteration, existingIteration)) {
                        earlier = earlier.getNext()
                    }
                    if (earlier.getSeed().equals(laterSeed)) {
                        return
                    }
                    // Poisoned stored chain. Build the replacement from
                    // the redistribution, advanced to the stored
                    // iteration when the redistribution is behind, so
                    // the chain never rolls back; skipped keys derived
                    // from the poisoned chain at/after the
                    // redistribution iteration are dropped, older ones
                    // (predating it) are kept.
                    let replacementChain = new sender_chain_key_1.SenderChainKey(iteration, chainKey)
                    const skipped = []
                    while (replacementChain.getIteration() < existingIteration) {
                        const messageKey = replacementChain.getSenderMessageKey()
                        skipped.push({ iteration: messageKey.getIteration(), seed: messageKey.getSeed() })
                        replacementChain = replacementChain.getNext()
                    }
                    const replacement = new sender_key_state_1.SenderKeyState(
                        id, replacementChain.getIteration(), replacementChain.getSeed(), null, signatureKey)
                    const kept = existing.getStructure().senderMessageKeys
                        .filter(key => key.iteration < iteration)
                    const byIteration = new Map()
                    for (const key of [...kept, ...skipped]) {
                        byIteration.set(key.iteration, key)
                    }
                    replacement.getStructure().senderMessageKeys = [...byIteration.values()]
                        .sort((a, b) => a.iteration - b.iteration)
                        .slice(-MAX_MESSAGE_KEYS)
                    this.senderKeyStates.splice(existingIndex, 1)
                    this.senderKeyStates.push(replacement)
                    if (this.senderKeyStates.length > this.MAX_STATES) {
                        this.senderKeyStates.shift()
                    }
                    return
                }
                // Redistribution far ahead of a stored chain that can no
                // longer reach current messages anyway: fall through to
                // replace, keeping retained skipped keys.
                const replacement = new sender_key_state_1.SenderKeyState(id, iteration, chainKey, null, signatureKey)
                replacement.getStructure().senderMessageKeys =
                    existing.getStructure().senderMessageKeys.slice(-MAX_MESSAGE_KEYS)
                this.senderKeyStates.splice(existingIndex, 1)
                this.senderKeyStates.push(replacement)
                if (this.senderKeyStates.length > this.MAX_STATES) {
                    this.senderKeyStates.shift()
                }
                return
            }
            // Same id but a different signing key (rotation or id
            // collision), or a corrupt existing seed: replace, newest last.
            this.senderKeyStates.splice(existingIndex, 1)
        }
        this.senderKeyStates.push(new sender_key_state_1.SenderKeyState(id, iteration, chainKey, null, signatureKey))
        if (this.senderKeyStates.length > this.MAX_STATES) {
            this.senderKeyStates.shift()
        }
    }
    setSenderKeyState(id, iteration, chainKey, keyPair) {
        if (!Number.isInteger(id) || id < 0) {
            throw new Error('Invalid sender key state: bad key id')
        }
        if (!Number.isInteger(iteration) || iteration < 0) {
            throw new Error('Invalid sender key state: bad iteration')
        }
        if (!Buffer.isBuffer(chainKey) || chainKey.length !== 32) {
            throw new Error('Invalid sender key state: chain key must be 32 bytes')
        }
        this.senderKeyStates.length = 0
        this.senderKeyStates.push(new sender_key_state_1.SenderKeyState(id, iteration, chainKey, keyPair))
    }
    serialize() {
        return this.senderKeyStates.map(state => state.getStructure())
    }
    static deserialize(data) {
        let parsed
        if (typeof data === 'string') {
            parsed = JSON.parse(data, bufferJsonReviver())
        }
        else if (data instanceof Uint8Array) {
            const str = Buffer.from(data).toString('utf-8')
            parsed = JSON.parse(str, bufferJsonReviver())
        }
        else {
            parsed = data
            // object input from a store that already JSON-parsed without
            // the Buffer reviver: seeds arrive as {type:'Buffer',data}
            const seed = Array.isArray(parsed) && parsed[0]?.senderChainKey?.seed
            if (seed && !Buffer.isBuffer(seed) && !(seed instanceof Uint8Array)) {
                parsed = JSON.parse(JSON.stringify(parsed), bufferJsonReviver())
            }
        }
        if (parsed !== null && parsed !== undefined && !Array.isArray(parsed)) {
            throw new Error('Corrupt sender key record: expected an array of states')
        }
        return new SenderKeyRecord(parsed)
    }
}

module.exports = {
  SenderKeyRecord
}
