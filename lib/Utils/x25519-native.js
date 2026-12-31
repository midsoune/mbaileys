"use strict"

// #3588: native X25519 key objects for the Noise handshake, reused across
// its three Diffie-Hellman steps instead of rebuilding them each time.
// Only on Bun: on Node this way needs more time for the first handshake of
// a process and keeps more memory, so Node keeps Curve.sharedKey.

const crypto = require("crypto")

// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const PKCS8_X25519_PREFIX = '302e020100300506032b656e04220420'
const SPKI_X25519_PREFIX = '302a300506032b656e032100'

const toDer = (prefix, key) => {
    const start = prefix.length / 2
    const der = Buffer.alloc(start + 32)
    der.write(prefix, 'hex')
    der.set(key, start)
    return der
}

const hasNativeX25519 =
    typeof process !== 'undefined' &&
    process.versions?.bun !== undefined &&
    typeof crypto.createPrivateKey === 'function' &&
    typeof crypto.createPublicKey === 'function' &&
    typeof crypto.diffieHellman === 'function'

const rawPublicKey32 = (publicKey) => {
    if (publicKey?.byteLength === 32) return publicKey
    if (publicKey?.byteLength === 33 && publicKey[0] === 0x05) return publicKey.subarray(1)
    return undefined
}

const toX25519PrivateKey = (privateKey) => {
    if (!hasNativeX25519 || privateKey?.byteLength !== 32) return undefined
    const der = toDer(PKCS8_X25519_PREFIX, privateKey)
    try {
        return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
    } catch {
        return undefined
    } finally {
        der.fill(0)
    }
}

const toX25519PublicKey = (publicKey) => {
    if (!hasNativeX25519) return undefined
    const raw = rawPublicKey32(publicKey)
    if (!raw) return undefined
    try {
        return crypto.createPublicKey({ key: toDer(SPKI_X25519_PREFIX, raw), format: 'der', type: 'spki' })
    } catch {
        return undefined
    }
}

// Providers can expose the crypto API without supporting X25519. Let the
// caller fall back so invalid inputs still produce the same errors.
const nativeX25519SharedKey = (privateKey, publicKey) => {
    if (!privateKey || !publicKey) return undefined
    try {
        return crypto.diffieHellman({ privateKey, publicKey })
    } catch {
        return undefined
    }
}

module.exports = { nativeX25519SharedKey, toX25519PrivateKey, toX25519PublicKey }
