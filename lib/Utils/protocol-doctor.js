"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const crypto = require('crypto')

// Ideas (protocol doctor / send queue / replay fixtures) reimplemented from
// scratch; no third-party fork code was installed or copied.

// --- protocol doctor: shape-only health report, never returns secret values
const diagnoseProtocol = ({ creds, version, browser, now = Date.now() } = {}) => {
    const checks = []
    const add = (name, ok, detail) => checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) })
    add('creds-present', creds && typeof creds === 'object')
    add('registered', creds?.registered)
    add('me-id', typeof creds?.me?.id === 'string' && creds.me.id.includes('@'))
    add('platform', typeof creds?.platform === 'string', creds?.platform)
    add('noise-key', !!creds?.noiseKey?.private)
    add('signed-identity-key', !!creds?.signedIdentityKey?.private)
    add('signed-prekey', !!creds?.signedPreKey?.keyPair?.private)
    add('adv-secret', typeof creds?.advSecretKey === 'string' && creds.advSecretKey.length > 0)
    const preKeys = creds?.firstUnuploadedPreKeyId !== undefined && creds?.nextPreKeyId !== undefined
        ? Math.max(0, creds.nextPreKeyId - creds.firstUnuploadedPreKeyId) : undefined
    add('prekeys-pending', preKeys !== undefined, preKeys !== undefined ? String(preKeys) : undefined)
    add('version', Array.isArray(version) && version.length >= 2, Array.isArray(version) ? version.join('.') : undefined)
    add('browser', Array.isArray(browser) && browser.length >= 1, Array.isArray(browser) ? browser.join('/') : undefined)
    const failed = checks.filter(c => !c.ok).map(c => c.name)
    return { ok: failed.length === 0, at: new Date(now).toISOString(), checks, failed }
}
exports.diagnoseProtocol = diagnoseProtocol

// --- send queue: bounded concurrency, per-key ordering, retry with backoff
const makeSendQueue = ({ concurrency = 1, maxQueue = 1000, retries = 0, retryDelayMs = 500 } = {}) => {
    if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('concurrency must be a positive integer')
    const pending = []
    const keyTails = new Map()
    let running = 0
    const pump = () => {
        while (running < concurrency && pending.length) {
            const job = pending.shift()
            running++
            job.run().finally(() => { running--; pump() })
        }
    }
    const enqueue = (fn, { key } = {}) => {
        if (pending.length >= maxQueue) return Promise.reject(new Error('send queue full'))
        const attempt = async (left) => {
            try { return await fn() } catch (e) {
                if (left <= 0) throw e
                await new Promise(r => setTimeout(r, retryDelayMs))
                return attempt(left - 1)
            }
        }
        const prev = key ? (keyTails.get(key) || Promise.resolve()) : Promise.resolve()
        const result = new Promise((resolve, reject) => {
            pending.push({ run: () => prev.then(() => attempt(retries)).then(resolve, reject) })
            pump()
        })
        if (key) keyTails.set(key, result.catch(() => {}))
        return result
    }
    return { enqueue, get size() { return pending.length + running } }
}
exports.makeSendQueue = makeSendQueue

// --- replay fixture: anonymize a captured stanza/message for bug reports
const SENSITIVE = /(key|secret|token|password|auth|credential|private|session)/i
const JID = /\b\d{5,}(?::\d+)?@(?:s\.whatsapp\.net|g\.us|lid|newsletter|broadcast)\b/g
const anonymizeReplayFixture = (value, seen = new WeakSet()) => {
    if (typeof value === 'string') {
        return value.replace(JID, jid => {
            const [user, server] = jid.split('@')
            const hash = crypto.createHash('sha256').update(user).digest('hex').slice(0, 8)
            return `${hash}@${server}`
        })
    }
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __bytes: value.length }
    if (!value || typeof value !== 'object') return value
    if (seen.has(value)) return '[circular]'
    seen.add(value)
    if (Array.isArray(value)) return value.map(v => anonymizeReplayFixture(v, seen))
    const out = {}
    for (const [k, v] of Object.entries(value)) {
        out[k] = SENSITIVE.test(k) ? '[redacted]' : anonymizeReplayFixture(v, seen)
    }
    return out
}
exports.anonymizeReplayFixture = anonymizeReplayFixture
