"use strict"

var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k
    var desc = Object.getOwnPropertyDescriptor(m, k)
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k] } }
    }
    Object.defineProperty(o, k2, desc)
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k
    o[k2] = m[k]
}))

var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v })
}) : function(o, v) {
    o["default"] = v
})

var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod
    var result = {}
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k)
    __setModuleDefault(result, mod)
    return result
}

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const axios_1 = __importDefault(require("axios"))
const child_process_1 = require("child_process")
const Crypto = __importStar(require("crypto"))
const events_1 = require("events")
const fs_1 = require("fs")
const os_1 = require("os")
const path_1 = require("path")
const stream_1 = require("stream")
const WAProto_1 = require("../../WAProto")
const WABinary_1 = require("../WABinary")
const audio_duration_1 = require("./audio-duration")
const logger_1 = require("./logger")
// Defaults/crypto/generics are loaded lazily: requiring them at the top
// pulls in libsignal -> Utils/index -> messages, which then captures this
// module's still-empty exports when messages-media is required first
// (deep import), leaving messages_media_1.encryptedStream undefined.
let Defaults_1
let crypto_1
let generics_1
const loadDefaults = () => Defaults_1 ??= require("../Defaults")
const loadCrypto = () => crypto_1 ??= require("./crypto")
const loadGenerics = () => generics_1 ??= require("./generics")

// Download defaults: a media download must not stream forever or grow without
// bound (a 'buffer' download would OOM). Callers may raise the limit, or pass
// maxContentLength: Infinity (or 0) to disable it, and timeout: 0 to disable
// the idle timeout. The timeout is a socket idle timeout, so a large download
// that keeps moving is not cut off.
const DEFAULT_DOWNLOAD_MAX_BYTES = 512 * 1024 * 1024
const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 60000

const resolveMaxBytes = (value) => {
    if (value === undefined || value === null) {
        return DEFAULT_DOWNLOAD_MAX_BYTES
    }
    if (value === 0 || value === Infinity) {
        return Infinity
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new boom_1.Boom('maxContentLength must be a positive number, 0 or Infinity', { statusCode: 400 })
    }
    return value
}

const removeTmpFile = async (filePath) => {
    if (filePath) {
        await fs_1.promises.unlink(filePath).catch(() => { })
    }
}

// Writing a tmp file is only done once the stream has finished: returning
// earlier let the upload read a still-empty or truncated file. write() waits
// for drain, so a fast source cannot buffer the whole file in memory either.
// Tmp names are built only from a sanitized prefix plus random bytes, and
// created O_EXCL (wx): a mediaType like ../../x cannot escape the tmp dir,
// and a pre-planted symlink at a guessable path cannot redirect the write.
const tmpFilePath = (prefix, suffix = '') => {
    const safePrefix = String(prefix ?? 'media').toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32) || 'media'
    return path_1.join(os_1.tmpdir(), `${safePrefix}-${Crypto.randomBytes(16).toString('hex')}${suffix}`)
}

const makeTmpFileWriter = (filePath) => {
    const stream = fs_1.createWriteStream(filePath, { flags: 'wx', mode: 0o600 })
    let error
    const errorPromise = new Promise((_, reject) => stream.once('error', (err) => {
        error = err
        reject(err)
    }))
    errorPromise.catch(() => { })
    return {
        stream,
        async write(buff) {
            if (error) {
                throw error
            }
            if (buff?.length && !stream.write(buff)) {
                await Promise.race([events_1.once(stream, 'drain'), errorPromise])
            }
            if (error) {
                throw error
            }
        },
        async finish() {
            if (error) {
                throw error
            }
            stream.end()
            await Promise.race([events_1.once(stream, 'finish'), errorPromise])
            if (error) {
                throw error
            }
        },
        async discard() {
            stream.destroy()
            if (!stream.closed) {
                await events_1.once(stream, 'close').catch(() => { })
            }
            await removeTmpFile(filePath)
        }
    }
}

// Errors a stream once it has produced more than maxBytes, so a download is
// bounded while it streams instead of after it has been buffered whole.
const limitStream = (stream, maxBytes, label = 'content') => {
    if (!Number.isFinite(maxBytes)) {
        return stream
    }
    let seen = 0
    const limiter = new stream_1.Transform({
        transform(chunk, _encoding, callback) {
            seen += chunk.length
            if (seen > maxBytes) {
                callback(new boom_1.Boom(`${label} exceeds the ${maxBytes} byte limit`, { statusCode: 413 }))
            }
            else {
                callback(null, chunk)
            }
        }
    })
    stream_1.pipeline(stream, limiter, () => { })
    return limiter
}


// Media-type names differ per layer (message content type, upload path,
// HKDF info, newsletter path). Normalize the known aliases in one place so a
// type one layer accepts cannot silently derive "WhatsApp undefined Keys" or
// upload to an undefined path in another.
const MEDIA_TYPE_ALIASES = {
    instant_image: 'image',
    instantImage: 'image',
    'instant-image': 'image',
    instant_video: 'video',
    instantVideo: 'video',
    'instant-video': 'video',
    imageMessage: 'image',
    videoMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker',
    stickerPackMessage: 'sticker-pack',
    ptvMessage: 'video'
}
const normalizeMediaType = (type) => {
    if (typeof type !== 'string' || !type.trim()) {
        return type
    }
    const trimmed = type.trim()
    return MEDIA_TYPE_ALIASES[trimmed] ?? trimmed
}

const throwIfAborted = (signal) => {
    if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new boom_1.Boom('Operation aborted', { statusCode: 499 })
    }
}

// Counts bytes for an optional onProgress({ bytesReceived, totalBytes })
// callback. A throwing progress callback must not break the transfer.
const progressStream = (stream, onProgress, totalBytes) => {
    if (typeof onProgress !== 'function') {
        return stream
    }
    let bytesReceived = 0
    const counter = new stream_1.Transform({
        transform(chunk, _encoding, callback) {
            bytesReceived += chunk.length
            try {
                onProgress({ bytesReceived, totalBytes })
            }
            catch { }
            callback(null, chunk)
        }
    })
    stream_1.pipeline(stream, counter, () => { })
    return counter
}

// Slices [start, endInclusive] out of a stream. Used when a server ignores a
// Range request and answers 200 with the whole body: the caller asked for a
// byte range, so returning the full body would corrupt offsets/decryption.
const sliceStream = (stream, start, endInclusive) => {
    let position = 0
    const slicer = new stream_1.Transform({
        transform(chunk, _encoding, callback) {
            const chunkStart = position
            position += chunk.length
            const from = Math.max(start - chunkStart, 0)
            const to = endInclusive === undefined ? chunk.length : Math.min(endInclusive - chunkStart + 1, chunk.length)
            if (to > from) {
                this.push(chunk.subarray(from, to))
            }
            callback()
        }
    })
    stream_1.pipeline(stream, slicer, () => { })
    return slicer
}

// Headers may arrive as a plain object, an array of [name, value] pairs, or a
// fetch Headers instance (HeadersInit). Spreading the last two loses every
// header, so normalize to a plain object first. Names are case-insensitive:
// a later entry replaces an earlier one whatever its casing.
const normalizeHeaders = (headers) => {
    if (!headers) {
        return {}
    }
    const entries = Array.isArray(headers)
        ? headers
        : typeof headers.entries === 'function'
            ? headers.entries()
            : Object.entries(headers)
    const normalized = {}
    for (const [name, value] of entries) {
        for (const existing of Object.keys(normalized)) {
            if (existing.toLowerCase() === String(name).toLowerCase()) {
                delete normalized[existing]
            }
        }
        normalized[name] = value
    }
    return normalized
}

const parseRangeHeader = (headers) => {
    const normalized = normalizeHeaders(headers)
    const range = normalized.Range ?? normalized.range
    const match = typeof range === 'string' && /^bytes=(\d+)-(\d*)$/.exec(range.trim())
    if (!match) {
        return undefined
    }
    return { start: Number(match[1]), end: match[2] === '' ? undefined : Number(match[2]) }
}

const getImageProcessingLibrary = async () => {
    const sharp = await (Promise.resolve().then(() => __importStar(require('sharp'))).catch(() => { }))
    if (sharp) {
        return { sharp }
    }
    // #3497: jimp only without sharp, because it takes much longer to
    // load and about 20 MB of memory
    const _jimp = await (Promise.resolve().then(() => __importStar(require('jimp'))).catch(() => { }))
    const jimp = _jimp?.default || _jimp
    if (jimp) {
        return { jimp }
    }
    throw new boom_1.Boom('No image processing library available. Install the optional "sharp" or "jimp" package to process media thumbnails.')
}

const hkdfInfoKey = (type) => {
    const normalized = normalizeMediaType(type)
    const override = loadDefaults().MEDIA_HKDF_INFO_OVERRIDES[normalized]
    if (override) {
        return override
    }
    const hkdfInfo = loadDefaults().MEDIA_HKDF_KEY_MAPPING[normalized]
    if (!hkdfInfo) {
        // 'ppic'/'product-catalog-image' map to '' (unencrypted) and unknown
        // types used to derive "WhatsApp undefined Keys" silently.
        throw new boom_1.Boom(`Unsupported media type for encrypted media: ${type}`, {
            statusCode: 400,
            data: { mediaType: type }
        })
    }
    return `WhatsApp ${hkdfInfo} Keys`
}

const getRawMediaUploadData = async (media, mediaType, logger, opts) => {
    const { stream } = await getStream(media, opts)
    logger?.debug('got stream for raw upload')
    const hasher = Crypto.createHash('sha256')
    const filePath = tmpFilePath(mediaType)
    const writer = makeTmpFileWriter(filePath)
    let fileLength = 0
    try {
        for await (const data of stream) {
            throwIfAborted(opts?.signal)
            fileLength += data.length
            hasher.update(data)
            await writer.write(data)
            try { opts?.onProgress?.({ bytesReceived: fileLength }) } catch { }
        }
        await writer.finish()
        stream.destroy()
        const fileSha256 = hasher.digest()
        logger?.debug('hashed data for raw upload')
        return {
            filePath: filePath,
            fileSha256,
            fileLength
        }
    }
    catch (error) {
        stream.destroy()
        await writer.discard()
        throw error
    }
}

/** generates all the keys required to encrypt/decrypt & sign a media message */
async function getMediaKeys(buffer, mediaType) {
    if (!buffer) {
        throw new boom_1.Boom('Cannot derive from empty media key')
    }
    if (typeof buffer === 'string') {
        buffer = Buffer.from(buffer.replace('data:base64,', ''), 'base64')
    }
    // expand using HKDF to 112 bytes, also pass in the relevant app info
    const expandedMediaKey = await loadCrypto().hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) })
    return {
        iv: expandedMediaKey.slice(0, 16),
        cipherKey: expandedMediaKey.slice(16, 48),
        macKey: expandedMediaKey.slice(48, 80),
    }
}

// ffmpeg is spawned with an argument array (no shell), but its own options
// can still be injected through values, and a crafted file can keep it
// running or producing output forever. Validate the values, bound the run
// time and the output, and keep only the tail of stderr.
const DEFAULT_FFMPEG_TIMEOUT_MS = 30000
const runFfmpeg = (args, { timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS, maxOutputBytes = 16 * 1024 * 1024, input, signal } = {}) => {
    throwIfAborted(signal)
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
        return Promise.reject(new boom_1.Boom('ffmpeg timeoutMs must be a non-negative number', { statusCode: 400 }))
    }
    return new Promise((resolve, reject) => {
        const ffmpeg = child_process_1.spawn('ffmpeg', args)
        const chunks = []
        let outputBytes = 0
        let errorOutput = ''
        let settled = false
        const finish = (fn, value) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener?.('abort', onAbort)
            fn(value)
        }
        const kill = () => { try { ffmpeg.kill('SIGKILL') } catch { } }
        const onAbort = () => {
            kill()
            finish(reject, signal.reason instanceof Error ? signal.reason : new boom_1.Boom('Operation aborted', { statusCode: 499 }))
        }
        const timer = timeoutMs ? setTimeout(() => {
            kill()
            finish(reject, new boom_1.Boom(`ffmpeg timed out after ${timeoutMs}ms`, { statusCode: 504 }))
        }, timeoutMs) : undefined
        timer?.unref?.()
        signal?.addEventListener?.('abort', onAbort, { once: true })
        ffmpeg.stdout.on('data', chunk => {
            outputBytes += chunk.length
            if (outputBytes > maxOutputBytes) {
                kill()
                finish(reject, new boom_1.Boom(`ffmpeg output exceeds the ${maxOutputBytes} byte limit`, { statusCode: 413 }))
                return
            }
            chunks.push(chunk)
        })
        ffmpeg.stderr.on('data', data => {
            errorOutput = (errorOutput + data.toString()).slice(-8192)
        })
        ffmpeg.on('error', error => finish(reject, error))
        ffmpeg.on('close', code => {
            if (code === 0) return finish(resolve, Buffer.concat(chunks))
            finish(reject, new Error(`ffmpeg exited with code ${code}\n${errorOutput}`))
        })
        if (input) {
            ffmpeg.stdin.on('error', () => { })
            ffmpeg.stdin.end(input)
        }
    })
}

const assertFfmpegPathArg = (value, label) => {
    if (typeof value !== 'string' || !value || value.startsWith('-') || value.includes('\0')) {
        throw new boom_1.Boom(`${label} must be a file path that does not start with "-"`, { statusCode: 400 })
    }
    return value
}

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = async (videoPath, time = '00:00:00', size = { width: 320 }, options = {}) => {
    assertFfmpegPathArg(videoPath, 'videoPath')
    // A URL input is downloaded below, never fetched by ffmpeg itself;
    // other schemes (file://, concat:, pipe:) are refused outright.
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(videoPath)?.[1]?.toLowerCase()
    const isUrlInput = !!scheme && !/^[a-z]:[\\/]/i.test(videoPath)
    if (isUrlInput && scheme !== 'http' && scheme !== 'https') {
        throw new boom_1.Boom('video thumbnail input must be a file path or an http(s) URL', { statusCode: 400 })
    }
    // F13: ffmpeg must never fetch the URL itself -- it re-resolves DNS
    // (rebinding past the check) and follows redirects unchecked.
    // Download through getHttpStream instead (public-address guard,
    // pinned DNS, per-hop redirect validation, byte cap) to a tmp
    // file, then run ffmpeg on the file only.
    let downloadedPath
    if (isUrlInput) {
        const stream = await getHttpStream(videoPath, {
            signal: options.signal,
            agent: options.agent ?? options.fetchAgent,
            allowNonPublicUrl: options.allowNonPublicUrl,
            allowNonStandardPort: options.allowNonStandardPort,
            maxContentLength: options.maxInputBytes ?? 64 * 1024 * 1024,
            timeout: options.timeout ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS
        })
        downloadedPath = tmpFilePath('video-thumb', '-download')
        const writer = makeTmpFileWriter(downloadedPath)
        try {
            for await (const chunk of stream) {
                await writer.write(chunk)
            }
            await writer.finish()
        } catch (error) {
            stream.destroy?.()
            await writer.discard()
            throw error
        }
        videoPath = downloadedPath
    }
    try {
        return await extractVideoThumbFromFile(videoPath, time, size, options)
    } finally {
        if (downloadedPath) {
            await removeTmpFile(downloadedPath)
        }
    }
}

