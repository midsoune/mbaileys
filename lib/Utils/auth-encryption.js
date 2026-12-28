"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const crypto_1 = require("crypto")

/**
 * Optional at-rest encryption for auth state (F3).
 *
 * Every auth store historically wrote creds/session keys as plaintext
 * JSON. File permissions (0600) do not help once a backup, snapshot,
 * Mongo dump or Redis dump leaks: that is the whole WhatsApp identity.
 * Passing `encryptionKey` (32 bytes as Buffer/Uint8Array, hex or base64)
 * to a store, or setting MBAILEYS_AUTH_ENCRYPTION_KEY, wraps every
 * record in an AES-256-GCM envelope:
 *
 *   { __mbaileysEncryptedAuth: 1, alg: 'aes-256-gcm', iv, tag, data }
 *
 * The record name (`creds`, `session-<id>`, ...) is the GCM additional
 * authenticated data, so an envelope cannot be moved to another record
 * (or another tenant sharing the collection) without failing to open.
 *
 * Migration: plaintext records are still readable when a key is
 * configured and are rewritten encrypted on their next write (creds are
 * rewritten immediately on load). An encrypted record read without a
 * key, or with the wrong key, throws loudly -- it must never look like
 * "no auth state" and mint a fresh identity over the real one.
 */
const ENVELOPE_MARKER = '__mbaileysEncryptedAuth'
const ENV_KEY = 'MBAILEYS_AUTH_ENCRYPTION_KEY'

const isPlainObject = (value) =>
    !!value && typeof value === 'object' && !Array.isArray(value) &&
    !Buffer.isBuffer(value) && !(value instanceof Uint8Array)

const parseKeyMaterial = (material, source) => {
    if (Buffer.isBuffer(material) || material instanceof Uint8Array) {
        if (material.byteLength !== 32) {
            throw new Error(`${source} must be exactly 32 bytes for AES-256 (got ${material.byteLength})`)
        }
        return Buffer.from(material)
    }
    if (typeof material === 'string' && material.trim()) {
        const text = material.trim()
        let decoded
        if (/^[0-9a-fA-F]{64}$/.test(text)) {
            decoded = Buffer.from(text, 'hex')
        }
        else if (/^[A-Za-z0-9+/=_-]+$/.test(text)) {
            decoded = Buffer.from(text, 'base64')
        }
        if (decoded && decoded.length === 32) {
            return decoded
        }
        throw new Error(
            `${source} must be a 32-byte key as hex (64 chars) or base64; ` +
            `generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
        )
    }
    throw new Error(`${source} must be a 32-byte Buffer/Uint8Array, or a hex/base64 string encoding one`)
}

/**
 * Resolves the encryption key for a store from its options.
 * `options.encryptionKey === false` disables encryption even when the
 * environment variable is set. Returns null when encryption is off.
 */
const resolveAuthEncryptionKey = (options) => {
    const fromOptions = options && typeof options === 'object'
        ? (options.encryptionKey ?? options.authEncryptionKey)
        : undefined
    if (fromOptions === false) {
        return null
    }
    if (fromOptions !== undefined && fromOptions !== null && fromOptions !== true) {
        return parseKeyMaterial(fromOptions, 'encryptionKey')
    }
    const fromEnv = process.env[ENV_KEY]
    if (fromEnv) {
        return parseKeyMaterial(fromEnv, ENV_KEY)
    }
    if (fromOptions === true) {
        throw new Error(`encryptionKey: true requires the ${ENV_KEY} environment variable to hold the key`)
    }
    return null
}

const isEncryptedAuthValue = (value) =>
    isPlainObject(value) && value[ENVELOPE_MARKER] === 1

const encryptAuthValue = (value, aad, key, replacer) => {
    const iv = crypto_1.randomBytes(12)
    const cipher = crypto_1.createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(String(aad), 'utf-8'))
    const plaintext = Buffer.from(JSON.stringify(value, replacer), 'utf-8')
    const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return {
        [ENVELOPE_MARKER]: 1,
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        data: data.toString('base64')
    }
}

/**
 * Returns the stored value, decrypting an envelope when present.
 * Plaintext passes through unchanged (migration path). Throws when an
 * envelope cannot be opened: no key, wrong key, or a record that was
 * moved/renamed so its AAD no longer matches.
 */
const decryptAuthValue = (parsed, aad, key, reviver) => {
    if (!isEncryptedAuthValue(parsed)) {
        return parsed
    }
    if (!key) {
        throw new Error(
            `Auth record "${aad}" is encrypted but no encryptionKey was configured ` +
            `(pass encryptionKey to the auth store or set ${ENV_KEY}); refusing to treat it as missing`
        )
    }
    try {
        if (parsed.alg !== 'aes-256-gcm') {
            throw new Error(`unsupported alg ${parsed.alg}`)
        }
        const decipher = crypto_1.createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'))
        decipher.setAAD(Buffer.from(String(aad), 'utf-8'))
        decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
        const plaintext = Buffer.concat([
            decipher.update(Buffer.from(parsed.data, 'base64')),
            decipher.final()
        ])
        return JSON.parse(plaintext.toString('utf-8'), reviver)
    }
    catch (error) {
        throw new Error(
            `Auth record "${aad}" could not be decrypted (wrong encryptionKey, or the record was moved/corrupted); ` +
            'refusing to silently generate a new identity over it',
            { cause: error }
        )
    }
}

/**
 * F16: a present-but-corrupt creds record (null, 123, [], "x", or an
 * object without its identity keys) must fail loudly. Only a genuinely
 * absent record may mint a fresh identity; callers distinguish the two
 * with their store's missing sentinel before calling this.
 */
const assertValidCreds = (creds, source) => {
    if (!isPlainObject(creds) ||
        !isPlainObject(creds.noiseKey) || !creds.noiseKey.private || !creds.noiseKey.public ||
        !isPlainObject(creds.signedIdentityKey) || !creds.signedIdentityKey.private || !creds.signedIdentityKey.public) {
        throw new Error(
            `Stored creds in ${source} are corrupt (not an object with noiseKey/signedIdentityKey key pairs); ` +
            'refusing to silently generate a new identity over them'
        )
    }
    return creds
}

exports.resolveAuthEncryptionKey = resolveAuthEncryptionKey
exports.isEncryptedAuthValue = isEncryptedAuthValue
exports.encryptAuthValue = encryptAuthValue
exports.decryptAuthValue = decryptAuthValue
exports.assertValidCreds = assertValidCreds
exports.isPlainAuthObject = isPlainObject
