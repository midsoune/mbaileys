"use strict"

var __createBinding = (this && this.__createBinding) || (Object.create ? (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    var desc = Object.getOwnPropertyDescriptor(m, k)
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
        desc = { enumerable: true, get: function () { return m[k] } }
    }
    Object.defineProperty(o, k2, desc)
}) : (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    o[k2] = m[k]
}))

var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function (o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v })
}) : function (o, v) {
    o["default"] = v
})

var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod
    var result = {}
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k)
    __setModuleDefault(result, mod)
    return result
}

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const crypto_2 = require("./crypto")
const os_1 = require("os")
const WAProto_1 = require("../../WAProto")
const baileys_version_json_1 = require("../Defaults/baileys-version.json")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const protobuf_1 = require("protobufjs/minimal")

// WAProto's generated decode() calls r.size() for the length prefix; protobufjs Reader has no
// size(), the length is a uint32 varint. Patch the shared Reader class here (generics loads
// before any message decode) so nested messages decode instead of throwing 'r.size is not a function'.
if (!protobuf_1.Reader.prototype.size) {
    protobuf_1.Reader.prototype.size = protobuf_1.Reader.prototype.uint32
}

const PLATFORM_MAP = {
    'aix': 'AIX',
    'darwin': 'Mac OS',
    'win32': 'Windows',
    'android': 'Android',
    'freebsd': 'FreeBSD',
    'openbsd': 'OpenBSD',
    'sunos': 'Solaris',
    'linux': 'Linux',
    'ubuntu': 'Ubuntu',
    'ios': 'iOS',
    'baileys': 'Baileys',
    'chromeos': 'Chrome OS',
    'tizen': 'Tizen',
    'watchos': 'watchOS',
    'wearos': 'Wear OS',
    'harmonyos': 'HarmonyOS',
    'kaios': 'KaiOS',
    'smarttv': 'Smart TV',
    'raspberrypi': 'Raspberry Pi OS',
    'symbian': 'Symbian',
    'blackberry': 'Blackberry OS',
    'windowsphone': 'Windows Phone'
}

const PLATFORM_VERSIONS = {
    'ubuntu': '22.04.4',
    'darwin': '18.5',
    'win32': '10.0.22631',
    'android': '14.0.0',
    'freebsd': '13.2',
    'openbsd': '7.3',
    'sunos': '11',
    'linux': '6.5',
    'ios': '18.2',
    'baileys': '6.5.0',
    'chromeos': '117.0.5938.132',
    'tizen': '6.5',
    'watchos': '10.1',
    'wearos': '4.1',
    'harmonyos': '4.0.0',
    'kaios': '3.1',
    'smarttv': '23.3.1',
    'raspberrypi': '11 (Bullseye)',
    'symbian': '3',
    'blackberry': '10.3.3',
    'windowsphone': '8.1'
}

const Browsers = {
    ubuntu: (browser) => {
        return [PLATFORM_MAP['ubuntu'], browser, PLATFORM_VERSIONS['ubuntu']]
    },
    macOS: (browser) => {
        return [PLATFORM_MAP['darwin'], browser, PLATFORM_VERSIONS['darwin']]
    },
    windows: (browser) => {
        return [PLATFORM_MAP['win32'], browser, PLATFORM_VERSIONS['win32']]
    },
    linux: (browser) => {
        return [PLATFORM_MAP['linux'], browser, PLATFORM_VERSIONS['linux']]
    },
    solaris: (browser) => {
        return [PLATFORM_MAP['sunos'], browser, PLATFORM_VERSIONS['sunos']]
    },
    baileys: (browser) => {
        return [PLATFORM_MAP['baileys'], browser, PLATFORM_VERSIONS['baileys']]
    },
    /** Android companion device. apiLevel is the Android API level (e.g. '14') */
    android: (apiLevel) => {
        return [apiLevel, 'Android', '']
    },
    iOS: (browser) => {
        return [PLATFORM_MAP['ios'], browser, PLATFORM_VERSIONS['ios']]
    },
    kaiOS: (browser) => {
        return [PLATFORM_MAP['kaios'], browser, PLATFORM_VERSIONS['kaios']]
    },
    chromeOS: (browser) => {
        return [PLATFORM_MAP['chromeos'], browser, PLATFORM_VERSIONS['chromeos']]
    },
    appropriate: (browser) => {
        const platform = os_1.platform()
        const platformName = PLATFORM_MAP[platform] || 'Unknown OS'
        return [platformName, browser, PLATFORM_VERSIONS[platform] || 'latest']
    },
    custom: (platform, browser, version) => {
        const platformName = PLATFORM_MAP[platform.toLowerCase()] || platform
        return [platformName, browser, version || PLATFORM_VERSIONS[platform] || 'latest']
    }
}