const extractVideoThumbFromFile = async (videoPath, time, size, options) => {
    if (typeof time !== 'string' || !/^(\d+(\.\d+)?|\d{1,2}:\d{2}:\d{2}(\.\d+)?)$/.test(time)) {
        throw new boom_1.Boom('video thumbnail time must be seconds or HH:MM:SS', { statusCode: 400 })
    }
    const width = size?.width ?? 320
    if (!Number.isInteger(width) || width < 16 || width > 1920) {
        throw new boom_1.Boom('video thumbnail width must be an integer between 16 and 1920', { statusCode: 400 })
    }
    const args = [
        '-nostdin',
        '-protocol_whitelist', 'file,crypto',
        '-format_whitelist',
        'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,asf,flv,mpeg,mpegts,mpegvideo,m4v,h264,hevc,ogg,gif,dv,mxf,rm,wtv',
        '-ss', time,
        '-i', videoPath.startsWith('file:') ? videoPath : `file:${videoPath}`,
        '-y',
        // video stream only, no audio/subtitle/data streams
        '-map', '0:v:0',
        '-an',
        '-vf', `scale=${width}:-1`,
        '-vframes', '1',
        '-f', 'image2',
        '-vcodec', 'mjpeg',
        'pipe:1'
    ]
    return runFfmpeg(args, {
        // hard 60s ceiling for thumbnails, whatever the caller asked
        // (0/undefined would otherwise disable the timeout entirely)
        timeoutMs: Math.min(options.timeoutMs || size?.timeoutMs || 60000, 60000),
        maxOutputBytes: options.maxOutputBytes ?? 10 * 1024 * 1024,
        signal: options.signal
    })
}

const toOpusAudio = (buffer, options = {}) => {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        return Promise.reject(new TypeError('toOpusAudio requires a non-empty Buffer'))
    }
    const bitrate = options.bitrate ?? '64k'
    if (typeof bitrate !== 'string' || !/^\d{1,4}k$/.test(bitrate)) {
        return Promise.reject(new boom_1.Boom('opus bitrate must look like "64k"', { statusCode: 400 }))
    }
    const args = [
        '-nostdin',
        '-protocol_whitelist', 'pipe',
        '-i', 'pipe:0',
        '-vn',
        '-c:a', 'libopus',
        '-b:a', bitrate,
        '-f', 'ogg',
        'pipe:1'
    ]
    return runFfmpeg(args, {
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024,
        input: buffer,
        signal: options.signal
    })
}

/**
 * Checks the WebP header for the animation flag: a RIFF/WEBP file whose first
 * chunk is VP8X, with bit 0x02 set in the VP8X flags byte.
 */
const isAnimatedWebp = (buffer) =>
    buffer.length >= 21 &&
    buffer.toString('latin1', 0, 4) === 'RIFF' &&
    buffer.toString('latin1', 8, 12) === 'WEBP' &&
    buffer.toString('latin1', 12, 16) === 'VP8X' &&
    (buffer[20] & 0x02) !== 0

const isAnimatedWebpFile = async (filePath) => {
    const file = await fs_1.promises.open(filePath, 'r')
    try {
        const header = Buffer.alloc(21)
        const { bytesRead } = await file.read(header, 0, header.length, 0)
        return isAnimatedWebp(header.subarray(0, bytesRead))
    }
    finally {
        await file.close()
    }
}

// Resolves an image input (Buffer, stream, http(s) URL, file path) to a
// Buffer or a local path sharp/jimp can read. A URL string handed straight to
// sharp is treated as a filename and crashes, so URLs are fetched (bounded)
// first. Used by thumbnails and profile pictures alike.
const MAX_IMAGE_INPUT_BYTES = 64 * 1024 * 1024
// F23: a small compressed file can declare gigantic dimensions
// (decompression bomb). Sharp gets limitInputPixels; jimp has no such
// option, so dimensions are probed from the header before decode.
const MAX_IMAGE_PIXELS = 100 * 1000 * 1000
const probeImageDimensions = (buffer) => {
    try {
        if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null
        if (buffer[0] === 0x89 && buffer.toString('latin1', 1, 4) === 'PNG') {
            return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
        }
        if (buffer.toString('latin1', 0, 3) === 'GIF') {
            return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
        }
        if (buffer.toString('latin1', 0, 2) === 'BM' && buffer.length >= 26) {
            return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) }
        }
        if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP' &&
            buffer.toString('latin1', 12, 16) === 'VP8X' && buffer.length >= 30) {
            return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) }
        }
        if (buffer[0] === 0xff && buffer[1] === 0xd8) {
            let offset = 2
            while (offset + 9 < buffer.length) {
                if (buffer[offset] !== 0xff) break
                const marker = buffer[offset + 1]
                const length = buffer.readUInt16BE(offset + 2)
                if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
                    return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
                }
                if (length < 2) break
                offset += 2 + length
            }
        }
    } catch { }
    return null
}
const assertImagePixelsWithinLimit = async (input) => {
    let buffer = Buffer.isBuffer(input) ? input : null
    if (!buffer && typeof input === 'string') {
        const handle = await fs_1.promises.open(input, 'r').catch(() => null)
        if (handle) {
            try {
                buffer = Buffer.alloc(65536)
                const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
                buffer = buffer.subarray(0, bytesRead)
            } finally {
                await handle.close()
            }
        }
    }
    const dimensions = buffer && probeImageDimensions(buffer)
    if (dimensions && dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
        throw new boom_1.Boom(
            `image dimensions ${dimensions.width}x${dimensions.height} exceed the ${MAX_IMAGE_PIXELS} pixel limit`,
            { statusCode: 413 })
    }
    return dimensions
}
const assertImageFileSize = (filePath) => {
    if (fs_1.statSync(filePath).size > MAX_IMAGE_INPUT_BYTES) {
        throw new boom_1.Boom(`image exceeds the ${MAX_IMAGE_INPUT_BYTES} byte limit`, { statusCode: 413 })
    }
}
const resolveImageInput = async (input, options = {}) => {
    throwIfAborted(options.signal)
    if (Buffer.isBuffer(input)) {
        if (!input.length) throw new boom_1.Boom('image buffer is empty', { statusCode: 400 })
        if (input.length > MAX_IMAGE_INPUT_BYTES) {
            throw new boom_1.Boom(`image exceeds the ${MAX_IMAGE_INPUT_BYTES} byte limit`, { statusCode: 413 })
        }
        return input
    }
    if (input instanceof stream_1.Readable || (input && typeof input.pipe === 'function')) {
        return toBuffer(input, MAX_IMAGE_INPUT_BYTES)
    }
    // F4: a local file is only read through the explicit { path } form
    // or with allowLocalFiles: true. A bare string / { url } value that
    // happens to be a path must not turn untrusted input into a file read.
    if (input && typeof input === 'object' && typeof input.path === 'string' && input.path) {
        if (!fs_1.existsSync(input.path)) {
            throw new boom_1.Boom(`image file does not exist: ${input.path}`, { statusCode: 404 })
        }
        assertImageFileSize(input.path)
        return input.path
    }
    const urlStr = input instanceof URL ? input.toString() : input
    if (typeof urlStr === 'string' && /^https?:\/\//i.test(urlStr)) {
        const stream = await getHttpStream(urlStr, {
            ...options,
            maxContentLength: options.maxContentLength ?? 32 * 1024 * 1024,
            timeout: options.timeout ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS,
            maxRedirects: options.maxRedirects ?? 5
        })
        return toBuffer(stream, MAX_IMAGE_INPUT_BYTES)
    }
    if (typeof urlStr === 'string' && urlStr) {
        if (options.allowLocalFiles !== true) {
            throw new boom_1.Boom('local image files require { path } or allowLocalFiles: true', { statusCode: 400 })
        }
        const filePath = urlStr.startsWith('file://')
            ? decodeURIComponent(new URL(urlStr).pathname)
            : urlStr
        if (!fs_1.existsSync(filePath)) {
            throw new boom_1.Boom(`image file does not exist: ${filePath}`, { statusCode: 404 })
        }
        assertImageFileSize(filePath)
        return filePath
    }
    throw new boom_1.Boom('image input must be a Buffer, stream, { url } or { path }', { statusCode: 400 })
}

// EXIF orientation 5-8 swaps width/height once the image is auto-rotated.
const orientedDimensions = (dimensions) => {
    const swap = dimensions?.orientation >= 5 && dimensions?.orientation <= 8
    return {
        width: swap ? dimensions.height : dimensions?.width,
        height: swap ? dimensions.width : dimensions?.height
    }
}

const extractImageThumb = async (bufferOrFilePath, widthOrHdMode = 32, options = {}) => {
    // Determine width and quality based on parameter type
    // If boolean true (HD mode), use larger width for higher quality thumbnail
    const width = typeof widthOrHdMode === 'boolean'
        ? (widthOrHdMode ? 320 : 32)  // HD mode: 320px, normal: 32px
        : widthOrHdMode
    if (!Number.isInteger(width) || width < 1 || width > 4096) {
        throw new boom_1.Boom('thumbnail width must be an integer between 1 and 4096', { statusCode: 400 })
    }
    const quality = typeof widthOrHdMode === 'boolean' && widthOrHdMode ? 85 : 50  // HD mode: 85% quality
    bufferOrFilePath = await resolveImageInput(bufferOrFilePath, options)
    const lib = await getImageProcessingLibrary()
    if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
        const img = lib.sharp.default(bufferOrFilePath, { limitInputPixels: MAX_IMAGE_PIXELS })
        const dimensions = await img.metadata()
        if (dimensions.width && dimensions.height &&
            dimensions.width * dimensions.height > MAX_IMAGE_PIXELS) {
            throw new boom_1.Boom('image dimensions exceed the pixel limit', { statusCode: 413 })
        }
        const buffer = await img
            .rotate() // apply EXIF orientation; without it phone photos thumb sideways
            .resize(width)
            .jpeg({ quality })
            .toBuffer()
        return {
            buffer,
            original: orientedDimensions(dimensions),
        }
    }
    else if ('jimp' in lib && typeof lib.jimp?.read === 'function') {
        const { read, MIME_JPEG, RESIZE_BEZIER, AUTO } = lib.jimp
        await assertImagePixelsWithinLimit(bufferOrFilePath)
        const jimp = await read(bufferOrFilePath)
        if (jimp.getWidth() * jimp.getHeight() > MAX_IMAGE_PIXELS) {
            throw new boom_1.Boom('image dimensions exceed the pixel limit', { statusCode: 413 })
        }
        const orientation = jimp._exif?.tags?.Orientation
        if (orientation === 3) jimp.rotate(180)
        else if (orientation === 6) jimp.rotate(90)
        else if (orientation === 8) jimp.rotate(270)
        const dimensions = {
            width: jimp.getWidth(),
            height: jimp.getHeight()
        }
        const buffer = await jimp
            .quality(quality)
            .resize(width, AUTO, RESIZE_BEZIER)
            .getBufferAsync(MIME_JPEG)
        return {
            buffer,
            original: dimensions
        }
    }
    else {
        throw new boom_1.Boom('No image processing library available')
    }
}

const encodeBase64EncodedStringForUpload = (b64) => (encodeURIComponent(b64
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/\=+$/, '')))
    
const generateProfilePicture = async (mediaUpload, options = {}) => {
    let input
    if (Buffer.isBuffer(mediaUpload) || typeof mediaUpload === 'string' || mediaUpload instanceof URL) {
        input = mediaUpload
    }
    else if (mediaUpload && typeof mediaUpload === 'object' && 'path' in mediaUpload && mediaUpload.path) {
        input = { path: String(mediaUpload.path) }
    }
    else if (mediaUpload && typeof mediaUpload === 'object' && 'url' in mediaUpload && mediaUpload.url) {
        input = mediaUpload.url instanceof URL ? mediaUpload.url : mediaUpload.url.toString()
    }
    else if (mediaUpload && typeof mediaUpload === 'object' && 'stream' in mediaUpload && mediaUpload.stream) {
        input = mediaUpload.stream
    }
    else {
        throw new boom_1.Boom('generateProfilePicture requires a Buffer, { url }, { path } or { stream }', { statusCode: 400 })
    }
    // a { url: 'https://...' } used to reach sharp as a "filename" and crash
    const bufferOrFilePath = await resolveImageInput(input, options)
    const lib = await getImageProcessingLibrary()
    let img
    if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
        img = await lib.sharp.default(bufferOrFilePath, { limitInputPixels: MAX_IMAGE_PIXELS })
            .rotate() // EXIF orientation, same as thumbnails
            .resize(720, 720, {
                fit: 'inside',
            })
            .jpeg({ quality: 50 })
            .toBuffer()
    }
    else if ('jimp' in lib && typeof lib.jimp?.read === 'function') {
        const { read, MIME_JPEG } = lib.jimp
        await assertImagePixelsWithinLimit(bufferOrFilePath)
        const image = await read(bufferOrFilePath)
        if (image.getWidth() * image.getHeight() > MAX_IMAGE_PIXELS) {
            throw new boom_1.Boom('image dimensions exceed the pixel limit', { statusCode: 413 })
        }
        const orientation = image._exif?.tags?.Orientation
        if (orientation === 3) image.rotate(180)
        else if (orientation === 6) image.rotate(90)
        else if (orientation === 8) image.rotate(270)
        img = await image.scaleToFit(720, 720).getBufferAsync(MIME_JPEG)
    }
    else {
        throw new boom_1.Boom('No image processing library available')
    }
    return { img }
}

/** gets the SHA256 of the given media message */
const mediaMessageSHA256B64 = (message) => {
    if (!message || typeof message !== 'object') {
        return undefined
    }
    // the first value is not always the media (contextInfo etc. may come
    // first, or the first media field may be undefined): find the first
    // value that actually carries a fileSha256
    for (const media of Object.values(message)) {
        const sha = media && typeof media === 'object' ? media.fileSha256 : undefined
        if (sha?.length) {
            return Buffer.from(sha).toString('base64')
        }
        const nested = media?.product?.productImage?.fileSha256
        if (nested?.length) {
            return Buffer.from(nested).toString('base64')
        }
    }
    return undefined
}

const MAX_AUDIO_STREAM_BYTES = 64 * 1024 * 1024
const readAudioDurationSafely = async (source) => {
    try {
        return await audio_duration_1.readAudioDuration(source)
    }
    catch (error) {
        if (error instanceof RangeError) {
            return undefined
        }
        throw error
    }
}
// Duration from file headers (Ogg/MP4/MP3/AAC/WAV/AMR/FLAC), no music-metadata.
// Unknown formats give undefined instead of throwing.
async function getAudioDuration(buffer) {
    if (Buffer.isBuffer(buffer)) {
        return readAudioDurationSafely(audio_duration_1.bufferSource(buffer))
    }
    if (typeof buffer === 'string') {
        const file = await fs_1.promises.open(buffer, 'r')
        try {
            return await readAudioDurationSafely(await audio_duration_1.fileSource(file))
        }
        finally {
            await file.close()
        }
    }
    const chunks = []
    let length = 0
    for await (const chunk of buffer) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        length += data.length
        if (length > MAX_AUDIO_STREAM_BYTES) {
            return undefined
        }
        chunks.push(data)
    }
    return readAudioDurationSafely(audio_duration_1.bufferSource(Buffer.concat(chunks)))
}

/**
  referenced from and modifying https://github.com/wppconnect-team/wa-js/blob/main/src/chat/functions/prepareAudioWaveform.ts
 */
