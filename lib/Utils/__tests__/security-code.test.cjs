const assert = require('assert')
const { computeSecurityCode, securityCodeFingerprint, encodeSecurityCodeQr } = require('../security-code')

// Deterministic vector (Signal fingerprint: SHA-512 x5200, sorted 0x05 keys)
const local = { identifier: '212669005128', identityKeys: [Buffer.alloc(32, 1)] }
const remote = { identifier: '212637350161', identityKeys: [Buffer.alloc(32, 2)] }
assert.strictEqual(securityCodeFingerprint(local.identifier, local.identityKeys), '091751612751818388608677947828')
const result = computeSecurityCode(local, remote)
assert.strictEqual(result.code.length, 60)
assert.strictEqual(result.groups.length, 12)
assert.ok(result.groups.every(g => /^\d{5}$/.test(g)))
// Same code from the other side (halves sorted)
assert.strictEqual(computeSecurityCode(remote, local).code, result.code)
// 0x05-prefixed keys accepted, key order does not matter
const a = Buffer.alloc(32, 3), b = Buffer.alloc(32, 4)
assert.strictEqual(
    securityCodeFingerprint('x', [a, Buffer.concat([Buffer.from([5]), b])]),
    securityCodeFingerprint('x', [b, a]))
// QR payload: version 0, local logical fingerprint, remote logical fingerprint
const qr = encodeSecurityCodeQr(
    { ...local, lid: '259631444144377@lid' },
    { ...remote, lid: '84894390714534@lid' })
assert.strictEqual(qr[0], 0x08)
assert.strictEqual(qr[1], 0x00)
assert.ok(qr.includes(Buffer.from('259631444144377@lid')))
assert.ok(qr.includes(Buffer.from('212637350161')))
assert.throws(() => securityCodeFingerprint('x', [Buffer.alloc(10)]), TypeError)
console.log('security-code tests passed')