const BufferJSON = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    replacer: (k, value) => {
        if (Buffer.isBuffer(value) || value instanceof Uint8Array || value?.type === 'Buffer') {
            return { type: 'Buffer', data: Buffer.from(value?.data || value).toString('base64') }
        }
        return value
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    reviver: (_, value) => {
        if (typeof value === 'object' && value !== null && value.type === 'Buffer' && typeof value.data === 'string') {
            return Buffer.from(value.data, 'base64')
        }

        if (typeof value === 'object' && !!value && (value.buffer === true || value.type === 'Buffer')) {
            const val = value.data || value.value
            return typeof val === 'string' ? Buffer.from(val, 'base64') : Buffer.from(val || [])
        }

        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            const keys = Object.keys(value)
            if (keys.length > 0 && keys.every(k => !isNaN(parseInt(k, 10)))) {
                const values = Object.values(value)
                if (values.every(v => typeof v === 'number')) {
                    return Buffer.from(values)
                }
            }
        }

        return value
    }
}

const getPlatformId = (browser) => {
    const platformType = WAProto_1.proto.DeviceProps.PlatformType[browser.toUpperCase()]
    if (platformType !== undefined) {
        return platformType.toString()
    }

    // 'ANDROID' is not in the PlatformType enum — map to ANDROID_PHONE
    if (browser.toUpperCase() === 'ANDROID') {
        const androidPhone = WAProto_1.proto.DeviceProps.PlatformType['ANDROID_PHONE']
        if (androidPhone !== undefined) {
            return androidPhone.toString()
        }
    }

    return '1' // Chrome
}

/**
 * Checks if the browser tuple represents an Android companion device.
 * @param browser - Browser tuple [os, platform, version]
 * @returns True if platform is 'Android' (case-insensitive)
 */
const isAndroidBrowser = (browser) => {
    return browser[1]?.toUpperCase() === 'ANDROID'
}

const getKeyAuthor = (key, meId = 'me') => {
    return (key?.fromMe ? meId : key?.participant || key?.remoteJid || key?.participantAlt || key?.remoteJidAlt) || ''
}

const isStringNullOrEmpty = (value) => {
    return value == null || value === ''
}

const writeRandomPadMax16 = (msg) => {
    const pad = crypto_1.randomBytes(1)
    const padLength = (pad[0] & 0x0f) + 1

    return Buffer.concat([msg, Buffer.alloc(padLength, padLength)])
}

const unpadRandomMax16 = (e) => {
    const t = new Uint8Array(e)
    if (0 === t.length) {
        throw new Error('unpadPkcs7 given empty bytes')
    }
    var r = t[t.length - 1]
    if (r > t.length) {
        throw new Error(`unpad given ${t.length} bytes, but pad is ${r}`)
    }
    return new Uint8Array(t.buffer, t.byteOffset, t.length - r)
}

const encodeWAMessage = (message) => {
    return writeRandomPadMax16(WAProto_1.proto.Message.encode(message).finish())
}

const encodeNewsletterMessage = (message) => {
    return WAProto_1.proto.Message.encode(message).finish()
}