async function getAudioWaveform(buffer, logger) {
    try {
        const { default: decoder } = await eval('import(\'audio-decode\')')
        let audioData
        if (Buffer.isBuffer(buffer)) {
            audioData = buffer
        }
        else if (typeof buffer === 'string') {
            const rStream = fs_1.createReadStream(buffer)
            audioData = await toBuffer(rStream, MAX_AUDIO_STREAM_BYTES)
        }
        else {
            audioData = await toBuffer(buffer, MAX_AUDIO_STREAM_BYTES)
        }
        // audio-decode 2.x returns an AudioBuffer; 3.x+ return { channelData, sampleRate }
        // it reads the whole ArrayBuffer behind a view, so pass a copy that starts at the audio:
        // a Buffer can be a slice of Node's shared pool, with other bytes in front of it (#3233)
        const decoded = await decoder(new Uint8Array(audioData))
        const rawData = typeof decoded?.getChannelData === 'function' ? decoded.getChannelData(0) : decoded?.channelData?.[0]
        if (!rawData?.length) {
            throw new Error('decoded audio has no channel data')
        }
        const samples = 64 // Number of samples we want to have in our final data set
        // short clips (<64 samples) used to get blockSize 0 -> NaN waveform
        const blockSize = Math.max(1, Math.floor(rawData.length / samples))
        const filteredData = []
        for (let i = 0; i < samples; i++) {
            // #3429: short clips spread samples proportionally over the bars
            const blockStart = rawData.length < samples
                ? Math.floor(i * rawData.length / samples)
                : Math.min(blockSize * i, rawData.length - 1)
            const blockEnd = Math.min(blockStart + blockSize, rawData.length)
            let sum = 0
            for (let j = blockStart; j < blockEnd; j++) {
                const value = Math.abs(rawData[j])
                if (Number.isFinite(value)) sum += value
            }
            filteredData.push(blockEnd > blockStart ? sum / (blockEnd - blockStart) : 0)
        }
        const peak = Math.max(...filteredData)
        if (!peak || !Number.isFinite(peak)) {
            // silent audio: peak 0 used to give multiplier Infinity -> NaN bytes
            return new Uint8Array(samples)
        }
        const normalizedData = filteredData.map((n) => n / peak)
        // Generate waveform like WhatsApp
        const waveform = new Uint8Array(normalizedData.map((n) => Math.min(100, Math.max(0, Math.floor(100 * n)))))
        return waveform
    }
    catch (e) {
        logger?.debug('Failed to generate waveform: ' + e)
    }
}

// Duration & display size of an MP4/MOV from its moov box, no ffmpeg needed.
// Returns undefined if not MP4/MOV or neither value is present.
const getVideoMetadata = async (filePath) => {
    const file = await fs_1.promises.open(filePath, 'r')
    try {
        const source = await audio_duration_1.fileSource(file)
        const budget = audio_duration_1.newMp4BoxBudget()
        const moov = (await audio_duration_1.readMp4Boxes(source, 0, source.size, budget)).find(box => box.type === 'moov')
        if (!moov) {
            return undefined
        }
        const moovChildren = await audio_duration_1.readMp4Boxes(source, moov.start, moov.end, budget)
        const metadata = {}
        const mvhd = await audio_duration_1.readMp4TimedHeader(source, moovChildren.find(box => box.type === 'mvhd'))
        if (mvhd) {
            const seconds = Math.ceil(mvhd.duration / mvhd.timescale)
            if (seconds <= 0xffffffff) {
                metadata.seconds = seconds
            }
        }
        for (const trak of moovChildren.filter(box => box.type === 'trak')) {
            const trakChildren = await audio_duration_1.readMp4Boxes(source, trak.start, trak.end, budget)
            const mdia = trakChildren.find(box => box.type === 'mdia')
            const hdlr = mdia && (await audio_duration_1.readMp4Boxes(source, mdia.start, mdia.end, budget)).find(box => box.type === 'hdlr')
            const tkhd = trakChildren.find(box => box.type === 'tkhd')
            if (!hdlr || !tkhd) {
                continue
            }
            const handlerType = (await audio_duration_1.readMp4BoxData(source, hdlr, 12)).toString('latin1', 8, 12)
            if (handlerType !== 'vide') {
                continue
            }
            const data = await audio_duration_1.readMp4BoxData(source, tkhd, 96)
            const isV1 = data[0] === 1
            const matrixOffset = isV1 ? 52 : 40
            if ((data[0] !== 0 && !isV1) || data.length < matrixOffset + 44) {
                continue
            }
            const width = Math.round(data.readUInt32BE(matrixOffset + 36) / 0x10000)
            const height = Math.round(data.readUInt32BE(matrixOffset + 40) / 0x10000)
            if (!width || !height) {
                continue
            }
            const isRotated = data.readInt32BE(matrixOffset) === 0 && data.readInt32BE(matrixOffset + 16) === 0
            metadata.width = isRotated ? height : width
            metadata.height = isRotated ? width : height
            break
        }
        return metadata.seconds || metadata.width ? metadata : undefined
    }
    finally {
        await file.close()
    }
}

const toReadable = (buffer) => {
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
        throw new boom_1.Boom('toReadable requires a Buffer', { statusCode: 400 })
    }
    const readable = new stream_1.Readable({ read: () => { } })
    readable.push(Buffer.from(buffer))
    readable.push(null)
    return readable
}

