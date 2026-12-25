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
const SENSITIVE_KEY = /media_?key|secret|private|password|passwd|authorization|cookie|pairing_?code|noise_?key|signed_?(identity|pre)_?key|identity_?key|pre_?key|sender_?key|chain_?key|root_?key|access_?token|refresh_?token|auth_?token|tc_?token|reporting_?token|^qr$|^token$/i
const redactSecrets = (value, seen = new WeakSet(), depth = 0) => {
    if (!value || typeof value !== 'object') return value
    if (Buffer.isBuffer(value) || value instanceof Uint8Array || value instanceof Date) return value
    if (seen.has(value)) return '[Circular]'
    if (depth > 8) return '[Truncated]'
    seen.add(value)
    if (value instanceof Error) {
        const out = { name: value.name, message: value.message, stack: value.stack }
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
