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
const Defaults_1 = require("../Defaults")
const WABinary_1 = require("../WABinary")
const crypto_1 = require("./crypto")
const generics_1 = require("./generics")
const audio_duration_1 = require("./audio-duration")

const getImageProcessingLibrary = async () => {
    const [_jimp, sharp] = await Promise.all([
        (async () => {
            const jimp = await (Promise.resolve().then(() => __importStar(require('jimp'))).catch(() => { }))
            return jimp
        })(),
        (async () => {
            const sharp = await (Promise.resolve().then(() => __importStar(require('sharp'))).catch(() => { }))
            return sharp
        })()
    ])
    if (sharp) {
        return { sharp }
    }
    const jimp = _jimp?.default || _jimp
    if (jimp) {
        return { jimp }
    }
    throw new boom_1.Boom('No image processing library available. Install the optional "sharp" or "jimp" package to process media thumbnails.')
}

const hkdfInfoKey = (type) => {
    const override = Defaults_1.MEDIA_HKDF_INFO_OVERRIDES[type]
    if (override) {
        return override
    }
    const hkdfInfo = Defaults_1.MEDIA_HKDF_KEY_MAPPING[type]
    return `WhatsApp ${hkdfInfo} Keys`
}

const getRawMediaUploadData = async (media, mediaType, logger) => {
    const { stream } = await getStream(media)
    
    logger?.debug('got stream for raw upload')
    
    const hasher = Crypto.createHash('sha256')
    const filePath = path_1.join(os_1.tmpdir(), mediaType + generics_1.generateMessageID())
    const fileWriteStream = fs_1.createWriteStream(filePath)
    
    let fileLength = 0
    
    try {
        for await (const data of stream) {
            fileLength += data.length
            hasher.update(data)
            
            if (!fileWriteStream.write(data)) {
                await events_1.once(fileWriteStream, 'drain')
            }
        }
        
        fileWriteStream.end()
        await events_1.once(fileWriteStream, 'finish')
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
        fileWriteStream.destroy()
        stream.destroy()
        
        try {
            await fs_1.promises.unlink(filePath)
        }
        catch {
            //
        }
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
    const expandedMediaKey = await crypto_1.hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) })
    return {
        iv: expandedMediaKey.slice(0, 16),
        cipherKey: expandedMediaKey.slice(16, 48),
        macKey: expandedMediaKey.slice(48, 80),
    }
}

/** Extracts video thumb using FFMPEG */
const extractVideoThumb = (videoPath, time = '00:00:00', size = { width: 320 }) => {
    return new Promise((resolve, reject) => {
        const args = [
            '-ss', time,
            '-i', videoPath,
            '-y',
            '-vf', `scale=${size.width}:-1`,
            '-vframes', '1',
            '-f', 'image2',
            '-vcodec', 'mjpeg',
            'pipe:1'
        ]

        const ffmpeg = child_process_1.spawn('ffmpeg', args)
        const chunks = []
        let errorOutput = ''

        ffmpeg.stdout.on('data', chunk => chunks.push(chunk))
        ffmpeg.stderr.on('data', data => {
            errorOutput += data.toString()
        })
        ffmpeg.on('error', reject)
        ffmpeg.on('close', code => {
            if (code === 0) return resolve(Buffer.concat(chunks))
            reject(new Error(`ffmpeg exited with code ${code}\n${errorOutput}`))
        })
    })
}