const toBuffer = async (stream, maxBytes) => {
    if (!stream || (typeof stream[Symbol.asyncIterator] !== 'function' && typeof stream.pipe !== 'function')) {
        throw new boom_1.Boom('toBuffer requires a readable stream', { statusCode: 400 })
    }
    const chunks = []
    let length = 0
    for await (const chunk of stream) {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        length += data.length
        if (maxBytes && length > maxBytes) {
            stream.destroy?.()
            throw new boom_1.Boom(`content exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        chunks.push(data)
    }
    stream.destroy?.()
    return Buffer.concat(chunks)
}

const getStream = async (item, opts) => {
    throwIfAborted(opts?.signal)
    // F10: every source (buffer/stream/file/URL) is bounded by default
    // while it is written to a tmp file; maxContentLength: 0/Infinity
    // opts out explicitly. URL sources are already limited inside
    // getHttpStream with the same value, this covers the rest.
    const maxBytes = resolveMaxBytes(opts?.maxContentLength ?? opts?.maxBytes)
    const bounded = (stream) => limitStream(stream, maxBytes, 'media')
    if (Buffer.isBuffer(item) || item instanceof Uint8Array) {
        if (item.length > maxBytes) {
            throw new boom_1.Boom(`media exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        return { stream: toReadable(item), type: 'buffer' }
    }
    if (!item || typeof item !== 'object') {
        throw new boom_1.Boom('media must be a Buffer, { stream }, { url } or { path }', { statusCode: 400 })
    }
    if ('stream' in item && item.stream) {
        if (typeof item.stream.pipe !== 'function' && typeof item.stream[Symbol.asyncIterator] !== 'function') {
            throw new boom_1.Boom('media stream is not a readable stream', { statusCode: 400 })
        }
        return { stream: bounded(item.stream), type: 'readable' }
    }
    // F4: { path } is the explicit local-file form. { url } with a path
    // or file:// value is refused unless the caller opted in with
    // allowLocalFiles: true, so a user-supplied "URL" cannot read
    // local files (auth creds included) and send them as media.
    if ('path' in item && item.path) {
        const filePath = String(item.path)
        if (!fs_1.existsSync(filePath)) {
            throw new boom_1.Boom(`media file does not exist: ${filePath}`, { statusCode: 404 })
        }
        return { stream: bounded(fs_1.createReadStream(filePath)), type: 'file', filePath }
    }
    if (!('url' in item) || !item.url) {
        throw new boom_1.Boom('media must be a Buffer, { stream }, { url } or { path }', { statusCode: 400 })
    }
    const urlStr = item.url.toString()
    if (urlStr.startsWith('data:')) {
        const comma = urlStr.indexOf(',')
        if (comma < 0 || !/;base64$/i.test(urlStr.slice(0, comma))) {
            throw new boom_1.Boom('media data URL must be base64-encoded', { statusCode: 400 })
        }
        if (Number.isFinite(maxBytes) && (urlStr.length - comma - 1) * 3 / 4 > maxBytes) {
            throw new boom_1.Boom(`media exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        const buffer = Buffer.from(urlStr.slice(comma + 1), 'base64')
        if (!buffer.length) {
            throw new boom_1.Boom('media data URL is empty', { statusCode: 400 })
        }
        return { stream: toReadable(buffer), type: 'buffer' }
    }
    if (/^https?:\/\//i.test(urlStr)) {
        return { stream: await getHttpStream(item.url, opts), type: 'remote' }
    }
    if (opts?.allowLocalFiles !== true) {
        throw new boom_1.Boom('media url must be http(s) or a data URL; local files require { path } or allowLocalFiles: true', { statusCode: 400 })
    }
    let filePath = urlStr
    if (urlStr.startsWith('file://')) {
        try {
            filePath = decodeURIComponent(new URL(urlStr).pathname)
        }
        catch {
            throw new boom_1.Boom(`invalid media file URL: ${urlStr}`, { statusCode: 400 })
        }
    }
    // a missing path used to surface as an unhandled stream error (or, in
    // getFile, as the path text itself); fail here with a clear error
    if (!fs_1.existsSync(filePath)) {
        throw new boom_1.Boom(`media file does not exist: ${filePath}`, { statusCode: 404 })
    }
    return { stream: bounded(fs_1.createReadStream(filePath)), type: 'file', filePath }
}

/** generates a thumbnail for a given media, if required */
async function generateThumbnail(file, mediaType, options) {
    let thumbnail
    let originalImageDimensions

    // For HD mode, generate higher quality thumbnails
    const hdMode = options?.hdMode === true

    if (mediaType === 'image') {
        const { buffer, original } = await extractImageThumb(file, hdMode, { ...options, allowLocalFiles: true })
        thumbnail = buffer.toString('base64')
        if (original.width && original.height) {
            originalImageDimensions = {
                width: original.width,
                height: original.height,
            }
        }
    }
    else if (mediaType === 'video') {
        try {
            // For HD mode, use larger thumbnail size
            const thumbSize = hdMode ? { width: 320, height: 180 } : { width: 32, height: 32 }
            const buff = await extractVideoThumb(file, '00:00:00', thumbSize, options)
            thumbnail = buff.toString('base64')
        }
        catch (err) {
            options?.logger?.debug('could not generate video thumb: ' + err)
        }
    }
    return {
        thumbnail,
        originalImageDimensions
    }
}

const MAX_MEDIA_REDIRECTS = 5

// Callers pass the proxy in different shapes: { agent }, { fetchAgent },
// { options: { agent } } (downloadContentFromMessage) or axios httpsAgent.
// Normalize them all here so none is silently dropped. A nested `options`
// object wins over top-level keys, matching the documented download shape.
const normalizeHttpOptions = (options = {}) => {
    const { options: nested, agent, fetchAgent, dispatcher: _dispatcher, isAllowedRedirect, onProgress, allowNonPublicUrl, allowNonStandardPort, allowUrlCredentials, allowLocalFiles: _allowLocal, reuploadRequest: _reupload, updateMediaMessage: _updateMedia, verifyFileSha256: _verify, ...rest } = options || {}
    const nestedOpts = nested && typeof nested === 'object' ? nested : {}
    const { agent: nestedAgent, fetchAgent: nestedFetchAgent, dispatcher: _nestedDispatcher, isAllowedRedirect: nestedRedirect, onProgress: nestedProgress, allowNonPublicUrl: nestedAllowNonPublicUrl, allowNonStandardPort: nestedAllowPort, allowUrlCredentials: nestedAllowCreds, allowLocalFiles: _nestedAllowLocal, ...nestedRest } = nestedOpts
    const merged = { ...rest, ...nestedRest }
    const resolvedAgent = nestedAgent ?? nestedFetchAgent ?? agent ?? fetchAgent ?? merged.httpsAgent ?? merged.httpAgent
    delete merged.agent
    delete merged.fetchAgent
    // an undici dispatcher/agent (with .dispatch) cannot be used by axios
    if (resolvedAgent && typeof resolvedAgent.dispatch !== 'function') {
        merged.httpsAgent ??= resolvedAgent
        merged.httpAgent ??= resolvedAgent
    }
    if (merged.timeout === undefined) {
        merged.timeout = DEFAULT_HTTP_IDLE_TIMEOUT_MS
    }
    return {
        axiosOptions: merged,
        isAllowedRedirect: isAllowedRedirect ?? nestedRedirect,
        onProgress: onProgress ?? nestedProgress,
        allowNonPublicUrl: allowNonPublicUrl ?? nestedAllowNonPublicUrl,
        // F13 opt-ins for the SSRF guard, per fetch
        urlGuardOptions: {
            allowNonStandardPort: allowNonStandardPort ?? nestedAllowPort,
            allowUrlCredentials: allowUrlCredentials ?? nestedAllowCreds
        }
    }
}

/**
 * Fetches an http(s) URL as a stream.
 *
 * SSRF guard (same checks as link previews): by default the URL — and
 * every redirect hop — must resolve only to public addresses
 * (loopback/private/link-local/metadata ranges are refused), and DNS
 * is pinned through the link-preview agents so the address checked is
 * the address dialed. Media URLs often come from message content or
 * other untrusted input, so this is on unless the caller explicitly
 * opts out with `allowNonPublicUrl: true` for a trusted local/LAN URL
 * (e.g. a dev server). Local files stay available through the explicit
 * file-path / file:// forms of getStream/getFile, never through here.
 */
const getHttpStream = async (url, options = {}) => {
    const { axiosOptions, isAllowedRedirect: callerRedirectCheck, onProgress, allowNonPublicUrl, urlGuardOptions } = normalizeHttpOptions(options)
    let isAllowedRedirect = callerRedirectCheck
    if (allowNonPublicUrl !== true) {
        // link-preview is required lazily: it requires this module at load
        const { assertPublicHttpUrl, publicHttpAgent, publicHttpsAgent } = require('./link-preview')
        await assertPublicHttpUrl(url.toString(), urlGuardOptions)
        // pin DNS validation to the connection unless the caller routes
        // through their own agent/proxy. F13: with a proxy/agent the
        // up-front and per-redirect public-address checks above still
        // run, but DNS resolution itself happens at the proxy, so the
        // rebinding pin cannot apply -- only route untrusted URLs
        // through a proxy you trust to resolve them safely. An
        // env-configured proxy counts too: axios dials the proxy through
        // the pinned agent, whose lookup then rejects the proxy host
        // itself (often a private/fake-IP name) and breaks every fetch.
        const envProxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY
        const proxyConfigured = axiosOptions.proxy === false ? false : !!(axiosOptions.proxy || envProxy)
        if (!proxyConfigured && !axiosOptions.httpAgent && !axiosOptions.httpsAgent) {
            axiosOptions.httpAgent = publicHttpAgent
            axiosOptions.httpsAgent = publicHttpsAgent
        }
        // revalidate every hop, composed with any caller redirect policy;
        // providing a checker also switches axios to manual redirects
        isAllowedRedirect = async (next) => {
            try {
                await assertPublicHttpUrl(next.toString(), urlGuardOptions)
            } catch {
                return false
            }
            return callerRedirectCheck ? !!(await callerRedirectCheck(next)) : true
        }
    }
    throwIfAborted(axiosOptions.signal)
    // F10: bounded by default like every other media path;
    // maxContentLength: 0/Infinity disables the cap explicitly.
    const maxBytes = resolveMaxBytes(axiosOptions.maxContentLength)
    const range = parseRangeHeader(axiosOptions.headers)
    // A Range request must be answered 206 with the requested slice. A 200
    // full body is sliced locally; anything else would corrupt offsets.
    const applyRange = (fetched) => {
        if (!range) {
            return fetched.data
        }
        if (fetched.status === 206) {
            const contentRange = fetched.headers?.['content-range']
            const match = typeof contentRange === 'string' && /^bytes (\d+)-/.exec(contentRange)
            if (match && Number(match[1]) !== range.start) {
                fetched.data?.destroy?.()
                throw new boom_1.Boom('Media server returned a different byte range than requested', { statusCode: 502 })
            }
            return fetched.data
        }
        if (fetched.status === 200) {
            return sliceStream(fetched.data, range.start, range.end)
        }
        fetched.data?.destroy?.()
        throw new boom_1.Boom(`Media range request was not honored (HTTP ${fetched.status})`, { statusCode: 502 })
    }
    const finishStream = (fetched) => {
        const total = Number(fetched.headers?.['content-length'])
        return progressStream(limitStream(applyRange(fetched), maxBytes), onProgress, Number.isFinite(total) && total > 0 ? total : undefined)
    }
    // the byte limit is enforced by limitStream while streaming, not by axios
    const requestOptions = { ...axiosOptions, headers: normalizeHeaders(axiosOptions.headers), responseType: 'stream', maxContentLength: Infinity, maxBodyLength: Infinity }
    if (!isAllowedRedirect) {
        const fetched = await axios_1.default.get(url.toString(), requestOptions)
        return finishStream(fetched)
    }
    // Redirects are followed manually, only to URLs isAllowedRedirect accepts
    // (it may be async, e.g. a DNS check), up to 5 hops. The initial URL is
    // checked too, so a caller that forgot cannot be redirected around it.
    // axios would follow them on its own, so it is told not to (maxRedirects: 0)
    // and 3xx responses are accepted here instead of throwing.
    let current = new URL(url.toString())
    const initialOrigin = current.origin
    for (let redirects = 0; ; redirects++) {
        if (!(await isAllowedRedirect(current))) {
            throw new boom_1.Boom('Media redirect is not allowed', { statusCode: 400, data: { url: current.host } })
        }
        // credentials are for the original host only; drop them on a cross-origin redirect
        const headers = normalizeHeaders(requestOptions.headers)
        if (current.origin !== initialOrigin) {
            for (const key of Object.keys(headers)) {
                if (['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())) {
                    delete headers[key]
                }
            }
        }
        const fetched = await axios_1.default.get(current.toString(), {
            ...requestOptions,
            headers,
            maxRedirects: 0,
            validateStatus: (status) => (status >= 200 && status < 300) || (status >= 300 && status < 400)
        })
        const location = fetched.headers?.location
        if (fetched.status < 300 || fetched.status >= 400 || !location) {
            if (fetched.status < 200 || fetched.status >= 300) {
                fetched.data?.destroy?.()
                throw new boom_1.Boom(`Failed to fetch stream from ${url}`, { statusCode: fetched.status, data: { url } })
            }
            return finishStream(fetched)
        }
        const next = new URL(location, current)
        if (redirects >= MAX_MEDIA_REDIRECTS || (next.protocol !== 'https:' && next.protocol !== 'http:')) {
            fetched.data?.destroy?.()
            throw new boom_1.Boom('Media redirect is not allowed', { statusCode: 400, data: { url: next.host } })
        }
        fetched.data?.destroy?.()
        current = next
    }
}

const prepareStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts } = {}) => {
    if (typeof mediaType !== 'string' || !mediaType) {
        throw new boom_1.Boom('prepareStream requires a mediaType', { statusCode: 400 })
    }
    throwIfAborted(opts?.signal)
    const { stream, type, filePath: mediaFilePath } = await getStream(media, opts)
    logger?.debug('fetched media stream')
    const encFilePath = tmpFilePath(mediaType, '-plain')
    const encWriter = makeTmpFileWriter(encFilePath)
    let originalFilePath
    let originalWriter
    let savedOriginalToTmp = false
    if (type === 'file') {
        originalFilePath = mediaFilePath
    } else if (saveOriginalFileIfRequired) {
        originalFilePath = tmpFilePath(mediaType, '-original')
        originalWriter = makeTmpFileWriter(originalFilePath)
        savedOriginalToTmp = true
    }
    // maxContentLength is enforced once, by limitStream inside getHttpStream
    // (it was previously counted again here, with different 0/Infinity rules)
    let fileLength = 0
    const sha256 = Crypto.createHash('sha256')
    try {
        for await (const data of stream) {
            throwIfAborted(opts?.signal)
            fileLength += data.length
            sha256.update(data)
            try { opts?.onProgress?.({ bytesReceived: fileLength }) } catch { }
            await encWriter.write(data)
            if (originalWriter) {
                await originalWriter.write(data)
            }
        }
        const fileSha256 = sha256.digest()
        // both files must be fully written before the caller reads/uploads them
        await encWriter.finish()
        if (originalWriter) {
            await originalWriter.finish()
        }
        stream.destroy()
        logger?.debug('prepared plain stream successfully')
        return {
            mediaKey: undefined,
            originalFilePath,
            encFilePath,
            mac: undefined,
            fileEncSha256: undefined,
            fileSha256,
            fileLength
        }
    }
    catch (error) {
        stream.destroy()
        sha256.destroy()
        await encWriter.discard()
        if (originalWriter) {
            await originalWriter.discard()
        }
        else if (savedOriginalToTmp) {
            await removeTmpFile(originalFilePath)
        }
        throw error
    }
}

const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts, fileSha256: knownSha256 } = {}) => {
    throwIfAborted(opts?.signal)
    // validate the type (and its HKDF info) before fetching anything
    hkdfInfoKey(mediaType)
    const { stream, type } = await getStream(media, opts)
    logger?.debug('fetched media stream')
    const mediaKey = opts?.mediaKey ? Buffer.from(opts.mediaKey) : Crypto.randomBytes(32)
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)
    const encFilePath = tmpFilePath(mediaType, '-enc')
    const encWriter = makeTmpFileWriter(encFilePath)
    let originalWriter
    let originalFilePath
    if (saveOriginalFileIfRequired) {
        originalFilePath = tmpFilePath(mediaType, '-original')
        originalWriter = makeTmpFileWriter(originalFilePath)
    }
    let fileLength = 0
    const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
    const hmac = Crypto.createHmac('sha256', macKey).update(iv)
    // the SHA-256 of the file, if it is known already (#3484)
    const sha256Plain = knownSha256 ? undefined : Crypto.createHash('sha256')
    const sha256Enc = Crypto.createHash('sha256')
    // Media sidecars let a recipient verify and render a prefix of the encrypted
    // file before the whole download finishes. Each entry is the first 10 bytes
    // of HMAC-SHA256(macKey, previousBlock || ciphertextSegment), where the
    // previous block is the IV for the first segment and the last ciphertext
    // block before the next segment after that.
    const SIDECAR_ENTRY_LENGTH = 10
    const startSidecarHmac = (previousBlock) => Crypto.createHmac('sha256', macKey).update(previousBlock)
    const finishSidecarHmac = (hmac) => hmac.digest().subarray(0, SIDECAR_ENTRY_LENGTH)

    // First-frame sidecar: animated stickers only. The first frame length comes
    // from the first ANMF chunk, located by walking the RIFF chunk headers so
    // optional chunks (for example ICCP) before ANIM do not hide it. Only the
    // current chunk header is buffered; payloads are skipped by counting.
    let firstFrameLength
    let firstFrameTarget = 0
    let firstFrameCaptured = 0
    let firstFrameHmac
    let firstFrameActive = mediaType === 'sticker'
    let firstFrameAnimated = false
    let firstFramePos = 0
    let firstFrameHeader = Buffer.alloc(0)
    let firstFrameSkip = 0
    let firstFrameRiffEnd = 0
    let firstFrameAnimSeen = false
    const firstFramePendingCipher = []
    const feedFirstFrameCipher = (buff) => {
        if (!firstFrameActive) {
            return
        }

        if (!firstFrameAnimated) {
            // animation is decided within the first 30 plaintext bytes, so only
            // the ciphertext produced from those can be waiting here
            firstFramePendingCipher.push(buff)
            return
        }

        firstFrameHmac ??= startSidecarHmac(iv)
        const limit = firstFrameLength ? Math.max(firstFrameTarget - firstFrameCaptured, 0) : buff.length
        const taken = buff.subarray(0, limit)
        firstFrameHmac.update(taken)
        firstFrameCaptured += taken.length
    }

    const firstFrameRiffEndOrInfinity = () => (firstFrameAnimated ? firstFrameRiffEnd : Number.POSITIVE_INFINITY)

    const feedFirstFramePlaintext = (buff) => {
        let index = 0
        while (firstFrameActive && firstFramePos < firstFrameRiffEndOrInfinity() && index < buff.length) {
            if (firstFrameSkip > 0) {
                const taken = Math.min(firstFrameSkip, buff.length - index)
                firstFrameSkip -= taken
                index += taken
                firstFramePos += taken
                continue
            }

            // the RIFF header plus the fixed-size VP8X chunk is 30 bytes; every
            // chunk header after that is 8 bytes
            const needed = firstFrameAnimated ? 8 : 30
            const taken = Math.min(needed - firstFrameHeader.length, buff.length - index)
            firstFrameHeader = Buffer.concat([firstFrameHeader, buff.subarray(index, index + taken)])
            index += taken
            firstFramePos += taken
            if (firstFrameHeader.length < needed) {
                return
            }

            if (needed === 30) {
                // the declared RIFF size is the file extent; a size that does not
                // cover the VP8X chunk means the chunks after it cannot be trusted
                firstFrameRiffEnd = 8 + firstFrameHeader.readUInt32LE(4)
                if (
                    !isAnimatedWebp(firstFrameHeader) ||
                    firstFrameHeader.readUInt32LE(16) !== 10 ||
                    firstFrameRiffEnd < firstFramePos
                ) {
                    firstFrameActive = false
                    firstFramePendingCipher.length = 0
                    return
                }

                firstFrameAnimated = true
                for (const pending of firstFramePendingCipher.splice(0)) {
                    feedFirstFrameCipher(pending)
                }
            } else {
                const chunkSize = firstFrameHeader.readUInt32LE(4)
                const chunkEnd = firstFramePos + chunkSize + (chunkSize % 2)
                if (chunkEnd > firstFrameRiffEnd) {
                    firstFrameActive = false
                    return
                }

                const chunkType = firstFrameHeader.toString('latin1', 0, 4)
                if (chunkType === 'ANIM') {
                    if (firstFrameAnimSeen || firstFrameLength || chunkSize !== 6) {
                        firstFrameActive = false
                        return
                    }

                    firstFrameAnimSeen = true
                } else if (chunkType === 'ANMF') {
                    if (!firstFrameAnimSeen || chunkSize < 16) {
                        firstFrameActive = false
                        return
                    }

                    if (!firstFrameLength) {
                        firstFrameLength = chunkEnd
                        // the sidecar covers the IV plus the first frame padded to whole AES blocks
                        firstFrameTarget = Math.ceil(firstFrameLength / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
                    }
                }

                firstFrameSkip = chunkSize + (chunkSize % 2)
            }

            firstFrameHeader = Buffer.alloc(0)
        }
    }

    // Scans sidecar: progressive JPEG images only. Scan boundaries are read from
    // the plaintext while it streams past; anything that is not a well-formed
    // progressive JPEG simply gets no sidecar.
    let scansValid = mediaType === 'image'
    let scansState = 'start'
    let scansPos = 0
    let scansSkip = 0
    let scansSizeHi = 0
    let scansSegmentMarker = 0
    let scansSegmentLength = 0
    let scansHeader = Buffer.alloc(0)
    let scansHeaderNeeded = 0
    let scansFrameComponents = 0
    let scansFrameComponentIds = []
    const scansCoefficientLevels = new Map()
    let scansProgressive = false
    let scansFrameSeen = false
    let scansMarkerStart = 0
    let scansEntropyBytes = 0
    let scansInScan = false
    let scansEnded = false
    const scanLengths = []
    let scansPrevOffset = 0
    let scansAlignedEnd = 0
    const scansBoundaries = []
    let scansPendingBoundary
    const scansFail = () => {
        scansValid = false
        scansPendingBoundary = undefined
    }

    const validateScansHeader = () => {
        // frame headers carry the component count before the component ids,
        // scan headers start with it; both fix the segment length exactly
        const isScan = scansSegmentMarker === 0xda
        const components = isScan ? scansHeader[0] : scansHeader[5]
        const expectedLength = isScan ? 6 + components * 2 : 8 + components * 3
        if (components < 1 || components > 4 || scansSegmentLength !== expectedLength) {
            return false
        }

        if (!isScan) {
            const componentIds = Array.from({ length: components }, (_, index) => scansHeader[6 + index * 3])
            if (
                (scansHeader[0] !== 8 && scansHeader[0] !== 12) ||
                scansHeader.readUInt16BE(1) === 0 ||
                scansHeader.readUInt16BE(3) === 0 ||
                new Set(componentIds).size !== components ||
                componentIds.some((_, index) => {
                    const sampling = scansHeader[7 + index * 3]
                    const horizontal = sampling >> 4
                    const vertical = sampling & 0x0f
                    return horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || scansHeader[8 + index * 3] > 3
                })
            ) {
                return false
            }

            scansFrameComponents = components
            scansFrameComponentIds = componentIds
            for (const id of componentIds) {
                scansCoefficientLevels.set(
                    id,
                    Array.from({ length: 64 }, () => undefined)
                )
            }

            return true
        }

        // a DC scan covers coefficient 0 alone and may interleave components;
        // an AC scan covers a band above 0 for a single component
        const spectralStart = scansHeader[scansHeader.length - 3]
        const spectralEnd = scansHeader[scansHeader.length - 2]
        const approximation = scansHeader[scansHeader.length - 1]
        const componentIds = Array.from({ length: components }, (_, index) => scansHeader[1 + index * 2])
        if (
            components > scansFrameComponents ||
            spectralStart > spectralEnd ||
            spectralEnd > 63 ||
            (spectralStart !== 0 && spectralEnd === 0) ||
            (spectralStart === 0 && spectralEnd !== 0) ||
            (spectralStart !== 0 && components !== 1) ||
            (approximation >> 4 !== 0 && (approximation & 0x0f) !== (approximation >> 4) - 1) ||
            (approximation & 0x0f) > 13 ||
            new Set(componentIds).size !== components ||
            componentIds.some((_, index) => {
                const tables = scansHeader[2 + index * 2]
                return tables >> 4 > 3 || (tables & 0x0f) > 3
            }) ||
            !componentIds.every(id => scansFrameComponentIds.includes(id))
        ) {
            return false
        }

        // an initial scan (Ah = 0) introduces its coefficients; a refinement
        // scan (Ah > 0) requires every coefficient it covers to already be at
        // bit position Ah from an earlier scan
        const approximationHigh = approximation >> 4
        const approximationLow = approximation & 0x0f
        // an AC scan is only valid after the component's initial DC scan
        if (spectralStart !== 0 && scansCoefficientLevels.get(componentIds[0])[0] === undefined) {
            return false
        }

        for (const id of componentIds) {
            const levels = scansCoefficientLevels.get(id)
            for (let coefficient = spectralStart; coefficient <= spectralEnd; coefficient++) {
                const level = levels[coefficient]
                if (approximationHigh === 0 ? level !== undefined : level !== approximationHigh) {
                    return false
                }
            }
        }

        for (const id of componentIds) {
            const levels = scansCoefficientLevels.get(id)
            for (let coefficient = spectralStart; coefficient <= spectralEnd; coefficient++) {
                levels[coefficient] = approximationLow
            }
        }

        return true
    }

    const scansBoundary = (offset, isLast) => {
        if (offset <= scansPrevOffset) {
            scansFail()
            return
        }

        scanLengths.push(offset - scansPrevOffset)
        scansPrevOffset = offset
        if (isLast) {
            return
        }

        // distinct scan endpoints can round to the same AES block boundary;
        // that entry then covers an empty ciphertext segment
        scansAlignedEnd = Math.max(scansAlignedEnd, Math.ceil(offset / AES_CHUNK_SIZE) * AES_CHUNK_SIZE)
        scansBoundaries.push(scansAlignedEnd)
    }

    const feedScansPlaintext = (buff) => {
        if (!scansValid) {
            return
        }

        let index = 0
        while (index < buff.length) {
            if (scansEnded) {
                // trailing bytes after EOI mean the scan lengths would not add up
                scansFail()
                return
            }

            if (scansState === 'skip') {
                const taken = Math.min(scansSkip, buff.length - index)
                if (scansHeader.length < scansHeaderNeeded) {
                    const headerTaken = Math.min(scansHeaderNeeded - scansHeader.length, taken)
                    scansHeader = Buffer.concat([scansHeader, buff.subarray(index, index + headerTaken)])
                    if (scansHeader.length === scansHeaderNeeded && !validateScansHeader()) {
                        scansFail()
                        return
                    }
                }

                scansSkip -= taken
                index += taken
                scansPos += taken
                if (scansSkip === 0) {
                    scansState = 'entropy'
                }

                continue
            }

            if (scansState === 'entropy') {
                const found = buff.indexOf(0xff, index)
                if (!scansInScan && found !== index) {
                    // between segments only marker syntax may appear
                    scansFail()
                    return
                }

                if (found === -1) {
                    scansEntropyBytes += buff.length - index
                    scansPos += buff.length - index
                    return
                }

                if (scansInScan) {
                    scansEntropyBytes += found - index
                }

                scansMarkerStart = scansPos + found - index
                scansPos += found - index + 1
                index = found + 1
                scansState = 'marker'
                continue
            }

            const byte = buff[index]
            index += 1
            scansPos += 1
            if (scansState === 'start') {
                if (scansPos === 1 && byte !== 0xff) {
                    scansFail()
                    return
                }

                if (scansPos === 2) {
                    if (byte !== 0xd8) {
                        scansFail()
                        return
                    }

                    scansState = 'entropy'
                }

                continue
            }

            if (scansState === 'marker') {
                if (byte === 0xff) {
                    continue
                }

                if (byte === 0x00 || byte === 0x01 || (byte >= 0xd0 && byte <= 0xd7)) {
                    if ((byte === 0x00 || (byte >= 0xd0 && byte <= 0xd7)) && !scansInScan) {
                        scansFail()
                        return
                    }

                    if (scansInScan) {
                        scansEntropyBytes += scansPos - scansMarkerStart
                    }

                    scansState = 'entropy'

                    continue
                }

                if (byte === 0xd9) {
                    if (scansInScan && scansEntropyBytes === 0) {
                        scansFail()
                        return
                    }

                    // fill bytes and segments after the final scan belong to its
                    // entry, which ends at the EOI marker itself
                    if (scansInScan) {
                        scansInScan = false
                        scansBoundary(scansPos - 2, true)
                    } else if (scansPendingBoundary !== undefined) {
                        scansPendingBoundary = undefined
                        scansBoundary(scansPos - 2, true)
                    }

                    scansEnded = true
                    scansState = 'entropy'
                    continue
                }

                if (byte === 0xd8 || byte < 0xc0) {
                    // a second SOI, or a reserved marker without parameters
                    scansFail()
                    return
                }

                const progressiveMarker = byte === 0xc2 || byte === 0xc6 || byte === 0xca || byte === 0xce
                const nonProgressiveMarker =
                    byte === 0xc0 ||
                    byte === 0xc1 ||
                    byte === 0xc3 ||
                    byte === 0xc5 ||
                    byte === 0xc7 ||
                    byte === 0xc8 ||
                    byte === 0xc9 ||
                    byte === 0xcb ||
                    byte === 0xcd ||
                    byte === 0xcf
                if (!scansProgressive && nonProgressiveMarker) {
                    scansFail()
                    return
                }

                if (progressiveMarker || nonProgressiveMarker) {
                    if (scansFrameSeen) {
                        scansFail()
                        return
                    }

                    scansFrameSeen = true
                }

                if (progressiveMarker) {
                    scansProgressive = true
                }

                if (scansInScan) {
                    if (scansEntropyBytes === 0) {
                        scansFail()
                        return
                    }

                    scansInScan = false
                    if (byte === 0xda) {
                        scansBoundary(scansMarkerStart, false)
                    } else {
                        // the scan ends here only if another scan follows
                        scansPendingBoundary = scansMarkerStart
                    }
                } else if (byte === 0xda && scansPendingBoundary !== undefined) {
                    scansBoundary(scansPendingBoundary, false)
                    scansPendingBoundary = undefined
                }

                if (!scansValid) {
                    return
                }

                if (byte === 0xda) {
                    if (!scansFrameSeen) {
                        scansFail()
                        return
                    }

                    scansInScan = true
                    scansEntropyBytes = 0
                }

                scansSegmentMarker = byte
                scansState = 'sizeHi'

                continue
            }

            if (scansState === 'sizeHi') {
                scansSizeHi = byte
                scansState = 'sizeLo'
                continue
            }

            const segmentLength = scansSizeHi * 256 + byte
            const isFrameMarker =
                scansSegmentMarker >= 0xc0 &&
                scansSegmentMarker <= 0xcf &&
                scansSegmentMarker !== 0xc4 &&
                scansSegmentMarker !== 0xc8 &&
                scansSegmentMarker !== 0xcc
            if (
                segmentLength < 2 ||
                (isFrameMarker && (segmentLength < 11 || (segmentLength - 8) % 3 !== 0)) ||
                (scansSegmentMarker === 0xda && (segmentLength < 8 || segmentLength > 14 || segmentLength % 2 !== 0)) ||
                ((scansSegmentMarker === 0xdc || scansSegmentMarker === 0xdd) && segmentLength !== 4) ||
                (scansSegmentMarker === 0xdf && segmentLength !== 3)
            ) {
                scansFail()
                return
            }

            scansSegmentLength = segmentLength
            scansHeader = Buffer.alloc(0)
            // a frame header holds at most four components, so a longer segment
            // fails validation without being buffered whole
            scansHeaderNeeded = isFrameMarker
                ? Math.min(scansSegmentLength - 2, 18)
                : scansSegmentMarker === 0xda
                    ? scansSegmentLength - 2
                    : 0
            scansSkip = segmentLength - 2
            scansState = scansSkip > 0 ? 'skip' : 'entropy'
        }
    }

    // The sidecar is derived from the completed encrypted file, so eligibility
    // and entry values cannot depend on how the plaintext stream was chunked,
    // and memory stays bounded however large a segment between scans is.
    const finishScansSidecar = async () => {
        if (!scansValid || !scansProgressive || !scansEnded || scanLengths.length < 3) {
            return undefined
        }

        // the final entry covers the remaining ciphertext plus the MAC, so it is
        // validated in encrypted coordinates, not against the plaintext offset
        const totalEncrypted = fileLength + (AES_CHUNK_SIZE - (fileLength % AES_CHUNK_SIZE)) + SIDECAR_ENTRY_LENGTH
        if (
            scansPos !== fileLength ||
            totalEncrypted <= scansAlignedEnd ||
            scansBoundaries.length !== scanLengths.length - 1 ||
            scanLengths.some(length => length <= 0)
        ) {
            return undefined
        }

        const entries = []
        let boundaryIndex = 0
        let cipherPos = 0
        let previousBlock = iv
        let lastBlock = Buffer.alloc(0)
        let scansHmac = startSidecarHmac(previousBlock)
        try {
            for await (const chunk of fs_1.createReadStream(encFilePath)) {
                const buff = chunk
                let index = 0
                while (index < buff.length) {
                    const boundary = scansBoundaries[boundaryIndex]
                    const limit = boundary === undefined ? buff.length : Math.min(buff.length, index + boundary - cipherPos)
                    if (limit <= index) {
                        // coincident rounded boundaries: this entry covers an empty
                        // segment and the previous block carries over unchanged
                        entries.push(finishSidecarHmac(scansHmac))
                        previousBlock = lastBlock
                        scansHmac = startSidecarHmac(previousBlock)
                        boundaryIndex += 1
                        continue
                    }

                    const taken = buff.subarray(index, limit)
                    scansHmac.update(taken)
                    lastBlock =
                        taken.length >= AES_CHUNK_SIZE
                            ? Buffer.from(taken.subarray(taken.length - AES_CHUNK_SIZE))
                            : Buffer.concat([lastBlock, taken]).subarray(-AES_CHUNK_SIZE)
                    cipherPos += taken.length
                    index = limit
                    if (boundary !== undefined && cipherPos === boundary) {
                        entries.push(finishSidecarHmac(scansHmac))
                        previousBlock = lastBlock
                        scansHmac = startSidecarHmac(previousBlock)
                        boundaryIndex += 1
                    }
                }
            }
        } catch (err) {
            logger?.warn({ err }, 'failed computing scans sidecar')
            return undefined
        }

        if (cipherPos !== totalEncrypted || boundaryIndex < scansBoundaries.length) {
            return undefined
        }

        entries.push(finishSidecarHmac(scansHmac))
        if (entries.length !== scanLengths.length) {
            return undefined
        }

        return { scansSidecar: Buffer.concat(entries), scanLengths }
    }

    // Streaming sidecar (video/audio only, PR WhiskeySockets/Baileys#3200):
    // receivers verify each 64KiB window of iv || ciphertext || mac as it
    // downloads, so playback can start before the whole file arrives. Each
    // entry is HMAC-SHA256(macKey, window) truncated to 10 bytes, windows
    // stepping 65536 bytes and overlapping by 16. Computed incrementally so
    // large media is never held in memory; only the current window is kept.
    const SIDECAR_WINDOW = 65536
    const sidecarHashes = (mediaType === 'video' || mediaType === 'audio') ? [] : undefined
    let sidecarWindow = sidecarHashes ? Buffer.from(iv) : undefined
    const sidecarUpdate = (buff) => {
        if (!sidecarHashes || !buff?.length) {
            return
        }
        // fill the current window a piece at a time: a Buffer input can
        // arrive as one huge chunk, and only one window is ever retained
        let offset = 0
        while (offset < buff.length) {
            const needed = SIDECAR_WINDOW + 16 - sidecarWindow.length
            const take = Math.min(needed, buff.length - offset)
            sidecarWindow = Buffer.concat([sidecarWindow, buff.subarray(offset, offset + take)])
            offset += take
            if (sidecarWindow.length === SIDECAR_WINDOW + 16) {
                sidecarHashes.push(Crypto.createHmac('sha256', macKey)
                    .update(sidecarWindow)
                    .digest()
                    .subarray(0, 10))
                sidecarWindow = Buffer.from(sidecarWindow.subarray(SIDECAR_WINDOW))
            }
        }
    }
    const sidecarFinal = () => {
        if (!sidecarHashes) {
            return undefined
        }
        // a trailing window is only emitted when more than the 16-byte
        // overlap remains, matching the reference computation
        if (sidecarWindow.length > 16) {
            sidecarHashes.push(Crypto.createHmac('sha256', macKey)
                .update(sidecarWindow)
                .digest()
                .subarray(0, 10))
        }
        sidecarWindow = Buffer.alloc(0)
        return Buffer.concat(sidecarHashes)
    }
    const onChunk = async (buff) => {
        if (!buff?.length) {
            return
        }
        sha256Enc.update(buff)
        hmac.update(buff)
        sidecarUpdate(buff)
        feedFirstFrameCipher(buff)
        await encWriter.write(buff)
    }
    try {
        for await (const chunk of stream) {
            // a caller-supplied Readable can yield strings or other byte views;
            // counting, hashing, encryption and the parsers all work on bytes
            const data = Buffer.isBuffer(chunk)
                ? chunk
                : ArrayBuffer.isView(chunk)
                    ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                    : Buffer.from(chunk)
            throwIfAborted(opts?.signal)
            fileLength += data.length
            try { opts?.onProgress?.({ bytesReceived: fileLength }) } catch { }
            if (originalWriter) {
                await originalWriter.write(data)
            }
            sha256Plain?.update(data)
            feedFirstFramePlaintext(data)
            feedScansPlaintext(data)
            await onChunk(aes.update(data))
        }
        await onChunk(aes.final())
        const mac = hmac.digest().slice(0, 10)
        feedFirstFrameCipher(mac)
        const firstFrameSidecar =
            firstFrameActive &&
            firstFrameLength &&
            fileLength === firstFrameRiffEnd &&
            firstFramePos === firstFrameRiffEnd &&
            firstFrameSkip === 0 &&
            firstFrameHeader.length === 0 &&
            fileLength >= Math.max(firstFrameLength, 67) &&
            firstFrameCaptured >= firstFrameTarget &&
            firstFrameHmac
                ? finishSidecarHmac(firstFrameHmac)
                : undefined
        sha256Enc.update(mac)
        sidecarUpdate(mac)
        const streamingSidecar = sidecarFinal()
        const fileSha256 = knownSha256 ?? sha256Plain.digest()
        const fileEncSha256 = sha256Enc.digest()
        await encWriter.write(mac)
        // the encrypted (and original) file must be complete on disk before
        // returning: the caller uploads/reads it immediately
        await encWriter.finish()
        if (originalWriter) {
            await originalWriter.finish()
        }
        const scansDetails = await finishScansSidecar()
        stream.destroy()
        logger?.debug('encrypted data successfully')
        return {
            mediaKey,
            originalFilePath,
            encFilePath,
            mac,
            fileEncSha256,
            fileSha256,
            fileLength,
            streamingSidecar,
            firstFrameSidecar,
            firstFrameLength: firstFrameSidecar ? firstFrameLength : undefined,
            scansSidecar: scansDetails?.scansSidecar,
            scanLengths: scansDetails?.scanLengths
        }
    }
    catch (error) {
        stream.destroy()
        aes.destroy()
        hmac.destroy()
        sha256Plain?.destroy()
        sha256Enc.destroy()
        await encWriter.discard()
        if (originalWriter) {
            await originalWriter.discard()
        }
        throw error
    }
}

const DEF_HOST = 'mmg.whatsapp.net'

const AES_CHUNK_SIZE = 16

const toSmallestChunkSize = (num) => {
    return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE
}
const invalidMediaUrl = (message) => new boom_1.Boom(message, { statusCode: 400 })

// A bare hostname: labels of letters/digits/hyphens only. Anything with
// '@', ':', '/', '?' or '_' could smuggle credentials or a different host
// into a URL built by string interpolation (attacker@evil.com).
const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i
const isValidHostname = (hostname) => typeof hostname === 'string' && HOSTNAME_PATTERN.test(hostname)
const isWhatsAppHostname = (hostname) => {
    const lower = typeof hostname === 'string' ? hostname.toLowerCase() : ''
    return isValidHostname(lower) && (lower === 'whatsapp.net' || lower.endsWith('.whatsapp.net'))
}

const getUrlFromDirectPath = (directPath, host = DEF_HOST) => {
    // directPath comes from the message. It must be a path, or it could change the
    // host the request goes to (for example "@attacker.example/x" or ".attacker.example/x").
    if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) {
        throw invalidMediaUrl('Invalid media directPath')
    }
    if (!isValidHostname(host)) {
        throw invalidMediaUrl('Invalid media host')
    }
    const url = new URL(`https://${host.toLowerCase()}${directPath}`)
    if (url.protocol !== 'https:' || url.hostname !== host.toLowerCase() || url.username || url.password || url.port) {
        throw invalidMediaUrl('Invalid media URL')
    }
    return url.toString()
}

// Some media messages (stickers, voice notes, images) carry a `url` on `a.whatsapp.net`,
// which doesn't resolve. Their `directPath` is valid, so it must go to the default host.
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net'
const MEDIA_HOST_DOMAIN = 'whatsapp.net'

/** Whether a host may serve WhatsApp media. Only WhatsApp's own domain is accepted. */
const isWhatsAppMediaHost = (host) => {
    const hostname = host.toLowerCase()
    return hostname !== PLACEHOLDER_MEDIA_HOST && hostname.endsWith(`.${MEDIA_HOST_DOMAIN}`)
}

/**
 * Parses a media URL carried by a message and returns it only if it is an https URL
 * on a WhatsApp media host, with no port and no credentials.
 * Message content is controlled by the sender, so anything else is ignored.
 */
const parseTrustedMediaUrl = (url) => {
    if (!url) return undefined
    try {
        const parsed = new URL(url)
        if (
            parsed.protocol !== 'https:' ||
            parsed.port ||
            parsed.username ||
            parsed.password ||
            !isWhatsAppMediaHost(parsed.hostname)
        ) {
            return undefined
        }
        return parsed
    } catch {
        return undefined
    }
}

// Download options arrive in two shapes: the documented
// { startByte, endByte, host, options: { agent, headers, timeout } } and the
// flat axios shape message.download() passes ({ agent, headers, timeout }).
// Accept both, so the proxy agent is never silently dropped.
const normalizeDownloadOpts = (opts = {}) => {
    const { options: nested, startByte, endByte, host, maxContentLength, maxBytes, onProgress, signal, verifyFileSha256, allowUnencrypted, ...rest } = opts || {}
    const nestedOpts = nested && typeof nested === 'object' ? nested : {}
    const { startByte: nestedStart, endByte: nestedEnd, host: nestedHost, maxContentLength: nestedMax, onProgress: nestedProgress, signal: nestedSignal, verifyFileSha256: nestedVerify, allowUnencrypted: nestedAllowUnencrypted, ...nestedRest } = nestedOpts
    const options = { ...rest, ...nestedRest }
    const resolvedStart = startByte ?? nestedStart
    const resolvedEnd = endByte ?? nestedEnd
    for (const [label, value] of [['startByte', resolvedStart], ['endByte', resolvedEnd]]) {
        if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
            throw new boom_1.Boom(`${label} must be a non-negative integer`, { statusCode: 400 })
        }
    }
    if (resolvedStart !== undefined && resolvedEnd !== undefined && resolvedEnd <= resolvedStart) {
        throw new boom_1.Boom('endByte must be greater than startByte', { statusCode: 400 })
    }
    const resolvedSignal = signal ?? nestedSignal ?? options.signal
    if (resolvedSignal) {
        options.signal = resolvedSignal
    }
    return {
        startByte: resolvedStart,
        endByte: resolvedEnd,
        host: host ?? nestedHost,
        options,
        onProgress: onProgress ?? nestedProgress ?? options.onProgress,
        signal: resolvedSignal,
        verifyFileSha256: verifyFileSha256 ?? nestedVerify ?? options.verifyFileSha256,
        allowUnencrypted: allowUnencrypted ?? nestedAllowUnencrypted ?? options.allowUnencrypted,
        maxBytes: resolveMaxBytes(maxContentLength ?? maxBytes ?? nestedMax ?? options.maxContentLength)
    }
}

// Hashes the downloaded plaintext and errors at the end if it does not match
// the message's fileSha256 (full downloads only; ranges cannot be checked).
const verifyFileSha256Stream = (stream, expectedSha256) => {
    const expected = Buffer.from(expectedSha256)
    const hasher = Crypto.createHash('sha256')
    const verifier = new stream_1.Transform({
        transform(chunk, _encoding, callback) {
            hasher.update(chunk)
            callback(null, chunk)
        },
        final(callback) {
            const actual = hasher.digest()
            if (actual.length !== expected.length || !Crypto.timingSafeEqual(actual, expected)) {
                callback(new boom_1.Boom('Media fileSha256 mismatch', { statusCode: 400 }))
            }
            else {
                callback()
            }
        }
    })
    stream_1.pipeline(stream, verifier, () => { })
    return verifier
}

// Redirects must stay on the same host or a WhatsApp media host, so a redirect
// can't take the download somewhere the URL check refused.
const mediaRedirectGuard = (downloadUrl) => {
    const initialHost = new URL(downloadUrl).host
    return (next) =>
        next.protocol === 'https:' &&
        !next.username &&
        !next.password &&
        (next.host === initialHost || (!next.port && isWhatsAppMediaHost(next.hostname)))
}

// Channel (newsletter) media is uploaded unencrypted and carries no mediaKey,
// and a server-generated thumbnail (thumbnailDirectPath alone) has none either.
// Those download as plain bytes instead of failing to derive keys.
const downloadPlainContent = async (downloadUrl, opts = {}) => {
    const { startByte, endByte, options, maxBytes } = normalizeDownloadOpts(opts)
    const headers = normalizeHeaders(options?.headers)
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'origin') {
            delete headers[key]
        }
    }
    headers.Origin = loadDefaults().DEFAULT_ORIGIN
    if (startByte || endByte) {
        // endByte is exclusive here, as in downloadEncryptedContent
        delete headers.range
        headers.Range = `bytes=${startByte || 0}-${endByte ? endByte - 1 : ''}`
    }
    const { onProgress } = normalizeDownloadOpts(opts)
    return getHttpStream(downloadUrl, {
        ...options,
        headers,
        onProgress,
        maxContentLength: maxBytes,
        isAllowedRedirect: mediaRedirectGuard(downloadUrl)
    })
}

const downloadContentFromMessage = async (media, type, opts = {}) => {
    const { mediaKey, directPath, thumbnailDirectPath, url } = media || {}
    const normalized = normalizeDownloadOpts(opts)
    // Host: explicit opt > WhatsApp media host parsed from `url` > DEF_HOST.
    // `url` and `directPath` come from the sender, so neither may pick an arbitrary host.
    const trustedUrl = parseTrustedMediaUrl(url)
    let downloadUrl
    const effectiveDirectPath = directPath || thumbnailDirectPath
    if (effectiveDirectPath) {
        downloadUrl = getUrlFromDirectPath(effectiveDirectPath, normalized.host ?? trustedUrl?.host)
    } else if (url) {
        if (!trustedUrl) {
            throw invalidMediaUrl('Media URL is not on a WhatsApp media host')
        }
        downloadUrl = trustedUrl.toString()
    }
    if (!downloadUrl) {
        throw invalidMediaUrl('No valid media URL or directPath present in message')
    }
    const hasMediaKey = typeof mediaKey === 'string'
        ? mediaKey.replace('data:base64,', '').length > 0
        : !!mediaKey?.length
    throwIfAborted(normalized.signal)
    // progress is reported on the plaintext stream here; do not also report
    // ciphertext bytes from the fetch layer
    const innerOpts = { ...normalized, onProgress: undefined }
    let stream
    if (!hasMediaKey) {
        // Channel media is stored unencrypted (upstream #3293);
        // downloadMediaMessage sets allowUnencrypted for channels. Direct
        // callers may pass allowUnencrypted: false to require a mediaKey.
        if (normalized.allowUnencrypted === false) {
            throw new boom_1.Boom('Media has no mediaKey and allowUnencrypted is false', { statusCode: 400 })
        }
        stream = await downloadPlainContent(downloadUrl, innerOpts)
    }
    else {
        const keys = await getMediaKeys(mediaKey, normalizeMediaType(type))
        stream = await downloadEncryptedContent(downloadUrl, keys, innerOpts)
    }
    // a caller-set Range header is a partial download too: its bytes cannot
    // be checked against the full file's hash
    const hasRangeHeader = Object.keys(normalizeHeaders(normalized.options?.headers))
        .some((key) => key.toLowerCase() === 'range')
    const isFullDownload = !normalized.startByte && !normalized.endByte && !hasRangeHeader
    if (isFullDownload && normalized.verifyFileSha256 !== false && media.fileSha256?.length) {
        stream = verifyFileSha256Stream(stream, media.fileSha256)
    }
    const totalBytes = Number(media.fileLength) > 0 ? Number(media.fileLength) : undefined
    return progressStream(stream, normalized.onProgress, totalBytes)
}

/** WhatsApp media ends with the first 10 bytes of HMAC-SHA256(macKey, iv || ciphertext) */
const MEDIA_MAC_LENGTH = 10

/**
 * Decrypts and downloads an AES256-CBC encrypted file given the keys.
 * The file is the ciphertext followed by a 10 byte MAC.
 *
 * When the whole file is downloaded and `macKey` is given, the MAC is checked and the
 * stream errors if it does not match. Decrypted bytes are streamed as they arrive, so
 * a consumer reading the stream must treat its data as untrusted until the stream ends
 * without an error. Range downloads (`startByte`/`endByte`) cannot check the MAC.
 * Decrypted output is bounded by maxContentLength (default
 * DEFAULT_DOWNLOAD_MAX_BYTES; Infinity/0 disables) and the fetch by an idle
 * timeout (options.timeout, default 60s; 0 disables).
 * */
const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv, macKey }, opts = {}) => {
    const { startByte, endByte, options, maxBytes } = normalizeDownloadOpts(opts)
    let bytesFetched = 0
    let startChunk = 0
    let firstBlockIsIV = false
    // if a start byte is specified -- then we need to fetch the previous chunk as that will form the IV
    if (startByte) {
        const chunk = toSmallestChunkSize(startByte || 0)
        if (chunk) {
            startChunk = chunk - AES_CHUNK_SIZE
            bytesFetched = chunk
            firstBlockIsIV = true
        }
    }
    const endChunk = endByte ? toSmallestChunkSize(endByte || 0) + AES_CHUNK_SIZE : undefined
    const headers = normalizeHeaders(options?.headers)
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === 'origin') {
            delete headers[key]
        }
    }
    headers.Origin = loadDefaults().DEFAULT_ORIGIN
    if (startChunk || endChunk) {
        // the MAC follows the last block, and one byte more follows any other:
        // remainingBytes length then tells whether the file ends here (#3455)
        delete headers.range
        headers.Range = `bytes=${startChunk}-${endChunk ? endChunk + MEDIA_MAC_LENGTH : ''}`
    }
    const fetched = await getHttpStream(downloadUrl, {
        ...(options || {}),
        headers,
        onProgress: normalizeDownloadOpts(opts).onProgress,
        // plaintext is bounded by the output counter below; bounding the
        // ciphertext here too would cut files whose plaintext is at the limit
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        isAllowedRedirect: mediaRedirectGuard(downloadUrl)
    })
    let remainingBytes = Buffer.from([])
    let lastBlock = Buffer.alloc(0)
    let aes
    let outputBytes = 0
    const hmac = !startByte && !endByte && macKey ? Crypto.createHmac('sha256', macKey).update(iv) : undefined
    const pushBytes = (bytes, push) => {
        let out = bytes
        if (startByte || endByte) {
            const start = !startByte || bytesFetched >= startByte ? undefined : Math.max(startByte - bytesFetched, 0)
            const end = !endByte || bytesFetched + bytes.length < endByte ? undefined : Math.max(endByte - bytesFetched, 0)
            out = bytes.slice(start, end)
            bytesFetched += bytes.length
        }
        if (!out.length) {
            return
        }
        outputBytes += out.length
        if (outputBytes > maxBytes) {
            throw new boom_1.Boom(`media download exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        push(out)
    }
    const output = new stream_1.Transform({
        transform(chunk, _, callback) {
            let data = Buffer.concat([remainingBytes, chunk])
            // when checking the MAC, hold back the last bytes: they may be the MAC itself
            const reserved = hmac ? MEDIA_MAC_LENGTH : 0
            const decryptLength = toSmallestChunkSize(Math.max(data.length - reserved, 0))
            remainingBytes = data.slice(decryptLength)
            data = data.slice(0, decryptLength)
            hmac?.update(data)
            if (!aes) {
                if (firstBlockIsIV && data.length < AES_CHUNK_SIZE) {
                    // the IV block has not fully arrived; its bytes wait in remainingBytes
                    remainingBytes = Buffer.concat([data, remainingBytes])
                    callback()
                    return
                }
                let ivValue = iv
                if (firstBlockIsIV) {
                    ivValue = data.slice(0, AES_CHUNK_SIZE)
                    data = data.slice(AES_CHUNK_SIZE)
                }
                aes = Crypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue)
                // if an end byte that is not EOF is specified
                // stop auto padding (PKCS7) -- otherwise throws an error for decryption
                if (endByte) {
                    aes.setAutoPadding(false)
                }
            }
            try {
                let decrypted = aes.update(data)
                if (endByte) {
                    decrypted = Buffer.concat([lastBlock, decrypted])
                    lastBlock = decrypted.subarray(-AES_CHUNK_SIZE)
                    decrypted = decrypted.subarray(0, -AES_CHUNK_SIZE)
                }
                pushBytes(decrypted, b => this.push(b))
                callback()
            }
            catch (error) {
                callback(error)
            }
        },
        final(callback) {
            try {
                if (hmac) {
                    if (remainingBytes.length !== MEDIA_MAC_LENGTH) {
                        throw new boom_1.Boom('Media file is truncated or malformed', { statusCode: 400 })
                    }
                    const expectedMac = hmac.digest().subarray(0, MEDIA_MAC_LENGTH)
                    if (!Crypto.timingSafeEqual(expectedMac, remainingBytes)) {
                        throw new boom_1.Boom('Media MAC mismatch', { statusCode: 400 })
                    }
                }
                if (!aes) {
                    throw new boom_1.Boom('Media file is empty', { statusCode: 400 })
                }
                if (lastBlock.length && remainingBytes.length === MEDIA_MAC_LENGTH) {
                    const padding = lastBlock[AES_CHUNK_SIZE - 1]
                    if (padding < 1 || padding > AES_CHUNK_SIZE) {
                        throw new boom_1.Boom('Media file is truncated or malformed', { statusCode: 400 })
                    }
                    lastBlock = lastBlock.subarray(0, -padding)
                }
                pushBytes(lastBlock, b => this.push(b))
                pushBytes(aes.final(), b => this.push(b))
                callback()
            }
            catch (error) {
                callback(error)
            }
        },
    })
    // pipeline, not pipe: pipe() does not forward a source error, so a connection that
    // drops mid-download raised an 'error' nobody listens to and crashed the process.
    // pipeline() passes it to `output`, where the consumer sees it.
    stream_1.pipeline(fetched, output, () => { })
    return output
}

function extensionForMediaMessage(message) {
    // mimetype may carry parameters ("audio/ogg; codecs=opus"): split on ';'
    // first (this was split(''), which returned the first character), then
    // take the subtype, dropping any "+suffix" ("image/svg+xml" -> "svg")
    const getExtension = (mimetype) => {
        if (typeof mimetype !== 'string') return undefined
        const subtype = mimetype.split(';')[0].trim().split('/')[1]?.split('+')[0]
        const cleaned = subtype?.toLowerCase().replace(/[^a-z0-9-]/g, '')
        return cleaned || undefined
    }
    if (!message || typeof message !== 'object') {
        return undefined
    }
    const FALLBACKS = {
        imageMessage: 'jpeg',
        videoMessage: 'mp4',
        ptvMessage: 'mp4',
        audioMessage: 'ogg',
        stickerMessage: 'webp',
        documentMessage: 'bin'
    }
    for (const [type, content] of Object.entries(message)) {
        if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
            return '.jpeg'
        }
        if (content && typeof content === 'object' && (content.mimetype || FALLBACKS[type])) {
            return getExtension(content.mimetype) ?? FALLBACKS[type]
        }
    }
    return undefined
}

// Same mapping as WA Web (WAWebMmsMediaTypes): channel documents keep /mms/document.
const NEWSLETTER_MEDIA_PATHS = {
    audio: '/newsletter/newsletter-audio',
    gif: '/newsletter/newsletter-gif',
    image: '/newsletter/newsletter-image',
    ptt: '/newsletter/newsletter-ptt',
    ptv: '/newsletter/newsletter-ptv',
    sticker: '/newsletter/newsletter-sticker',
    video: '/newsletter/newsletter-video'
}

// A node socket timeout fires after this long without network activity, so it ends an upload
// to a host that went silent but not a large upload that is still moving. Without it a stalled
// host kept sendMessage pending forever and the next host was never tried.
// (#3024, fork adaptation: the fork uploads with axios, not uploadWithNodeHttp, so the
// default lives here on the upload call. axios passes `timeout` to the socket as an idle
// timeout in Node, so a 60s default has the same effect: the stalled host errors and the
// host loop below tries the next one. 0 still turns it off, as upstream documents.)
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60000

// (#3335, adapted to the fork's axios upload) WA Web only retries network
// errors, 401 (after one media-connection refresh) and 5xx on the next host;
// 413/415 and every other 4xx fail the same way everywhere, and 507 is a
// throttle that retrying only makes worse, so those stop immediately.
const classifyMediaUploadError = (statusCode) => {
    if (statusCode === 401) {
        return 'auth'
    }
    if (typeof statusCode === 'number' && (statusCode < 500 || statusCode === 507)) {
        return 'stop'
    }
    return 'next-host'
}
// WA Web waits 1, then 2, then 4 seconds between upload attempts
const mediaUploadBackoffMs = (attempt) => Math.min(1000 * 2 ** (attempt - 1), 4000)

// fbid is a 64-bit ID; quoting the top-level number token before JSON.parse
// keeps every digit, as WA Web does (#3335). The scan skips string contents,
// so a lookalike inside another value is untouched.
const quoteFbidNumbers = (body) => {
    let result = ''
    let depth = 0
    let index = 0
    while (index < body.length) {
        const char = body[index]
        if (char === '"') {
            let end = index + 1
            while (end < body.length) {
                if (body[end] === '\\') {
                    end += 2
                }
                else if (body[end] === '"') {
                    end++
                    break
                }
                else {
                    end++
                }
            }
            const token = body.slice(index, end)
            result += token
            index = end
            if (depth !== 1) {
                continue
            }
            let key
            try {
                key = JSON.parse(token)
            }
            catch {
                continue
            }
            if (key !== 'fbid') {
                continue
            }
            let cursor = index
            while (cursor < body.length && /\s/.test(body[cursor])) {
                cursor++
            }
            if (body[cursor] !== ':') {
                continue
            }
            cursor++
            while (cursor < body.length && /\s/.test(body[cursor])) {
                cursor++
            }
            const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
            number.lastIndex = cursor
            const match = number.exec(body)
            if (match) {
                result += body.slice(index, cursor) + '"' + match[0] + '"'
                index = cursor + match[0].length
            }
            continue
        }
        if (char === '{' || char === '[') {
            depth++
        }
        else if (char === '}' || char === ']') {
            depth--
        }
        result += char
        index++
    }
    return result
}
// axios transformResponse: parse like its JSON default, but fbid stays a
// lossless string; a non-JSON body is returned raw for the error path
const parseMediaUploadResponse = (data) => {
    if (typeof data !== 'string' || !data) {
        return data
    }
    try {
        return JSON.parse(quoteFbidNumbers(data))
    }
    catch {
        return data
    }
}

const getWAUploadToServer = ({ customUploadHosts, fetchAgent, logger, options }, refreshMediaConn) => {
    // refreshMediaConn can hang (its query never answers) or keep returning a
    // cached rejection; bound the wait and force one fresh fetch on failure so
    // an upload cannot stay pending forever. The root fix for a stuck cached
    // mediaConn belongs in refreshMediaConn itself (Socket/messages-send.js).
    const refreshWithTimeout = async (forceGet) => {
        const timeoutMs = options?.mediaConnTimeoutMs ?? 30000
        const pending = Promise.resolve().then(() => refreshMediaConn(forceGet))
        if (!timeoutMs || !Number.isFinite(timeoutMs)) {
            return pending
        }
        let timer
        try {
            return await Promise.race([
                pending,
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new boom_1.Boom('Timed out refreshing media connection', {
                        statusCode: 503,
                        data: { mediaConnTimeout: true }
                    })), timeoutMs)
                    timer.unref?.()
                })
            ])
        }
        finally {
            clearTimeout(timer)
        }
    }
    const refreshMediaConnBounded = async () => {
        try {
            return await refreshWithTimeout(false)
        }
        catch (error) {
            if (error?.data?.mediaConnTimeout) {
                throw error
            }
            // a cached rejection would fail every upload; force a fresh fetch once
            return refreshWithTimeout(true)
        }
    }
    return async (filePath, { mediaType, fileEncSha256B64, newsletter, timeoutMs, signal, onProgress } = {}) => {
        if (!filePath || typeof fileEncSha256B64 !== 'string' || !fileEncSha256B64) {
            throw new boom_1.Boom('upload requires a filePath and fileEncSha256B64', { statusCode: 400 })
        }
        throwIfAborted(signal ?? options?.signal)
        // types one layer names differently: newsletter keeps gif/ptt/ptv,
        // the regular upload paths only know video/audio
        const uploadType = newsletter ? mediaType : ({ gif: 'video', ptv: 'video', ptt: 'audio', product: 'product-catalog-image', instant_image: 'image', instant_video: 'video' }[mediaType] ?? normalizeMediaType(mediaType))
        let media = (newsletter ? NEWSLETTER_MEDIA_PATHS[uploadType] : undefined) ?? loadDefaults().MEDIA_PATH_MAP[uploadType]
        if (media === undefined) {
            throw new boom_1.Boom(`Unsupported media type for upload: ${mediaType}`, {
                statusCode: 400,
                data: { mediaType }
            })
        }
        const { size: fileSize } = await fs_1.promises.stat(filePath)
        // send a query JSON to obtain the url & auth token to upload our media
        let uploadInfo = await refreshMediaConnBounded()
        let urls
        // custom hosts are the caller's own choice; media_conn hosts come
        // from the server and must really be WhatsApp hosts (see below)
        const hosts = [
            ...(customUploadHosts || []).map(host => ({ host, custom: true })),
            ...(uploadInfo.hosts || []).map(host => ({ host, custom: false }))
        ]
        const uploadFailures = []
        fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)
        const customHeaders = normalizeHeaders(options?.headers)
        for (const key of Object.keys(customHeaders)) {
            if (['content-type', 'content-length', 'origin'].includes(key.toLowerCase())) {
                delete customHeaders[key]
            }
        }
        let uploadAgent = fetchAgent ?? options?.httpsAgent ?? options?.agent ?? options?.fetchAgent
        if (uploadAgent && typeof uploadAgent.dispatch === 'function') {
            // an undici dispatcher cannot be used by axios; say so instead of
            // silently uploading without the proxy
            logger?.warn('upload agent is an undici dispatcher and cannot be used by axios; uploading without it')
            uploadAgent = undefined
        }
        // an explicit per-upload timeout wins, then options.timeout, then the
        // default; previously the default silently clobbered options.timeout
        const uploadTimeoutMs = timeoutMs ?? options?.timeout ?? DEFAULT_UPLOAD_IDLE_TIMEOUT_MS
        const { headers: _optHeaders, agent: _optAgent, fetchAgent: _optFetchAgent, httpsAgent: _optHttpsAgent, httpAgent: _optHttpAgent, timeout: _optTimeout, signal: _optSignal, mediaConnTimeoutMs: _optMediaConnTimeout, onProgress: _optProgress, ...uploadOptions } = options || {}
        let authRefreshed = false
        let invalidRefreshed = false
        let attemptCount = 0
        let lastStatusCode
        let skippedForSize = 0
        for (const [hostIndex, { host, custom }] of hosts.entries()) {
            const { hostname, maxContentLengthBytes } = host || {}
            // The auth token rides in the query string, so an unverified
            // hostname (attacker@evil.com, evil.com/x) would send the
            // upload and the token to another server. Skip such hosts.
            if (!isValidHostname(hostname) || (!custom && !isWhatsAppHostname(hostname))) {
                uploadFailures.push({ hostname, message: 'invalid upload hostname', statusCode: 400 })
                logger?.warn(`skipping invalid upload hostname "${hostname}"`)
                continue
            }
            // each media_conn host advertises its size limit; uploading a larger
            // file there only fails after sending it
            if (Number.isFinite(maxContentLengthBytes) && maxContentLengthBytes > 0 && fileSize > maxContentLengthBytes) {
                skippedForSize++
                uploadFailures.push({
                    hostname,
                    message: `file of ${fileSize} bytes exceeds host limit of ${maxContentLengthBytes} bytes`,
                    statusCode: 413
                })
                logger?.debug(`skipping "${hostname}", file exceeds its size limit`)
                continue
            }
            // one retry on this host after refreshing an expired auth token
            // (and one after an invalid 200 on the last host, see below)
            for (let attempt = 0; attempt < 3 && !urls; attempt++) {
                if (attemptCount > 0) {
                    await new Promise(resolve => setTimeout(resolve, mediaUploadBackoffMs(attemptCount)))
                    throwIfAborted(signal ?? options?.signal)
                }
                attemptCount++
                logger?.debug(`uploading to "${hostname}"`)
                const uploadUrl = new URL(`https://${hostname.toLowerCase()}${media}/${fileEncSha256B64}`)
                uploadUrl.searchParams.set('auth', uploadInfo.auth)
                uploadUrl.searchParams.set('token', fileEncSha256B64)
                if (newsletter) {
                    uploadUrl.searchParams.set('server_thumb_gen', '1')
                }
                // PPS cover uploads need a media_id or the profile IQ rejects the receipt as bad-request
                if (uploadType === 'biz-cover-photo') {
                    uploadUrl.searchParams.set('media_id', String(Crypto.randomInt(0, 281474976710655)))
                }
                const url = uploadUrl.toString()
                let result
                let noUrlResult = false
                try {
                    const body = await axios_1.default.post(url, fs_1.createReadStream(filePath), {
                        ...uploadOptions,
                        maxRedirects: 0,
                        headers: {
                            ...customHeaders,
                            'Content-Type': 'application/octet-stream',
                            'Content-Length': fileSize,
                            'Origin': loadDefaults().DEFAULT_ORIGIN
                        },
                        httpsAgent: uploadAgent,
                        httpAgent: options?.httpAgent ?? uploadAgent,
                        timeout: uploadTimeoutMs,
                        signal: signal ?? options?.signal,
                        onUploadProgress: (event) => {
                            try {
                                ;(onProgress ?? options?.onProgress)?.({
                                    bytesSent: event.loaded,
                                    totalBytes: event.total ?? fileSize
                                })
                            }
                            catch { }
                        },
                        responseType: 'json',
                        transformResponse: [parseMediaUploadResponse],
                        // F10: the upload receipt is a small JSON object;
                        // an unbounded response is a memory DoS from the host.
                        // maxBodyLength is the REQUEST body (the media file
                        // itself, already size-checked above), so it must not
                        // be capped here or every upload over 1MB fails.
                        maxBodyLength: Infinity,
                        maxContentLength: 1024 * 1024,
                    })
                    result = body.data
                    // /pps/biz-cover-photo returns { fbid, meta_hmac, ts }
                    // without url or direct_path; anything else needs both,
                    // a 200 with only one cannot be sent (#3335)
                    const directPath = result?.direct_path ?? result?.directPath
                    const isCoverPhotoReceipt = uploadType === 'biz-cover-photo' && !!result?.fbid && !!result?.meta_hmac && result?.ts !== undefined
                    if ((result?.url && directPath) || isCoverPhotoReceipt) {
                        const handle = result.handle ?? result.media_id ?? result.mediaId ?? result.fbid
                        urls = {
                            mediaUrl: result.url,
                            directPath,
                            handle: handle === undefined || handle === null ? undefined : String(handle),
                            meta_hmac: result.meta_hmac,
                            // string so no digit of the 64-bit value is lost
                            fbid: result.fbid === undefined || result.fbid === null ? undefined : String(result.fbid),
                            ts: result.ts,
                            ...(result.metadata_url ? { metadataUrl: result.metadata_url } : {}),
                            ...(result.dash_manifest_url ? { dashManifestUrl: result.dash_manifest_url } : {})
                        }
                        if (result.thumbnail_info) {
                            urls.thumbnailDirectPath = result.thumbnail_info.thumbnail_direct_path
                            urls.thumbnailSha256 = result.thumbnail_info.thumbnail_sha256
                        }
                        break
                    }
                    noUrlResult = true
                    throw new boom_1.Boom('Media upload returned an invalid response', {
                        statusCode: 502,
                        data: { status: 502, hostname }
                    })
                }
                catch (error) {
                    if ((signal ?? options?.signal)?.aborted) {
                        throw error
                    }
                    if (axios_1.default.isAxiosError(error)) {
                        result = error.response?.data
                    }
                    const statusCode = noUrlResult ? 502 : (error?.response?.status ?? error?.status ?? error?.output?.statusCode)
                    lastStatusCode = statusCode
                    let authRefreshFailed = false
                    // an expired auth token (401) is the one failure a fresh
                    // media connection can fix: refresh once, retry same host
                    if (!noUrlResult && classifyMediaUploadError(statusCode) === 'auth' && !authRefreshed) {
                        authRefreshed = true
                        try {
                            uploadInfo = await refreshWithTimeout(true)
                            logger?.warn({ hostname, status: statusCode }, 'media upload was rejected as unauthorized, refreshing and retrying')
                            continue
                        }
                        catch (refreshError) {
                            uploadFailures.push({
                                hostname,
                                message: `media auth refresh failed: ${logger_1.sanitizeLogText(String(refreshError?.message || refreshError))}`,
                                statusCode: refreshError?.output?.statusCode
                            })
                            // the rejected auth is still the only one there
                            // is: do not retry this host with it, but the
                            // remaining hosts still get their chance; a
                            // second 401 then stops (authRefreshed is set)
                            authRefreshFailed = true
                        }
                    }
                    else if (noUrlResult && !invalidRefreshed) {
                        // a 200 without url+direct_path may mean stale auth:
                        // refresh once and let the remaining hosts answer; on
                        // the last host, retry it once with the new auth
                        invalidRefreshed = true
                        try {
                            uploadInfo = await refreshWithTimeout(true)
                        }
                        catch (refreshError) {
                            uploadFailures.push({
                                hostname,
                                message: `media auth refresh failed: ${logger_1.sanitizeLogText(String(refreshError?.message || refreshError))}`,
                                statusCode: refreshError?.output?.statusCode
                            })
                        }
                        uploadFailures.push({
                            hostname,
                            message: logger_1.sanitizeLogText(error?.message || String(error)),
                            statusCode
                        })
                        logger?.warn({ hostname }, `Invalid media upload response from ${hostname}`)
                        if (hostIndex === hosts.length - 1) {
                            continue
                        }
                        break
                    }
                    uploadFailures.push({
                        hostname,
                        message: logger_1.sanitizeLogText(error?.message || String(error)),
                        statusCode
                    })
                    // 413/415/other 4xx/507 would fail the same way on every
                    // host (or make a throttle worse): stop immediately with
                    // that status instead of uploading the file again (#3335)
                    if (!noUrlResult && !authRefreshFailed && typeof statusCode === 'number' && (statusCode < 500 || statusCode === 507)) {
                        logger?.warn({ hostname, status: statusCode, uploadResult: result }, `Error in uploading to ${hostname}, not retrying`)
                        throw new boom_1.Boom(`Media upload failed with status ${statusCode}`, {
                            statusCode: statusCode >= 400 ? statusCode : 502,
                            data: { mediaType, status: statusCode, hostname, failures: uploadFailures }
                        })
                    }
                    const isLast = hostIndex === hosts.length - 1
                    logger?.warn({ trace: error.stack, uploadResult: result }, `Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`)
                    break
                }
            }
            if (urls) {
                break
            }
        }
        if (!urls) {
            logger?.error({ mediaType, failures: uploadFailures }, 'Media upload failed on all hosts')
            const tooLargeForEveryHost = hosts.length > 0 && skippedForSize === hosts.length
            throw new boom_1.Boom(tooLargeForEveryHost ? 'Media file exceeds the size limit of every upload host' : 'Media upload failed on all hosts', {
                // carry the last failure's status when there is one (#3335)
                statusCode: tooLargeForEveryHost ? 413 : (typeof lastStatusCode === 'number' && lastStatusCode >= 400 ? lastStatusCode : 500),
                data: { mediaType, ...(typeof lastStatusCode === 'number' ? { status: lastStatusCode } : {}), failures: uploadFailures }
            })
        }
        return urls
    }
}

