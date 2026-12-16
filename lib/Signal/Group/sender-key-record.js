"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

// lazy: generics pulls in Defaults -> libsignal -> Group, so a top-level
// require here makes deep imports of this file crash on the cycle
const bufferJsonReviver = () => require("../../Utils/generics").BufferJSON.reviver
const sender_key_state_1 = require("./sender-key-state")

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

class SenderKeyRecord {
    constructor(serialized) {
        this.MAX_STATES = 5
        this.senderKeyStates = []
        if (serialized) {
            if (!Array.isArray(serialized)) {
                throw new Error('Corrupt sender key record: expected an array of states')
            }
            for (const structure of serialized) {
                this.senderKeyStates.push(new sender_key_state_1.SenderKeyState(null, null, null, null, null, null, structure))
            }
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
        const existingIndex = this.senderKeyStates.findIndex(state => state.getKeyId() === id)
        if (existingIndex !== -1) {
            const existing = this.senderKeyStates[existingIndex]
            const sameSigningKey = signingKeyOf(existing).equals(
                Buffer.isBuffer(signatureKey) && signatureKey.length === 32
                    ? Buffer.concat([Buffer.from([0x05]), signatureKey])
                    : Buffer.from(signatureKey || [])
            )
            if (sameSigningKey && chainSeedOf(existing).length === 32) {
                // Same sender key re-distributed (every group send carries
                // a distribution) or an old distribution replayed: the
                // existing chain already derives everything this one
                // offers, plus retained skipped message keys. Replacing
                // it would roll the chain back / drop those keys.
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