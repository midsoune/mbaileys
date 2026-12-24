"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
exports.computeSecurityCode = exports.securityCodeFingerprint = exports.encodeSecurityCodeQr = void 0
const crypto_1 = require("crypto")

const normalizeIdentityKey = (key) => {
    let buf = Buffer.isBuffer(key) ? key : Buffer.from(key)
    if (buf.length === 33 && buf[0] === 5) buf = buf.subarray(1)
    if (buf.length !== 32) throw new TypeError('identity key must be 32 bytes (or 33 with 0x05 prefix)')
    return Buffer.from(buf)
}
const sortedKeyBytes = (identityKeys) => {
    if (!Array.isArray(identityKeys) || !identityKeys.length) throw new TypeError('identityKeys must be a non-empty array')
    const keys = identityKeys.map(normalizeIdentityKey).sort(Buffer.compare)
    // Signal logical identity: serialized (0x05-prefixed) keys, sorted, concatenated
    return Buffer.concat(keys.map(k => Buffer.concat([Buffer.from([5]), k])))
}
/** 30-digit Signal/WhatsApp fingerprint half for one logical identity. */
const securityCodeFingerprint = (identifier, identityKeys) => {
    const keyBytes = sortedKeyBytes(identityKeys)
    let hash = (0, crypto_1.createHash)('sha512').update(Buffer.from([0])).update(keyBytes).update(String(identifier)).digest()
    for (let i = 1; i < 5200; i++) {
        hash = (0, crypto_1.createHash)('sha512').update(hash).update(keyBytes).digest()
    }
    let digits = ''
    for (let i = 0; i < 30; i += 5) {
        digits += String(Number(hash.readBigUInt64BE(i) >> 24n) % 100000).padStart(5, '0')
    }
    return digits
}
exports.securityCodeFingerprint = securityCodeFingerprint

const varint = (n) => {
    const out = []
    do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b) } while (n)
    return Buffer.from(out)
}
const fieldBytes = (num, buf) => Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf])
const fieldVarint = (num, n) => Buffer.concat([varint(num << 3), varint(n)])
const logicalFingerprint = ({ identifier, identityKeys, lid, username }) => {
    const parts = [fieldBytes(1, sortedKeyBytes(identityKeys))]
    if (identifier) parts.push(fieldBytes(2, Buffer.from(String(identifier))))
    if (lid) parts.push(fieldBytes(3, Buffer.from(String(lid))))
    if (username) parts.push(fieldBytes(4, Buffer.from(String(username))))
    parts.push(fieldVarint(5, 0))
    return Buffer.concat(parts)
}
/** WhatsApp security-code QR payload (protobuf bytes; render as a binary QR). */
const encodeSecurityCodeQr = (local, remote) => Buffer.concat([
    fieldVarint(1, 0),
    fieldBytes(2, logicalFingerprint(local)),
    fieldBytes(3, logicalFingerprint(remote))
])
exports.encodeSecurityCodeQr = encodeSecurityCodeQr

const computeSecurityCode = (local, remote) => {
    const localDigits = securityCodeFingerprint(local.identifier, local.identityKeys)
    const remoteDigits = securityCodeFingerprint(remote.identifier, remote.identityKeys)
    // Same code on both phones: halves sorted, not local-first
    const code = [localDigits, remoteDigits].sort().join('')
    const qrPayload = encodeSecurityCodeQr(local, remote)
    return {
        code,
        groups: code.match(/.{5}/g),
        localDigits,
        remoteDigits,
        qrPayload,
        qrBase64: qrPayload.toString('base64')
    }
}
exports.computeSecurityCode = computeSecurityCode