const getMediaRetryKey = (mediaKey) => {
    // a message stored as JSON carries the media key as base64, which getMediaKeys also accepts
    if (typeof mediaKey === 'string') {
        mediaKey = Buffer.from(mediaKey.replace('data:;base64,', ''), 'base64')
    }
    return loadCrypto().hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' })
}
/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
const encryptMediaRetryRequest = async (key, mediaKey, meId) => {
    if (!key?.id || !key?.remoteJid || !mediaKey?.length || !meId) {
        throw new boom_1.Boom('encryptMediaRetryRequest requires key.id, key.remoteJid, mediaKey and meId', { statusCode: 400 })
    }
    const recp = { stanzaId: key.id }
    const recpBuffer = WAProto_1.proto.ServerErrorReceipt.encode(recp).finish()
    const iv = Crypto.randomBytes(12)
    const retryKey = await getMediaRetryKey(mediaKey)
    const ciphertext = loadCrypto().aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id))
    const req = {
        tag: 'receipt',
        attrs: {
            id: key.id,
            to: WABinary_1.jidNormalizedUser(meId),
            type: 'server-error'
        },
        content: [
            // this encrypt node is actually pretty useless
            // the media is returned even without this node
            // keeping it here to maintain parity with WA Web
            {
                tag: 'encrypt',
                attrs: {},
                content: [
                    { tag: 'enc_p', attrs: {}, content: ciphertext },
                    { tag: 'enc_iv', attrs: {}, content: iv }
                ]
            },
            {
                tag: 'rmr',
                attrs: {
                    jid: key.remoteJid,
                    'from_me': (!!key.fromMe).toString(),
                    // @ts-ignore
                    participant: key.participant || undefined
                }
            }
        ]
    }
    return req
}