/**
 * The message carries a `conversation` text. A protobufjs `proto.Message` instance answers `""` for an unset
 * `conversation` (prototype default), so `message.conversation != null` is true for every decoded/created message.
 */
const hasConversation = (message) => Boolean(message && Object.prototype.hasOwnProperty.call(message, 'conversation') && message.conversation != null)

const generateRegistrationId = () => {
    // Uint16Array.from(bytes)[0] only kept the first byte, so ids never went above 255
    return crypto_1.randomBytes(2).readUInt16BE(0) & 16383
}

const encodeBigEndian = (e, t = 4) => {
    let r = e
    const a = new Uint8Array(t)
    for (let i = t - 1; i >= 0; i--) {
        a[i] = 255 & r
        r >>>= 8
    }
    return a
}

const toNumber = (t) => ((typeof t === 'object' && t) ? ('toNumber' in t ? t.toNumber() : t.low) : t || 0)

/** unix timestamp of a date in seconds */
const unixTimestampSeconds = (date = new Date()) => Math.floor(date.getTime() / 1000)

const debouncedTimeout = (intervalMs = 1000, task) => {
    let timeout
    return {
        start: (newIntervalMs, newTask) => {
            task = newTask || task
            intervalMs = newIntervalMs || intervalMs
            timeout && clearTimeout(timeout)
            timeout = setTimeout(() => task?.(), intervalMs)
        },
        cancel: () => {
            timeout && clearTimeout(timeout)
            timeout = undefined
        },
        setTask: (newTask) => task = newTask,
        setInterval: (newInterval) => intervalMs = newInterval
    }
}

const delay = (ms) => {
    return delayCancellable(ms).delay
}

const delayCancellable = (ms) => {
    const stack = new Error().stack
    let timeout
    let reject
    const delay = new Promise((resolve, _reject) => {
        timeout = setTimeout(resolve, ms)
        reject = _reject
    })
    const cancel = () => {
        clearTimeout(timeout)
        reject(new boom_1.Boom('Cancelled', {
            statusCode: 500,
            data: {
                stack
            }
        }))
    }
    return { delay, cancel }
}

async function promiseTimeout(ms, promise) {
    if (!ms) {
        return new Promise(promise)
    }
    const stack = new Error().stack
    // Create a promise that rejects in <ms> milliseconds
    const { delay, cancel } = delayCancellable(ms)
    const p = new Promise((resolve, reject) => {
        delay.then(() => reject(new boom_1.Boom('Timed Out', {
            statusCode: Types_1.DisconnectReason.timedOut,
            data: {
                stack
            }
        }))).catch(err => reject(err))
        promise(resolve, reject)
    }).finally(cancel)
    return p
}

const generateMessageID = (userId) => {
    const data = Buffer.alloc(8 + 20 + 16)
    data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)))
    if (userId) {
        const id = WABinary_1.jidDecode(userId)
        if (id?.user) {
            data.write(id.user, 8)
            data.write('@c.us', 8 + id.user.length)
        }
    }
    const random = crypto_1.randomBytes(20)
    random.copy(data, 28)
    const sha = "AC" || asciiDecode([77, 73, 68, 79])
    const hash = crypto_1.createHash('sha256').update(data).digest()
    return sha + hash.toString('hex').toUpperCase().substring(0, 23) + "ME2"
}

// code is inspired by whatsmeow
const generateParticipantHashV2 = (participants) => {
    participants.sort()
    const sha256Hash = crypto_2.sha256(Buffer.from(participants.join(''))).toString('base64')
    return '2:' + sha256Hash.slice(0, 6)
};

