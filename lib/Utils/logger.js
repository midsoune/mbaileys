"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { format } = require("util")

const levels = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60,
    silent: Infinity
}

const color = (code, value) => {
    if (!process.stdout.isTTY) return value
    return `\u001b[${code}m${value}\u001b[0m`
}

// Defense in depth: values under secret-bearing keys are never printed,
// even if a call site logs a whole creds/history-notification object
// (media keys, identity/private keys, tokens, pairing codes...).
// F24: the old list missed appStateSyncKeys, creds, QR payloads under
// any other name, salts/HMACs and API keys; Buffers printed raw; and
// Error message/stack (axios errors carry the upload URL with its
// auth token) went out untouched.
const SENSITIVE_KEY = /media_?key|secret|private|password|passwd|authorization|cookie|pairing|noise_?key|signed_?(identity|pre)_?key|identity_?key|pre_?key|sender_?key|chain_?key|root_?key|access_?token|refresh_?token|auth_?token|tc_?token|reporting_?token|app_?state|creds|adv|ephemeral|salt|hmac|api_?key|bearer|key_?pair|device_?identity|nct|qr|token/i

// Secrets embedded in free text: URL query credentials, Bearer headers,
// and QR pairing payloads (ref,noiseKey,identityKey,advSecretKey --
// comma-separated base64; the last three are key material).
const sanitizeLogText = (text) => {
    if (typeof text !== 'string') return text
    return text
        .replace(/([?&](?:auth|token|access_token|refresh_token|api_key|key|password|secret)=)[^&\s"']+/gi, '$1[redacted]')
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
        .replace(/\b(authorization|cookie|x-api-key)\s*[:=]\s*(?!(?:Bearer|Basic)\b)[^\s,;]+/gi, '$1: [redacted]')
}

const redactSecrets = (value, seen = new WeakSet(), depth = 0) => {
    if (typeof value === 'string') return sanitizeLogText(value)
    if (!value || typeof value !== 'object') return value
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        // raw bytes in logs are keys/ciphertext; keep only the size
        return { type: 'Buffer', byteLength: value.byteLength }
    }
    if (value instanceof Date) return value
    if (seen.has(value)) return '[Circular]'
    if (depth > 8) return '[Truncated]'
    seen.add(value)
    try {
        if (value instanceof Error) {
            const out = {
                name: value.name,
                message: sanitizeLogText(value.message),
                stack: sanitizeLogText(value.stack)
            }
            for (const key of Object.keys(value)) {
                out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redactSecrets(value[key], seen, depth + 1)
            }
            return out
        }
        if (Array.isArray(value)) {
            return value.map(item => redactSecrets(item, seen, depth + 1))
        }
        const out = {}
        for (const key of Object.keys(value)) {
            out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redactSecrets(value[key], seen, depth + 1)
        }
        return out
    }
    finally {
        seen.delete(value)
    }
}

// For consumers using pino (the old default logger): pass as
// `redact: { paths: redactPaths, censor: '[redacted]' }`. Pino paths
// only reach one wildcard level, so this is a floor, not a guarantee --
// the built-in logger above redacts at any depth.
const redactPaths = [
    'mediaKey', '*.mediaKey', 'secret', '*.secret', 'private', '*.private',
    'password', '*.password', 'authorization', '*.authorization',
    'cookie', '*.cookie', 'pairingCode', '*.pairingCode',
    'noiseKey', '*.noiseKey', 'signedIdentityKey', '*.signedIdentityKey',
    'signedPreKey', '*.signedPreKey', 'identityKey', '*.identityKey',
    'appStateSyncKeys', '*.appStateSyncKeys', 'creds', '*.creds',
    'advSecretKey', '*.advSecretKey', 'qr', '*.qr',
    'token', '*.token', 'accessToken', '*.accessToken',
    'authToken', '*.authToken', 'apiKey', '*.apiKey',
    'err.config.url', 'err.config.headers', 'config.url', 'config.headers'
]

const makeLogger = (state, bindings = {}) => {
    const write = (level, label, labelColor, messageColor, args) => {
        if (levels[level] < levels[state.level]) return

        const timestamp = color("38;2;255;255;255", new Date().toUTCString())
        const safeArgs = args.map(arg => redactSecrets(arg))
        const message = format(...(Object.keys(bindings).length ? [redactSecrets(bindings), ...safeArgs] : safeArgs))
        console.log(
            color(labelColor, label),
            `[${timestamp}]:`,
            color(messageColor, message)
        )
    }

    const logger = {
        trace(...args) {
            write("trace", "TRACE ", "90", "37", args)
        },
        debug(...args) {
            write("debug", "DEBUG ", "1;48;2;66;167;245", "37", args)
        },
        info(...args) {
            write("info", "INFO ", "1;48;2;51;204;51", "36", args)
        },
        warn(...args) {
            write("warn", "WARN ", "1;48;2;255;153;0", "91", args)
        },
        error(...args) {
            write("error", "ERROR ", "1;48;2;247;38;33", "38;2;255;38;0", args)
        },
        fatal(...args) {
            write("fatal", "FATAL ", "1;48;2;247;38;33", "38;2;255;38;0", args)
        },
        child(childBindings = {}) {
            return makeLogger(state, { ...bindings, ...childBindings })
        },
        isLevelEnabled(level) {
            return levels[level] !== undefined && levels[level] >= levels[state.level]
        }
    }

    Object.defineProperty(logger, "level", {
        enumerable: true,
        get: () => state.level,
        set: level => {
            if (levels[level] === undefined) {
                throw new RangeError(`Unknown log level: ${level}`)
            }
            state.level = level
        }
    })

    return logger
}

exports.default = makeLogger({ level: "error" })
exports.redactSecrets = redactSecrets
exports.sanitizeLogText = sanitizeLogText
exports.redactPaths = redactPaths
exports.SENSITIVE_KEY = SENSITIVE_KEY