const decodeMediaRetryNode = (node) => {
    // a malformed/partial stanza (no rmr node, no attrs) used to crash here;
    // report it as a retry error event instead, same shape as other failures
    const rmrNode = node ? WABinary_1.getBinaryNodeChild(node, 'rmr') : undefined
    const event = {
        key: {
            id: node?.attrs?.id,
            remoteJid: rmrNode?.attrs?.jid,
            fromMe: rmrNode?.attrs?.from_me === 'true',
            participant: rmrNode?.attrs?.participant
        }
    }
    if (!rmrNode) {
        event.error = new boom_1.Boom('Failed to re-upload media (missing rmr node)', { statusCode: 400 })
        return event
    }
    const errorNode = WABinary_1.getBinaryNodeChild(node, 'error')
    if (errorNode) {
        const errorCode = +errorNode.attrs?.code
        event.error = new boom_1.Boom(`Failed to re-upload media (${errorCode})`, { data: errorNode.attrs, statusCode: getStatusCodeForMediaRetry(errorCode) })
    }
    else {
        const encryptedInfoNode = WABinary_1.getBinaryNodeChild(node, 'encrypt')
        const ciphertext = WABinary_1.getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p')
        const iv = WABinary_1.getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv')
        if (ciphertext && iv) {
            event.media = { ciphertext, iv }
        }
        else {
            event.error = new boom_1.Boom('Failed to re-upload media (missing ciphertext)', { statusCode: 404 })
        }
    }
    return event
}