const toOpusAudio = (buffer) => {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        return Promise.reject(new TypeError('toOpusAudio requires a non-empty Buffer'))
    }
    return new Promise((resolve, reject) => {
        const args = [
            '-i', 'pipe:0',
            '-vn',
            '-c:a', 'libopus',
            '-b:a', '64k',
            '-f', 'ogg',
            'pipe:1'
        ]
        const ffmpeg = child_process_1.spawn('ffmpeg', args)
        const chunks = []
        let errorOutput = ''
        let inputError
        ffmpeg.stdout.on('data', chunk => chunks.push(chunk))
        ffmpeg.stderr.on('data', data => {
            errorOutput += data.toString()
        })
        ffmpeg.on('error', reject)
        ffmpeg.on('close', code => {
            if (code === 0 && !inputError) return resolve(Buffer.concat(chunks))
            if (inputError) return reject(inputError)
            reject(new Error(`ffmpeg exited with code ${code}\n${errorOutput}`))
        })
        ffmpeg.stdin.on('error', error => {
            inputError = error
        })
        ffmpeg.stdin.end(buffer)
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

const extractImageThumb = async (bufferOrFilePath, widthOrHdMode = 32) => {
    // Determine width and quality based on parameter type
    // If boolean true (HD mode), use larger width for higher quality thumbnail
    const width = typeof widthOrHdMode === 'boolean'
        ? (widthOrHdMode ? 320 : 32)  // HD mode: 320px, normal: 32px
        : widthOrHdMode
    const quality = typeof widthOrHdMode === 'boolean' && widthOrHdMode ? 85 : 50  // HD mode: 85% quality

    if (typeof bufferOrFilePath === "string" && bufferOrFilePath.startsWith("http")) {
        const response = await axios_1.default.get(bufferOrFilePath, { responseType: "arraybuffer" })
        bufferOrFilePath = Buffer.from(response.data)
    }
    if (bufferOrFilePath instanceof stream_1.Readable) {
        bufferOrFilePath = await toBuffer(bufferOrFilePath)
    }
    const lib = await getImageProcessingLibrary()
    if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
        const img = lib.sharp.default(bufferOrFilePath)
        const dimensions = await img.metadata()
        const buffer = await img
            .resize(width)
            .jpeg({ quality })
            .toBuffer()
        return {
            buffer,
            original: {
                width: dimensions.width,
                height: dimensions.height,
            },
        }
    }
    else if ('jimp' in lib && typeof lib.jimp?.read === 'function') {
        const { read, MIME_JPEG, RESIZE_BEZIER, AUTO } = lib.jimp
        const jimp = await read(bufferOrFilePath)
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
    
const generateProfilePicture = async (mediaUpload) => {
    let bufferOrFilePath
    if (Buffer.isBuffer(mediaUpload)) {
        bufferOrFilePath = mediaUpload
    }
    else if ('url' in mediaUpload) {
        bufferOrFilePath = mediaUpload.url.toString()
    }
    else {
        bufferOrFilePath = await toBuffer(mediaUpload.stream)
    }
    const lib = await getImageProcessingLibrary()
    let img
    if ('sharp' in lib && typeof lib.sharp?.default === 'function') {
        img = await lib.sharp.default(bufferOrFilePath)
        .resize(720, 720, {
            fit: 'inside', 
        })
        .jpeg({ quality: 50 })
        .toBuffer()
    }
    else if ('jimp' in lib && typeof lib.jimp?.read === 'function') {
    	const { read, MIME_JPEG } = lib.jimp        
        const image = await read(bufferOrFilePath)
        const min = image.getWidth()
        const max = image.getHeight()
        const cropped = image.crop(0, 0, min, max)
        img = await cropped.scaleToFit(720, 720).getBufferAsync(MIME_JPEG)
    }
    else {
        throw new boom_1.Boom('No image processing library available')
    }
    return {
        img: await img,
    }
}

/** gets the SHA256 of the given media message */
const mediaMessageSHA256B64 = (message) => {
    const media = Object.values(message)[0]
    return (media === null || media === void 0 ? void 0 : media.fileSha256) && Buffer.from(media.fileSha256).toString('base64')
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
            audioData = await toBuffer(rStream)
        }
        else {
            audioData = await toBuffer(buffer)
        }
        // audio-decode 2.x returns an AudioBuffer; 3.x+ return { channelData, sampleRate }
        const decoded = await decoder(audioData)
        const rawData = typeof decoded?.getChannelData === 'function' ? decoded.getChannelData(0) : decoded?.channelData?.[0]
        if (!rawData?.length) {
            throw new Error('decoded audio has no channel data')
        }
        const samples = 64 // Number of samples we want to have in our final data set
        const blockSize = Math.floor(rawData.length / samples) // the number of samples in each subdivision
        const filteredData = []
        for (let i = 0; i < samples; i++) {
            const blockStart = blockSize * i // the location of the first sample in the block
            let sum = 0
            for (let j = 0; j < blockSize; j++) {
                sum = sum + Math.abs(rawData[blockStart + j]) // find the sum of all the samples in the block
            }
            filteredData.push(sum / blockSize) // divide the sum by the block size to get the average
        }
        // This guarantees that the largest data point will be set to 1, and the rest of the data will scale proportionally.
        const multiplier = Math.pow(Math.max(...filteredData), -1)
        const normalizedData = filteredData.map((n) => n * multiplier)
        // Generate waveform like WhatsApp
        const waveform = new Uint8Array(normalizedData.map((n) => Math.floor(100 * n)))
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
    const readable = new stream_1.Readable({ read: () => { } })
    readable.push(buffer)
    readable.push(null)
    return readable
}

const toBuffer = async (stream) => {
    const chunks = []
    for await (const chunk of stream) {
        chunks.push(chunk)
    }
    stream.destroy()
    return Buffer.concat(chunks)
}

const getStream = async (item, opts) => {
    if (Buffer.isBuffer(item)) {
        return { stream: toReadable(item), type: 'buffer' }
    }
    
    if ('stream' in item) {
        return { stream: item.stream, type: 'readable' }
    }
    
    const urlStr = item.url.toString() 
    
    if (urlStr.startsWith('data:')) {
        const buffer = Buffer.from(urlStr.split(',')[1], 'base64') 
        return { stream: await toReadable(buffer), type: 'buffer' }
    }
    
    if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
        return { stream: await getHttpStream(item.url, opts), type: 'remote' }
    }
    
    return { stream: fs_1.createReadStream(item.url), type: 'file' }
}

/** generates a thumbnail for a given media, if required */
async function generateThumbnail(file, mediaType, options) {
    let thumbnail
    let originalImageDimensions

    // For HD mode, generate higher quality thumbnails
    const hdMode = options?.hdMode === true

    if (mediaType === 'image') {
        const { buffer, original } = await extractImageThumb(file, hdMode)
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
            const buff = await extractVideoThumb(file, '00:00:00', thumbSize)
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

const getHttpStream = async (url, options = {}) => {
    const nestedAgent = options.options?.agent
    const { isAllowedRedirect, agent: directAgent, dispatcher, ...restOptions } = options
    const agent = directAgent || nestedAgent
    if (restOptions.options) {
        const { agent: _a, dispatcher: _d, ...nestedRest } = restOptions.options
        Object.assign(restOptions, nestedRest)
        delete restOptions.options
    }
    // 7.2.3: media downloads go through the configured proxy agent (fetchAgent)
    const axiosOptions = agent && typeof agent.dispatch !== 'function'
        ? { ...restOptions, httpsAgent: agent, httpAgent: agent }
        : restOptions
    options = axiosOptions
    if (!isAllowedRedirect) {
        const fetched = await axios_1.default.get(url.toString(), { ...options, responseType: 'stream' })
        return fetched.data
    }
    // Redirects are followed manually, only to URLs isAllowedRedirect accepts, up to 5 hops.
    // axios would follow them on its own, so it is told not to (maxRedirects: 0) and 3xx
    // responses are accepted here instead of throwing.
    let current = new URL(url.toString())
    const initialOrigin = current.origin
    for (let redirects = 0; ; redirects++) {
        // credentials are for the original host only; drop them on a cross-origin redirect
        const headers = { ...(options.headers || {}) }
        if (current.origin !== initialOrigin) {
            for (const key of Object.keys(headers)) {
                if (['authorization', 'cookie', 'proxy-authorization'].includes(key.toLowerCase())) {
                    delete headers[key]
                }
            }
        }
        const fetched = await axios_1.default.get(current.toString(), {
            ...options,
            headers,
            responseType: 'stream',
            maxRedirects: 0,
            validateStatus: (status) => (status >= 200 && status < 300) || (status >= 300 && status < 400)
        })
        const location = fetched.headers?.location
        if (fetched.status < 300 || fetched.status >= 400 || !location) {
            if (fetched.status < 200 || fetched.status >= 300) {
                fetched.data?.destroy?.()
                throw new boom_1.Boom(`Failed to fetch stream from ${url}`, { statusCode: fetched.status, data: { url } })
            }
            return fetched.data
        }
        const next = new URL(location, current)
        if (redirects >= MAX_MEDIA_REDIRECTS || !isAllowedRedirect(next)) {
            fetched.data?.destroy?.()
            throw new boom_1.Boom('Media redirect is not allowed', { statusCode: 400, data: { url: next.host } })
        }
        fetched.data?.destroy?.()
        current = next
    }
}

const prepareStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts } = {}) => {
    const { stream, type } = await getStream(media, opts)
    logger?.debug('fetched media stream')

    const encFilePath = path_1.join(os_1.tmpdir(), mediaType + generics_1.generateMessageID() + '-plain')
    const encFileWriteStream = fs_1.createWriteStream(encFilePath)

    let originalFilePath
    let originalFileStream

    if (type === 'file') {
        originalFilePath = media.url.toString()
    } else if (saveOriginalFileIfRequired) {
        originalFilePath = path_1.join(os_1.tmpdir(), mediaType + generics_1.generateMessageID() + '-original')
        originalFileStream = fs_1.createWriteStream(originalFilePath)
    }

    let fileLength = 0
    const sha256 = Crypto.createHash('sha256')

    try {
        for await (const data of stream) {
            fileLength += data.length

            if (type === 'remote'
                && opts?.maxContentLength
                && fileLength + data.length > opts.maxContentLength) {
                throw new boom_1.Boom(`content length exceeded when preparing "${type}"`, {
                    data: { media, type }
                })
            }

            sha256.update(data)
            encFileWriteStream.write(data)

            if (originalFileStream && !originalFileStream.write(data)) {
                await events_1.once(originalFileStream, 'drain')
            }
        }

        const fileSha256 = sha256.digest()
        encFileWriteStream.end()
        originalFileStream?.end?.call(originalFileStream)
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
        encFileWriteStream.destroy()
        originalFileStream?.destroy?.call(originalFileStream)
        sha256.destroy()
        stream.destroy()
        try {
            await fs_1.promises.unlink(encFilePath)
            if (originalFilePath && didSaveToTmpPath) {
                await fs_1.promises.unlink(originalFilePath)
            }
        } catch (err) {
            logger?.error({ err }, 'failed deleting tmp files')
        }
        throw error
    }
}

const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, opts } = {}) => {
    const { stream, type } = await getStream(media, opts)
    logger?.debug('fetched media stream')
    const mediaKey = Crypto.randomBytes(32)
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType)
    const encFilePath = path_1.join(os_1.tmpdir(), mediaType + generics_1.generateMessageID() + '-enc')
    const encFileWriteStream = fs_1.createWriteStream(encFilePath)
    let originalFileStream
    let originalFilePath
    if (saveOriginalFileIfRequired) {
        originalFilePath = path_1.join(os_1.tmpdir(), mediaType + generics_1.generateMessageID() + '-original') 
        originalFileStream = fs_1.createWriteStream(originalFilePath)
    }
    let fileLength = 0
    const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
    const hmac = Crypto.createHmac('sha256', macKey).update(iv)
    const sha256Plain = Crypto.createHash('sha256')
    const sha256Enc = Crypto.createHash('sha256')
    const onChunk = (buff) => {
        sha256Enc.update(buff)
        hmac.update(buff)
        encFileWriteStream.write(buff)
    }
    try {
        for await (const data of stream) {
            fileLength += data.length
            if (type === 'remote'
                && opts?.maxContentLength
                && fileLength + data.length > opts.maxContentLength) {
                throw new boom_1.Boom(`content length exceeded when encrypting "${type}"`, {
                    data: { media, type }
                })
            }
            if (originalFileStream) {
                if (!originalFileStream.write(data)) {
                    await events_1.once(originalFileStream, 'drain')
                }
            }
            sha256Plain.update(data)
            onChunk(aes.update(data))
        }
        onChunk(aes.final())
        const mac = hmac.digest().slice(0, 10)
        sha256Enc.update(mac)
        const fileSha256 = sha256Plain.digest()
        const fileEncSha256 = sha256Enc.digest()
        encFileWriteStream.write(mac)
        encFileWriteStream.end()
        originalFileStream?.end?.call(originalFileStream)
        stream.destroy()
        logger?.debug('encrypted data successfully')
        return {
            mediaKey,
            originalFilePath,
            encFilePath,
            mac,
            fileEncSha256,
            fileSha256,
            fileLength
        }
    }
    catch (error) {
        // destroy all streams with error
        encFileWriteStream.destroy()
        originalFileStream?.destroy?.call(originalFileStream)
        aes.destroy()
        hmac.destroy()
        sha256Plain.destroy()
        sha256Enc.destroy()
        stream.destroy()
        try {
            await fs_1.promises.unlink(encFilePath)
            if (originalFilePath) {
                await fs_1.promises.unlink(originalFilePath)
            }
        }
        catch (err) {
            logger?.error({ err }, 'failed deleting tmp files')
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

const getUrlFromDirectPath = (directPath, host = DEF_HOST) => {
    // directPath comes from the message. It must be a path, or it could change the
    // host the request goes to (for example "@attacker.example/x" or ".attacker.example/x").
    if (typeof directPath !== 'string' || !directPath.startsWith('/') || directPath.startsWith('//')) {
        throw invalidMediaUrl('Invalid media directPath')
    }
    const url = `https://${host}${directPath}`
    let parsed
    let expectedHost
    try {
        parsed = new URL(url)
        expectedHost = new URL(`https://${host}`).host
    } catch {
        throw invalidMediaUrl('Invalid media URL')
    }
    if (parsed.protocol !== 'https:' || parsed.host !== expectedHost) {
        throw invalidMediaUrl('Invalid media URL')
    }
    return url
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

const downloadContentFromMessage = async ({ mediaKey, directPath, url }, type, opts = {}) => {
    // Host: explicit opt > WhatsApp media host parsed from `url` > DEF_HOST.
    // `url` and `directPath` come from the sender, so neither may pick an arbitrary host.
    const trustedUrl = parseTrustedMediaUrl(url)
    let downloadUrl
    if (directPath) {
        downloadUrl = getUrlFromDirectPath(directPath, opts.host ?? trustedUrl?.host)
    } else if (url) {
        if (!trustedUrl) {
            throw invalidMediaUrl('Media URL is not on a WhatsApp media host')
        }
        downloadUrl = trustedUrl.toString()
    }
    if (!downloadUrl) {
        throw invalidMediaUrl('No valid media URL or directPath present in message')
    }
    const keys = await getMediaKeys(mediaKey, type)
    return downloadEncryptedContent(downloadUrl, keys, opts)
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
 * */
const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv, macKey }, { startByte, endByte, options } = {}) => {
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
    const headers = {
        ...(options?.headers) || {},
        Origin: Defaults_1.DEFAULT_ORIGIN,
    }
    if (startChunk || endChunk) {
        headers.Range = `bytes=${startChunk}-`
        if (endChunk) {
            headers.Range += endChunk
        }
    }
    // download the message. Redirects must stay on the same host or a WhatsApp media
    // host, so a redirect can't take the download somewhere the URL check refused.
    const initialHost = new URL(downloadUrl).host
    const fetched = await getHttpStream(downloadUrl, {
        ...(options || {}),
        headers,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        isAllowedRedirect: (next) =>
            next.protocol === 'https:' &&
            !next.username &&
            !next.password &&
            (next.host === initialHost || (!next.port && isWhatsAppMediaHost(next.hostname)))
    })
    let remainingBytes = Buffer.from([])
    let aes
    const hmac = !startByte && !endByte && macKey ? Crypto.createHmac('sha256', macKey).update(iv) : undefined
    const pushBytes = (bytes, push) => {
        if (startByte || endByte) {
            const start = bytesFetched >= startByte ? undefined : Math.max(startByte - bytesFetched, 0)
            const end = !endByte || bytesFetched + bytes.length < endByte ? undefined : Math.max(endByte - bytesFetched, 0)
            push(bytes.slice(start, end))
            bytesFetched += bytes.length
        }
        else {
            push(bytes)
        }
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
                pushBytes(aes.update(data), b => this.push(b))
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
    const getExtension = (mimetype) => mimetype.split('')[0].split('/')[1]
    const type = Object.keys(message)[0]
    let extension
    if (type === 'locationMessage' ||
        type === 'liveLocationMessage' ||
        type === 'productMessage') {
        extension = '.jpeg'
    }
    else {
        const messageContent = message[type]
        extension = getExtension(messageContent.mimetype)
    }
    return extension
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

const getWAUploadToServer = ({ customUploadHosts, fetchAgent, logger, options }, refreshMediaConn) => {
    return async (filePath, { mediaType, fileEncSha256B64, newsletter, timeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS }) => {
        // send a query JSON to obtain the url & auth token to upload our media
        let uploadInfo = await refreshMediaConn(false)
        let urls
        let media = (newsletter ? NEWSLETTER_MEDIA_PATHS[mediaType] : undefined) ?? Defaults_1.MEDIA_PATH_MAP[mediaType]
        if (media === undefined) {
            throw new boom_1.Boom(`Unsupported media type for upload: ${mediaType}`, {
                statusCode: 400,
                data: { mediaType }
            })
        }
        const hosts = [...customUploadHosts, ...uploadInfo.hosts]
        const uploadFailures = []
        fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64)
        const serverThumb = newsletter ? '&server_thumb_gen=1' : ''
        const customHeaders = (() => {
            const headers = options?.headers
            if (!headers) return {}
            return Array.isArray(headers) ? Object.fromEntries(headers) : headers
        })()
        for (const [hostIndex, { hostname }] of hosts.entries()) {
            logger.debug(`uploading to "${hostname}"`)
            const auth = encodeURIComponent(uploadInfo.auth) // the auth token
            const url = `https://${hostname}${media}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${serverThumb}`
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let result
            try {
                const body = await axios_1.default.post(url, fs_1.createReadStream(filePath), {
                    ...options,
                    maxRedirects: 0,
                    headers: {
                        ...customHeaders,
                        'Content-Type': 'application/octet-stream',
                        'Origin': Defaults_1.DEFAULT_ORIGIN
                    },
                    httpsAgent: fetchAgent,
                    timeout: timeoutMs,
                    responseType: 'json',
                    maxBodyLength: Infinity,
                    maxContentLength: Infinity,
                })
                result = body.data
                if (result?.url || result?.direct_path || result?.directPath) {
                    const handle = result.handle ?? result.media_id ?? result.mediaId ?? result.fbid
                    urls = {
                        mediaUrl: result.url,
                        directPath: result.direct_path ?? result.directPath,
                        handle: handle === undefined || handle === null ? undefined : String(handle),
                        meta_hmac: result.meta_hmac,
                        fbid: result.fbid,
                        ts: result.ts
                    }
                    if (result.thumbnail_info) {
                        urls.thumbnailDirectPath = result.thumbnail_info.thumbnail_direct_path
                        urls.thumbnailSha256 = result.thumbnail_info.thumbnail_sha256
                    }
                    break
                }
                else {
                    uploadInfo = await refreshMediaConn(true)
                    throw new Error(`upload failed, reason: ${JSON.stringify(result)}`)
                }
            }
            catch (error) {
                if (axios_1.default.isAxiosError(error)) {
                    result = error.response?.data
                }
                uploadFailures.push({
                    hostname,
                    message: error?.message || String(error),
                    statusCode: error?.response?.status
                })
                const isLast = hostIndex === hosts.length - 1
                logger.warn({ trace: error.stack, uploadResult: result }, `Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`)
            }
        }
        if (!urls) {
            logger.error({ mediaType, failures: uploadFailures }, 'Media upload failed on all hosts')
            throw new boom_1.Boom('Media upload failed on all hosts', {
                statusCode: 500,
                data: { mediaType, failures: uploadFailures }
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
    return crypto_1.hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' })
}
/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
const encryptMediaRetryRequest = async (key, mediaKey, meId) => {
    const recp = { stanzaId: key.id }
    const recpBuffer = WAProto_1.proto.ServerErrorReceipt.encode(recp).finish()
    const iv = Crypto.randomBytes(12)
    const retryKey = await getMediaRetryKey(mediaKey)
    const ciphertext = crypto_1.aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id))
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
    const rmrNode = WABinary_1.getBinaryNodeChild(node, 'rmr')
    const event = {
        key: {
            id: node.attrs.id,
            remoteJid: rmrNode.attrs.jid,
            fromMe: rmrNode.attrs.from_me === 'true',
            participant: rmrNode.attrs.participant
        }
    }
    const errorNode = WABinary_1.getBinaryNodeChild(node, 'error')
    if (errorNode) {
        const errorCode = +errorNode.attrs.code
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

const decryptMediaRetryData = async ({ ciphertext, iv }, mediaKey, msgId) => {
    const retryKey = await getMediaRetryKey(mediaKey)
    const plaintext = crypto_1.aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId))
    return WAProto_1.proto.MediaRetryNotification.decode(plaintext)
}

const getStatusCodeForMediaRetry = (code) => MEDIA_RETRY_STATUS_MAP[code]

const getFileType = (data) => {
    if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { mime: 'image/png', ext: 'png' }
    }
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return { mime: 'image/jpeg', ext: 'jpg' }
    }
    if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString())) {
        return { mime: 'image/gif', ext: 'gif' }
    }
    if (data.length >= 12 && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') {
        return { mime: 'image/webp', ext: 'webp' }
    }
    if (data.length >= 12 && data.subarray(4, 8).toString() === 'ftyp') {
        return { mime: 'video/mp4', ext: 'mp4' }
    }
    if (data.length >= 4 && data.subarray(0, 4).toString() === '%PDF') {
        return { mime: 'application/pdf', ext: 'pdf' }
    }
    if (data.length >= 4 && data.subarray(0, 4).toString() === 'OggS') {
        return { mime: 'audio/ogg', ext: 'ogg' }
    }
    if ((data.length >= 3 && data.subarray(0, 3).toString() === 'ID3') ||
        (data.length >= 2 && data[0] === 0xff && (data[1] & 0xe0) === 0xe0)) {
        return { mime: 'audio/mpeg', ext: 'mp3' }
    }
    if (data.length >= 4 && data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WAVE') {
        return { mime: 'audio/wav', ext: 'wav' }
    }
    if (data.length >= 4 && data.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) {
        return { mime: 'video/webm', ext: 'webm' }
    }
    return { mime: 'application/octet-stream', ext: 'bin' }
}

const getFile = async (input, saveToFile = false) => {
    let res
    let filename
    let createdFile = false
    let data
    const source = input && typeof input === 'object' && 'url' in input ? input.url : input

    if (Buffer.isBuffer(source)) {
        data = source
    } else if (source instanceof ArrayBuffer) {
        data = Buffer.from(source)
    } else if (ArrayBuffer.isView(source)) {
        data = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
    } else if (source instanceof URL) {
        res = await fetch(source)
        if (!res.ok) throw new Error(`Failed to fetch file (HTTP ${res.status})`)
        data = Buffer.from(await res.arrayBuffer())
    } else if (typeof source === 'string' && /^data:.*?\/.*?;base64,/i.test(source)) {
        data = Buffer.from(source.split(',')[1], 'base64')
    } else if (typeof source === 'string' && /^https?:\/\//i.test(source)) {
        res = await fetch(source)
        if (!res.ok) throw new Error(`Failed to fetch file (HTTP ${res.status})`)
        data = Buffer.from(await res.arrayBuffer())
    } else if (typeof source === 'string' && fs_1.existsSync(source)) {
        filename = source
        data = await fs_1.promises.readFile(source)
    } else if (typeof source === 'string') {
        data = Buffer.from(source)
    } else {
        throw new TypeError('Unsupported file input')
    }

    if (!Buffer.isBuffer(data)) {
        throw new TypeError('Result is not a buffer')
    }

    const type = getFileType(data)
    if (saveToFile && !filename) {
        filename = path_1.join(os_1.tmpdir(), `baileys-${Crypto.randomBytes(8).toString('hex')}.${type.ext}`)
        await fs_1.promises.writeFile(filename, data, { flag: 'wx' })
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
  hkdfInfoKey, 
  getMediaKeys, 
  extractVideoThumb, 
  toOpusAudio,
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
  downloadContentFromMessage, 
  downloadEncryptedContent, 
  extensionForMediaMessage, 
  getRawMediaUploadData, 
  getWAUploadToServer, 
  getMediaRetryKey, 
  encryptMediaRetryRequest, 
  decodeMediaRetryNode, 
  decryptMediaRetryData, 
  getStatusCodeForMediaRetry, 
  MEDIA_RETRY_STATUS_MAP
}