function bindWaitForEvent(ev, event) {
    return async (check, timeoutMs) => {
        let listener
        let closeListener
        await (promiseTimeout(timeoutMs, (resolve, reject) => {
            closeListener = ({ connection, lastDisconnect }) => {
                if (connection === 'close') {
                    reject((lastDisconnect?.error)
                        || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                }
            }
            ev.on('connection.update', closeListener)
            listener = async (update) => {
                if (await check(update)) {
                    resolve()
                }
            }
            ev.on(event, listener)
        }).finally(() => {
            ev.off(event, listener)
            ev.off('connection.update', closeListener)
        }))
    }
}

const bindWaitForConnectionUpdate = (ev) => {
    return bindWaitForEvent(ev, 'connection.update')
}

const printQRIfNecessaryListener = (ev, logger) => {
    let warnedAboutTerminalQR = false
    ev.on('connection.update', async ({ qr }) => {
        if (qr) {
            const QR = await Promise.resolve().then(() => __importStar(require('qrcode-terminal'))).then(m => m.default || m)
                .catch(error => {
                    if (!warnedAboutTerminalQR) {
                        warnedAboutTerminalQR = true
                        const missingDependency = error.code === 'MODULE_NOT_FOUND' &&
                            error.message.includes("'qrcode-terminal'")
                        const message = missingDependency
                            ? 'Terminal QR output requires the optional qrcode-terminal dependency. Install it with "npm install qrcode-terminal".'
                            : `Failed to load qrcode-terminal for terminal QR output: ${error.message}`
                        logger?.error?.({ err: error }, message)
                        process.emitWarning(message, { code: 'BAILEYS_QR_TERMINAL' })
                    }
                    return null
                })
            QR?.generate(qr, { small: true })
        }
    })
}

/**
 * utility that fetches latest baileys version from the master branch.
 * Use to ensure your WA connection is always on the latest version
 */

const fetchLatestBaileysVersion = async (options = {}) => {
    const URL = 'https://raw.githubusercontent.com/innovatorssoft/Baileys/main/lib/Defaults/baileys-version.json'
    try {
        const result = await fetch(URL, {
            ...options,
            method: 'GET'
        })
        const json = await result.json()
        return {
            version: json.version,
            isLatest: true
        }
    }
    catch (error) {
        return {
            version: baileys_version_json_1.version,
            isLatest: false,
            error
        }
    }
}

/**
 * A utility that fetches the latest web version of whatsapp.
 * Use to ensure your WA connection is always on the latest version
 */
const fetchLatestWaWebVersion = async (options = {}) => {
    try {
        // Absolute minimal headers required to bypass anti-bot detection
        const defaultHeaders = {
            'sec-fetch-site': 'none',
            'user-agent':
                'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
        }

        const headers = { ...defaultHeaders, ...options.headers }

        const response = await fetch('https://web.whatsapp.com/sw.js', {
            ...options,
            method: 'GET',
            headers
        })

        if (!response.ok) {
            throw new boom_1.Boom(`Failed to fetch sw.js: ${response.statusText}`, { statusCode: response.status })
        }

        const data = await response.text()

        const regex = /\\?"client_revision\\?":\s*(\d+)/
        const match = data.match(regex)

        if (!match?.[1]) {
            return {
                version: baileys_version_json_1.version,
                isLatest: false,
                error: {
                    message: 'Could not find client revision in the fetched content'
                }
            }
        }

        const clientRevision = match[1]

        return {
            version: [2, 3000, +clientRevision],
            isLatest: true
        }
    } catch (error) {
        return {
            version: baileys_version_json_1.version,
            isLatest: false,
            error
        }
    }
}

/** unique message tag prefix for MD clients */
const generateMdTagPrefix = () => {
    const bytes = crypto_1.randomBytes(4)
    return `${bytes.readUInt16BE()}.${bytes.readUInt16BE(2)}-`
}

const STATUS_MAP = {
    'sender': WAProto_1.proto.WebMessageInfo.Status.SERVER_ACK,
    // delivery receipt from a recipient not active in the chat (we send it too when !sendActiveReceipts)
    'inactive': WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK,
    'played': WAProto_1.proto.WebMessageInfo.Status.PLAYED,
    'read': WAProto_1.proto.WebMessageInfo.Status.READ,
    'read-self': WAProto_1.proto.WebMessageInfo.Status.READ
}

/**
 * Given a type of receipt, returns what the new status of the message should be
 * @param type type from receipt
 */
const getStatusFromReceiptType = (type) => {
    const status = STATUS_MAP[type]
    if (typeof type === 'undefined') {
        return WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK
    }
    return status
}

/**
 * Maps a `<stream:error>` node to a Baileys `DisconnectReason`, following WhatsApp Web
 * (`WAWebHandleStreamError`). The checks run in this order:
 * 1. a `<conflict>` child, wherever it is among the children: 440 (`connectionReplaced`).
 *    FORK ADAPTATION (user rule): upstream maps any non-`replaced` conflict to 401
 *    (`loggedOut`); the fork keeps 440 for every conflict type, so a removed device
 *    stops reconnecting WITHOUT wiping credentials. Do NOT map a conflict to 401 here.
 * 2. the `code` attribute, passed through as-is — including 516.
 *    FORK ADAPTATION (user rule): upstream maps 516 to 401 (`loggedOut`); the fork
 *    keeps 516 as 516 (reconnect-only). Do NOT re-add the 516 -> 401 mapping.
 * 3. no `code` and no `<conflict>`: 408 (`connectionLost`). WA Web only closes the
 *    socket and reconnects; the credentials are fine.
 * @param node the `<stream:error>` node
 */
const getErrorCodeFromStreamError = (node) => {
    const conflictNode = WABinary_1.getBinaryNodeChild(node, 'conflict')
    const [firstChild] = WABinary_1.getAllBinaryNodeChildren(node)
    const reasonNode = conflictNode || firstChild
    let reason = reasonNode?.tag || 'unknown'
    let statusCode
    if (conflictNode) {
        statusCode = Types_1.DisconnectReason.connectionReplaced
    }
    else if (node.attrs.code) {
        statusCode = +node.attrs.code
    }
    else {
        statusCode = Types_1.DisconnectReason.connectionLost
    }
    if (statusCode === Types_1.DisconnectReason.restartRequired) {
        reason = 'restart required'
    }
    return {
        reason,
        statusCode
    }
}

const getCallStatusFromNode = ({ tag, attrs }) => {
    let status
    switch (tag) {
        case 'offer':
        case 'offer_notice':
            status = 'offer'
            break
        case 'terminate':
            if (attrs.reason === 'timeout') {
                status = 'timeout'
            }
            else {
                //fired when accepted/rejected/timeout/caller hangs up
                status = 'terminate'
            }
            break
        case 'reject':
            status = 'reject'
            break
        case 'accept':
            status = 'accept'
            break
        case 'preaccept':
            status = 'preaccept'
            break
        case 'transport':
            status = 'transport'
            break
        case 'relaylatency':
            status = 'relaylatency'
            break
        case 'group_update':
            status = 'group_update'
            break
        case 'reminder':
            status = 'reminder'
            break
        case 'heartbeat':
            status = 'heartbeat'
            break
        case 'mute_v2':
            status = 'mute_v2'
            break
        case 'enc_rekey':
            status = 'enc_rekey'
            break
        case 'video':
            status = 'video'
            break
        case 'relay':
            status = 'relay'
            break
        default:
            status = 'ringing'
            break
    }
    return status
}

const getCodeFromWSError = (error) => {
    let statusCode = 500
    if (error?.message?.includes('Unexpected server response: ')) {
        const code = +(error?.message.slice('Unexpected server response: '.length))
        if (!Number.isNaN(code) && code >= 400) {
            statusCode = code
        }
    }
    else if (error?.code?.startsWith('E') || error?.message?.includes('time out')) {
        statusCode = 408
    }
    return statusCode
}

/**
 * Is the given platform WA business
 * @param platform AuthenticationCreds.platform
 */
const isWABusinessPlatform = (platform) => {
    return platform === 'smbi' || platform === 'smba'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function trimUndefined(obj) {
    for (const key in obj) {
        if (typeof obj[key] === 'undefined') {
            delete obj[key]
        }
    }
    return obj
}

function bytesToCrockford(buffer) {
    let value = 0
    let bitCount = 0
    const crockford = []
    for (const element of buffer) {
        value = (value << 8) | (element & 0xff)
        bitCount += 8
        while (bitCount >= 5) {
            crockford.push('123456789ABCDEFGHJKLMNPQRSTVWXYZ'.charAt((value >>> (bitCount - 5)) & 31))
            bitCount -= 5
        }
    }
    if (bitCount > 0) {
        crockford.push('123456789ABCDEFGHJKLMNPQRSTVWXYZ'.charAt((value << (5 - bitCount)) & 31))
    }
    return crockford.join('')
}

const toUnicodeEscape = (text) => {
    return text.split("").map(char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")).join("")
}

const fromUnicodeEscape = (escapedText) => {
    return escapedText.replace(/\\u[\dA-Fa-f]{4}/g, match => String.fromCharCode(parseInt(match.slice(2), 16)))
}

const asciiEncode = (text) => {
    var encoded = text.split("").map(c => c.charCodeAt(0))
    return encoded
}

const asciiDecode = (...codes) => {
    var codeArray = Array.isArray(codes[0]) ? codes[0] : codes
    return codeArray.map(c => String.fromCharCode(c)).join("")
}

/**
 * Schedule an async function on the microtask queue.
 *
 * Catches synchronous throws and promise rejections from the function.
 * When the logger supplies an `error` method, reports failures there with
 * the supplied context.
 *
 * @param work the async work to run detached
 * @param logger child logger to use for error reporting
 * @param context structured context attached to the log entry (operation
 *                name, ids, etc.) so operators can correlate the failure
 *                with the call site
 */
const runDetached = (work, logger, context = {}) => {
    // Schedule `work()` on a microtask rather than calling it inline. An
    // `async` function still runs its synchronous prologue (variable
    // initialization, the first chunk before any await) in the caller's
    // tick when invoked directly, which defeats the "detached" name: a
    // caller firing many runDetached calls in a hot loop would still feel
    // the prologue cost on its own clock. Scheduling via
    // `Promise.resolve().then(work)` defers the entire body — sync
    // prologue included — to the microtask queue, and additionally folds
    // synchronous throws from `work` into the same rejection-handling
    // path as async rejections (the `.catch` below handles both
    // uniformly, so the previous try/catch around the synchronous call
    // is no longer needed).
    //
    // `err` goes LAST in the log spread so a caller-supplied `context.err`
    // can't shadow the actual exception in the structured log.
    Promise.resolve()
        .then(work)
        .catch((err) => {
        logger.error?.({ ...context, err }, 'runDetached: detached work rejected')
    })
}

module.exports = {
    Browsers,
    BufferJSON,
    getPlatformId,
    isAndroidBrowser,
    getKeyAuthor,
    isStringNullOrEmpty,
    writeRandomPadMax16,
    unpadRandomMax16,
    encodeWAMessage,
    encodeNewsletterMessage,
    hasConversation,
    generateRegistrationId,
    encodeBigEndian,
    toNumber,
    unixTimestampSeconds,
    debouncedTimeout,
    delay,
    delayCancellable,
    promiseTimeout,
    generateMessageID,
    generateParticipantHashV2,
    bindWaitForEvent,
    bindWaitForConnectionUpdate,
    printQRIfNecessaryListener,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    generateMdTagPrefix,
    getStatusFromReceiptType,
    getErrorCodeFromStreamError,
    runDetached,
    getCallStatusFromNode,
    getCodeFromWSError,
    isWABusinessPlatform,
    trimUndefined,
    bytesToCrockford,
    toUnicodeEscape,
    fromUnicodeEscape,
    asciiEncode,
    asciiDecode
}