const decryptMediaRetryData = async ({ ciphertext, iv } = {}, mediaKey, msgId) => {
    if (!ciphertext?.length || !iv?.length || !mediaKey?.length || !msgId) {
        throw new boom_1.Boom('decryptMediaRetryData requires ciphertext, iv, mediaKey and msgId', { statusCode: 400 })
    }
    const retryKey = await getMediaRetryKey(mediaKey)
    const plaintext = loadCrypto().aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
    return WAProto_1.proto.MediaRetryNotification.decode(plaintext)
}

const getStatusCodeForMediaRetry = (code) => MEDIA_RETRY_STATUS_MAP[code] ?? 500

const getFileType = (data) => {
    if (!data?.length) {
        return { mime: 'application/octet-stream', ext: 'bin' }
    }
    const ascii = (from, to) => data.subarray(from, to).toString('latin1')
    if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { mime: 'image/png', ext: 'png' }
    }
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return { mime: 'image/jpeg', ext: 'jpg' }
    }
    if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) {
        return { mime: 'image/gif', ext: 'gif' }
    }
    if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
        return { mime: 'image/webp', ext: 'webp' }
    }
    if (data.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') {
        return { mime: 'audio/wav', ext: 'wav' }
    }
    if (data.length >= 12 && ascii(4, 8) === 'ftyp') {
        // the brand decides: every ftyp file used to be labelled mp4,
        // including HEIC photos, M4A audio and QuickTime
        const brand = ascii(8, 12)
        if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif')) {
            return { mime: 'image/heic', ext: 'heic' }
        }
        if (brand.startsWith('avif')) {
            return { mime: 'image/avif', ext: 'avif' }
        }
        if (brand.startsWith('M4A') || brand.startsWith('M4B')) {
            return { mime: 'audio/mp4', ext: 'm4a' }
        }
        if (brand.startsWith('qt')) {
            return { mime: 'video/quicktime', ext: 'mov' }
        }
        if (['isom', 'iso2', 'iso5', 'iso6', 'avc1', 'mp41', 'mp42', 'dash', 'mp4v'].some(b => brand.startsWith(b))) {
            return { mime: 'video/mp4', ext: 'mp4' }
        }
        return { mime: 'application/octet-stream', ext: 'bin' }
    }
    if (data.length >= 5 && ascii(0, 5) === '%PDF-') {
        return { mime: 'application/pdf', ext: 'pdf' }
    }
    if (data.length >= 4 && ascii(0, 4) === 'OggS') {
        return { mime: 'audio/ogg', ext: 'ogg' }
    }
    if (data.length >= 3 && ascii(0, 3) === 'ID3') {
        return { mime: 'audio/mpeg', ext: 'mp3' }
    }
    if (data.length >= 3 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0) {
        // MPEG audio frame sync alone false-positives on any 0xFFEx bytes:
        // also require a valid version, layer, bitrate and sample-rate index
        const version = (data[1] >> 3) & 0x03
        const layer = (data[1] >> 1) & 0x03
        const bitrateIndex = (data[2] >> 4) & 0x0f
        const sampleRateIndex = (data[2] >> 2) & 0x03
        if (version !== 1 && layer !== 0 && bitrateIndex !== 0 && bitrateIndex !== 15 && sampleRateIndex !== 3) {
            return { mime: 'audio/mpeg', ext: 'mp3' }
        }
    }
    if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
        return { mime: 'video/webm', ext: 'webm' }
    }
    return { mime: 'application/octet-stream', ext: 'bin' }
}

