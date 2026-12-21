"use strict"

// Reads what an audio or video file really is with music-metadata, an optional peer dependency.
// Without it installed every function here returns undefined and media is sent as before.
// Ported from WhiskeySockets/Baileys PR #3231 (media-inspection.ts).

Object.defineProperty(exports, "__esModule", { value: true })

const fs = require("fs").promises

let musicMetadata
/** music-metadata when it is installed, else undefined; looked up once */
const loadMusicMetadata = () =>
    (musicMetadata ??= eval("import('music-metadata')").then(
        module => module,
        () => undefined
    ))

/** WA Web's audio types (WAWebMimeTypes): AAC, MP4, AMR, MPEG, Ogg Opus and WAV */
const getAudioMimetype = ({ format }, isMp4) => {
    const { container = '', codec = '' } = format
    if (container === 'Ogg' && codec === 'Opus') {
        return 'audio/ogg; codecs=opus'
    }
    if (container === 'MPEG' && /Layer 3/.test(codec)) {
        return 'audio/mpeg'
    }
    if (container.startsWith('ADTS')) {
        return 'audio/aac'
    }
    if (isMp4 && !format.hasVideo && codec.includes('AAC')) {
        return 'audio/mp4'
    }
    if (container === 'AMR') {
        return 'audio/amr'
    }
    if (container === 'WAVE' && codec === 'PCM') {
        return 'audio/wav'
    }
}

/** H.264 and H.265; music-metadata names MP4 video tracks by their sample entry, e.g. `<avc1>` */
const PLAYABLE_VIDEO_CODEC = /avc|h\.?264|hvc|hev|h\.?265/i

/** e.g. `MPEG 1 Layer 3` or `Ogg Vorbis I`: the codec, after the container unless the codec repeats it */
const describe = ({ format: { container = '', codec = '' } }) =>
    (codec.startsWith(container) ? codec : `${container} ${codec}`.trim()) || 'unknown'

/** an MP4/MOV file starts with an ftyp box */
const isMp4File = async (filePath) => {
    const file = await fs.open(filePath, 'r')
    try {
        const header = Buffer.alloc(8)
        const { bytesRead } = await file.read(header, 0, 8, 0)
        return bytesRead === 8 && header.toString('latin1', 4, 8) === 'ftyp'
    } finally {
        await file.close()
    }
}

/**
 * Reads the type, duration and playability of an audio or video file.
 * Returns undefined when music-metadata is not installed or can't read the file.
 */
async function inspectMedia(filePath, mediaType, { ptt, mimetype, duration = true, logger } = {}) {
    const parser = await loadMusicMetadata()
    if (!parser) {
        return undefined
    }
    let metadata
    try {
        metadata = await parser.parseFile(filePath, { duration, skipCovers: true, includeChapters: !!ptt })
    } catch (error) {
        logger?.debug({ error }, 'could not read the media with music-metadata')
        return undefined
    }
    const { format } = metadata
    const isMp4 = await isMp4File(filePath)
    // a video's format.duration can be its audio track; without a container duration the MP4 reader is used.
    // WA Web rounds a video's duration up (WAWebMediaGatherAndSetMetadataNoOpaque)
    const length =
        mediaType === 'video'
            ? format.containerDuration && Math.ceil(format.containerDuration)
            : (format.containerDuration ?? format.duration)
    // the proto field is a uint32; a value out of its range is left to the fallback readers
    const seconds = length && Number.isFinite(length) && length > 0 && length <= 0xffffffff ? length : undefined
    const problems = []
    let detected
    let size
    if (mediaType === 'audio') {
        detected = getAudioMimetype(metadata, isMp4)
        if (!detected) {
            problems.push(`${describe(metadata)} is not an audio format WhatsApp plays; convert it to Ogg Opus, MP3 or AAC`)
        } else if (mimetype && mimetype.split(';')[0].trim() !== detected.split(';')[0]) {
            problems.push(`the file is ${detected}, but is sent as ${mimetype}`)
        }
        if (ptt) {
            if (detected !== 'audio/ogg; codecs=opus') {
                problems.push(`a voice note must be Ogg Opus, this is ${describe(metadata)}`)
            }
            if (format.chapters?.length) {
                problems.push('the voice note has chapters, which WhatsApp on iPhone refuses to download; remove them')
            }
        }
    } else {
        const video = format.trackInfo?.find(track => track.video)?.video
        // a Matroska display size in other units than pixels (displayUnit 0) is only an aspect ratio
        const isDisplayInPixels = !video?.displayUnit
        const storedWidth = (isDisplayInPixels && video?.displayWidth) || video?.pixelWidth
        const storedHeight = (isDisplayInPixels && video?.displayHeight) || video?.pixelHeight
        if (storedWidth && storedHeight) {
            const isTurned = video?.rotation === 90 || video?.rotation === 270
            size = isTurned
                ? { width: Math.round(storedHeight), height: Math.round(storedWidth) }
                : { width: Math.round(storedWidth), height: Math.round(storedHeight) }
        }
        if (!isMp4) {
            problems.push(`${describe(metadata)} is not an MP4 video; convert it to MP4 with H.264`)
        }
        const videoCodecs = (format.trackInfo ?? []).filter(track => track.video).map(track => track.codecName ?? '')
        if (videoCodecs.length && !videoCodecs.some(codec => PLAYABLE_VIDEO_CODEC.test(codec))) {
            problems.push(`the video codec ${videoCodecs.join(', ')} may not play; convert it to H.264`)
        }
    }
    return { mimetype: detected, seconds, ...size, problems }
}

exports.loadMusicMetadata = loadMusicMetadata
exports.inspectMedia = inspectMedia