const getFile = async (input, saveToFile = false, options = {}) => {
    let res
    let filename
    let createdFile = false
    let data
    // F4: { path } is the explicit local-file form; a path arriving as
    // { url }, a bare string or file:// needs allowLocalFiles: true.
    const explicitPath = input && typeof input === 'object' && !(input instanceof URL) && !Buffer.isBuffer(input) && !ArrayBuffer.isView(input) && typeof input.path === 'string' && input.path
        ? input.path
        : undefined
    const source = explicitPath ?? (input && typeof input === 'object' && !(input instanceof URL) && !Buffer.isBuffer(input) && !ArrayBuffer.isView(input) && 'url' in input ? input.url : input)
    const assertLocalAllowed = () => {
        if (!explicitPath && options.allowLocalFiles !== true) {
            throw new boom_1.Boom('local files require { path } or allowLocalFiles: true', { statusCode: 400 })
        }
    }
    const maxBytes = options.maxContentLength === undefined && options.maxBytes === undefined
        ? DEFAULT_DOWNLOAD_MAX_BYTES
        : resolveMaxBytes(options.maxContentLength ?? options.maxBytes)
    const fetchBounded = async (url) => {
        throwIfAborted(options.signal)
        const timeoutSignal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
        const signal = options.signal && timeoutSignal
            ? AbortSignal.any([options.signal, timeoutSignal])
            : options.signal ?? timeoutSignal
        // Route through getHttpStream so the SSRF guard (public addresses
        // only, every redirect hop revalidated, DNS pinned) applies here
        // too; global fetch followed redirects to private addresses.
        // `allowNonPublicUrl: true` in options opts out for trusted URLs.
        const stream = await getHttpStream(url.toString(), {
            signal,
            headers: options.headers,
            agent: options.agent,
            allowNonPublicUrl: options.allowNonPublicUrl,
            maxContentLength: Number.isFinite(maxBytes) ? maxBytes : Infinity
        })
        res = { ok: true, status: 200 }
        return toBuffer(stream, Number.isFinite(maxBytes) ? maxBytes : undefined)
    }

    if (Buffer.isBuffer(source)) {
        data = source
    } else if (source instanceof ArrayBuffer) {
        data = Buffer.from(source)
    } else if (ArrayBuffer.isView(source)) {
        data = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
    } else if (explicitPath) {
        filename = explicitPath
        data = await fs_1.promises.readFile(filename)
    } else if (source instanceof URL) {
        if (source.protocol === 'file:') {
            assertLocalAllowed()
            filename = decodeURIComponent(source.pathname)
            data = await fs_1.promises.readFile(filename)
        }
        else {
            data = await fetchBounded(source)
        }
    } else if (typeof source === 'string' && /^data:.*?\/.*?;base64,/i.test(source)) {
        // bound before decoding: base64 expands to ~3/4 of its length
        const b64 = source.slice(source.indexOf(',') + 1)
        if (Number.isFinite(maxBytes) && b64.length * 3 / 4 > maxBytes) {
            throw new boom_1.Boom(`content exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
        }
        data = Buffer.from(b64, 'base64')
    } else if (typeof source === 'string' && /^file:\/\//i.test(source)) {
        assertLocalAllowed()
        filename = decodeURIComponent(new URL(source).pathname)
        data = await fs_1.promises.readFile(filename)
    } else if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
        data = await fetchBounded(source)
    } else if (typeof source === 'string' && fs_1.existsSync(source)) {
        assertLocalAllowed()
        filename = source
        data = await fs_1.promises.readFile(source)
    } else if (typeof source === 'string' && source) {
        // a path-like string that does not exist is a missing file, not text
        // content: silently sending the path itself as the file was the bug.
        // Plain text (no separators, no file extension) keeps working.
        const looksLikePath = /[/\\]/.test(source) || /^[a-zA-Z]:/.test(source) || /\.[a-z0-9]{1,10}$/i.test(source.trim())
        if (looksLikePath) {
            throw new boom_1.Boom(`file does not exist: ${source}`, { statusCode: 404 })
        }
        data = Buffer.from(source)
    } else {
        throw new TypeError('Unsupported file input')
    }

    if (!Buffer.isBuffer(data)) {
        throw new TypeError('Result is not a buffer')
    }
    if (Number.isFinite(maxBytes) && data.length > maxBytes) {
        throw new boom_1.Boom(`content exceeds the ${maxBytes} byte limit`, { statusCode: 413 })
    }

    const type = getFileType(data)
    if (saveToFile && !filename) {
        filename = path_1.join(os_1.tmpdir(), `baileys-${Crypto.randomBytes(16).toString('hex')}.${type.ext}`)
        await fs_1.promises.writeFile(filename, data, { flag: 'wx', mode: 0o600 })
        createdFile = true
    }

    return {
        res,
        filename,
        ...type,
        data,
        async deleteFile() {
            if (createdFile && filename) {
                await fs_1.promises.unlink(filename)
                createdFile = false
            }
        }
    }
}

const MEDIA_RETRY_STATUS_MAP = {
    [WAProto_1.proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
    [WAProto_1.proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
    [WAProto_1.proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
    [WAProto_1.proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418,
}

module.exports = {
  probeImageDimensions,
  MAX_IMAGE_PIXELS,
  hkdfInfoKey, 
  getMediaKeys, 
  extractVideoThumb, 
  toOpusAudio,
  runFfmpeg,
  extractImageThumb, 
  isAnimatedWebp,
  isAnimatedWebpFile,
  getVideoMetadata,
  encodeBase64EncodedStringForUpload, 
  generateProfilePicture, 
  mediaMessageSHA256B64, 
  getAudioDuration, 
  getAudioWaveform, 
  toReadable, 
  toBuffer, 
  getStream, 
  generateThumbnail, 
  getHttpStream, 
  prepareStream, 
  encryptedStream, 
  getUrlFromDirectPath,
  isWhatsAppMediaHost,
  getFile,
  getFileType,
  normalizeMediaType,
  downloadContentFromMessage, 
  downloadEncryptedContent, 
  downloadPlainContent,
  DEFAULT_DOWNLOAD_MAX_BYTES,

  extensionForMediaMessage, 
  getRawMediaUploadData, 
  getWAUploadToServer,
  classifyMediaUploadError,
  mediaUploadBackoffMs,
  parseMediaUploadResponse,
  getMediaRetryKey, 
  encryptMediaRetryRequest, 
  decodeMediaRetryNode, 
  decryptMediaRetryData, 
  getStatusCodeForMediaRetry, 
  MEDIA_RETRY_STATUS_MAP
}
