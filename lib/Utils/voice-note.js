"use strict"

// Voice-note parity with original Baileys #3396, adapted to this fork:
// WhatsApp's phone apps record mono Ogg Opus at 16 kHz with several Opus
// frames in each packet (usually 3 x 20 ms). ffmpeg / WA Web write one
// frame per packet, which iPhones were reported to refuse. No new
// dependency: repacking is pure JS, encoding uses the system ffmpeg
// (only when convertAudio asks for it and the file needs re-encoding).

const boom_1 = require("@hapi/boom")
const fs_1 = require("fs")
const os_1 = require("os")
const path_1 = require("path")
const crypto_1 = require("crypto")

// Ogg CRC (polynomial 0x04c11db7, no reflection), same table as audio-duration
let oggCrcTable
const oggCrc = (page) => {
    if (!oggCrcTable) {
        oggCrcTable = new Uint32Array(256)
        for (let i = 0; i < 256; i++) {
            let value = i << 24
            for (let bit = 0; bit < 8; bit++) {
                value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1
            }
            oggCrcTable[i] = value >>> 0
        }
    }
    let crc = 0
    for (let i = 0; i < page.length; i++) {
        const byte = i >= 22 && i < 26 ? 0 : page[i]
        crc = ((crc << 8) ^ oggCrcTable[((crc >>> 24) ^ byte) & 0xff]) >>> 0
    }
    return crc
}

/** Parses the Ogg page at `offset`; undefined when incomplete/damaged. */
const parsePage = (data, offset, checkCrc = true) => {
    if (offset + 27 > data.length || data.toString('latin1', offset, offset + 4) !== 'OggS' || data[offset + 4] !== 0) {
        return undefined
    }
    const segmentCount = data[offset + 26]
    const payloadStart = offset + 27 + segmentCount
    if (payloadStart > data.length) return undefined
    let end = payloadStart
    for (let i = 0; i < segmentCount; i++) end += data[offset + 27 + i]
    if (end > data.length) return undefined
    if (checkCrc && oggCrc(data.subarray(offset, end)) !== data.readUInt32LE(offset + 22)) return undefined
    const low = data.readUInt32LE(offset + 6)
    const high = data.readInt32LE(offset + 10)
    const granule = high < 0 || high > 0x1fffff ? undefined : high * 0x100000000 + low
    return {
        flags: data[offset + 5],
        granule,
        serial: data.readUInt32LE(offset + 14),
        sequence: data.readUInt32LE(offset + 18),
        lacing: data.subarray(offset + 27, payloadStart),
        payloadStart,
        end
    }
}

/** Packets ending in this page, plus a trailing open packet part. */
const splitPage = (data, page) => {
    const packets = []
    let start = page.payloadStart
    let end = start
    for (const lacing of page.lacing) {
        end += lacing
        if (lacing < 255) {
            packets.push({ data: data.subarray(start, end), isComplete: true })
            start = end
        }
    }
    if (end > start) packets.push({ data: data.subarray(start, end), isComplete: false })
    return packets
}

const isOpusHead = (packet) => packet.length >= 19 && packet.toString('latin1', 0, 8) === 'OpusHead'

/**
 * How a file differs from a WhatsApp phone voice note. Only the start is
 * read (up to the first audio packet), so an empty list does not prove
 * the rest of the file is intact.
 * Issues: "not-ogg-opus" - "not-mono" - "not-16khz" -
 *         "single-frame-packets" - "damaged"
 *
 * @param {Buffer|string} audio bytes, or a local file path
 * @returns {Promise<string[]>}
 */
const getVoiceNoteIssues = async (audio) => {
    const data = typeof audio === 'string' ? await fs_1.promises.readFile(audio) : audio
    if (!Buffer.isBuffer(data)) throw new TypeError('getVoiceNoteIssues requires a Buffer or a file path')
    const first = parsePage(data, 0)
    if (!first) return ['not-ogg-opus']
    const head = splitPage(data, first).find(p => p.isComplete)?.data
    if (!head || !isOpusHead(head)) return ['not-ogg-opus']
    const issues = head[9] === 1 ? [] : ['not-mono']
    // packet 0 = OpusHead, packet 1 = OpusTags, audio starts at packet 2
    let packetsLeft = 1
    let offset = first.end
    for (let i = 0; i < 1024 && offset < data.length; i++) {
        const page = parsePage(data, offset)
        if (!page) break
        if (page.serial === first.serial) {
            for (const part of splitPage(data, page)) {
                if (packetsLeft === 0 && part.data.length) {
                    const toc = part.data[0]
                    const config = toc >> 3
                    // configs 12-15 = 24 kHz modes, 24-31 = 48 kHz modes
                    if (config >= 24 || (config >= 12 && config < 16)) issues.push('not-16khz')
                    if ((toc & 3) === 0) issues.push('single-frame-packets')
                    return issues
                }
                if (part.isComplete) packetsLeft = Math.max(0, packetsLeft - 1)
            }
        }
        offset = page.end
    }
    return [...issues, 'damaged']
}

// --- repacking single-frame packets into multi-frame packets (no re-encode)

const frameSamplesOf = (toc) => {
    const config = toc >> 3
    if (config < 12) return [480, 960, 1920, 2880][config % 4]
    return config < 16 ? [480, 960][config % 2] : [120, 240, 480, 960][config % 4]
}
const samplesOf = (packet) => {
    const code = packet[0] & 3
    return frameSamplesOf(packet[0]) * (code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 63 : 2)
}
const encodeFrameLength = (length) => length < 252 ? [length] : [252 + (length & 3), (length - (252 + (length & 3))) >> 2]
const joinFrames = (toc, frames) => Buffer.concat([
    Buffer.from([toc | 3, 0x80 | frames.length, ...frames.slice(0, -1).flatMap(f => encodeFrameLength(f.length))]),
    ...frames
])

const OPUS_TAGS = Buffer.from('OpusTags\x08\x00\x00\x00Recorder\x00\x00\x00\x00', 'latin1')
const damaged = (reason) => new boom_1.Boom(`The voice note is damaged: ${reason}`, { statusCode: 400 })

const writePage = (packet, sequence, granule, flags) => {
    const segments = Math.floor(packet.length / 255) + 1
    const page = Buffer.alloc(27 + segments + packet.length, 255)
    page.write('OggS', 0, 'latin1')
    page[4] = 0
    page[5] = flags
    page.writeBigInt64LE(BigInt(Math.round(granule)), 6)
    page.writeUInt32LE(1, 14)
    page.writeUInt32LE(sequence, 18)
    page[26] = segments
    page[26 + segments] = packet.length % 255
    packet.copy(page, 27 + segments)
    page.writeUInt32LE(oggCrc(page), 22)
    return page
}

/**
 * Rewrites an Ogg Opus buffer so packets hold several frames (60 ms per
 * packet, one packet per page, granule counting from the pre-skip).
 * Throws Boom 400 on a damaged/cut stream. Exported for tests/reuse.
 */
const joinOpusFrames = (data) => {
    if (!Buffer.isBuffer(data) || !data.length) throw damaged('it holds no audio')
    const pages = []
    let sequence = 0
    let granule = 0
    let waiting
    let samples = 0
    let firstPosition
    let trimmed = 0
    const push = (packet) => {
        if (waiting) {
            granule += Math.max(0, samplesOf(waiting) - (packet ? 0 : trimmed))
            pages.push(writePage(waiting, sequence++, granule, packet ? 0 : 0x04))
        }
        waiting = packet
    }
    let toc = 0
    let frames = []
    const pushFrames = () => {
        if (frames.length) {
            push(joinFrames(toc, frames))
            frames = []
        }
    }

    let serial
    let index = 0
    let open
    let lastPageNumber
    let offset = 0
    let sawAudio = false
    while (offset < data.length) {
        const page = parsePage(data, offset)
        if (!page) throw damaged('its Ogg pages could not be read')
        const parts = splitPage(data, page)
        const continued = !!(page.flags & 0x01)
        if (parts[0]?.isComplete && isOpusHead(parts[0].data) && !continued) {
            if (open) throw damaged('a packet has no end')
            serial = page.serial
            index = 0
            lastPageNumber = undefined
        }
        offset = page.end
        if (page.serial !== serial) continue
        if ((open && !continued) || (lastPageNumber !== undefined && page.sequence !== lastPageNumber + 1)) {
            throw damaged('a page is missing')
        }
        lastPageNumber = page.sequence
        const packets = []
        for (const part of parts) {
            const size = (open?.size ?? 0) + part.data.length
            if (index !== 1 && size > 254 * 255) throw damaged('a packet is too large')
            if (part.isComplete) {
                packets.push(open ? Buffer.concat([...open.parts, part.data]) : part.data)
                open = undefined
            } else {
                open = open || { parts: [], size: 0 }
                open.size = size
                if (index !== 1) open.parts.push(Buffer.from(part.data))
            }
        }
        for (let i = 0; i < packets.length; i++) {
            const packet = packets[i]
            const position = i === packets.length - 1 ? page.granule : undefined
            const isLast = i === packets.length - 1 && !!(page.flags & 0x04)
            const packetIndex = index++
            if (packetIndex < 2) {
                samples = 0
                firstPosition = undefined
                trimmed = 0
                if (packetIndex === 0 && sequence === 0 && !waiting && !pages.length) {
                    if (!isOpusHead(packet)) throw damaged('it is not Ogg Opus')
                    pages.push(writePage(packet, sequence++, 0, 0x02))
                    pages.push(writePage(OPUS_TAGS, sequence++, 0, 0))
                    granule = packet.readUInt16LE(10)
                }
                continue
            }
            if (!packet.length) continue
            sawAudio = true
            const single = (packet[0] & 3) === 0
            if (packet.length > (single ? 1276 : 254 * 255)) throw damaged('a packet is too large')
            const packetSamples = samplesOf(packet)
            if (!packetSamples || packetSamples > 120 * 48) throw damaged('a packet has no valid length')
            samples += packetSamples
            if (position !== undefined) {
                if (firstPosition === undefined) firstPosition = Math.max(0, position - samples)
                trimmed = isLast ? Math.max(0, firstPosition + samples - position) : 0
            }
            if (!single || packet[0] !== toc) pushFrames()
            if (single) {
                toc = packet[0]
                frames.push(packet.subarray(1))
                if (frames.length >= Math.max(2, Math.floor((60 * 48) / frameSamplesOf(toc)))) pushFrames()
            } else {
                push(packet)
            }
        }
    }
    if (open) throw damaged('it is cut short')
    pushFrames()
    if (!sawAudio || !waiting) throw damaged('it holds no audio')
    push()
    return Buffer.concat(pages)
}

// --- ffmpeg re-encode (system ffmpeg only, no added dependency)

const FFMPEG_FORMATS = 'aac,ac3,aiff,amr,amrnb,amrwb,asf,avi,caf,flac,matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,mp3,mpegts,ogg,wav,w64'

const encodeWithFfmpeg = async (buffer, { timeoutMs = 10 * 60 * 1000, signal } = {}) => {
    // lazy: messages-media is heavy and this file is loaded with messages.js
    const { runFfmpeg } = require('./messages-media')
    const tmpPath = path_1.join(os_1.tmpdir(), `voice-note-${crypto_1.randomBytes(8).toString('hex')}`)
    await fs_1.promises.writeFile(tmpPath, buffer, { flag: 'wx', mode: 0o600 })
    try {
        // WA Web recorder shape: speech, mono, 16 kHz, 16 kbit/s.
        // Format/protocol whitelists stop a crafted file (playlist etc.)
        // from making ffmpeg open other files.
        return await runFfmpeg([
            '-v', 'error', '-nostdin',
            '-protocol_whitelist', 'file',
            '-format_whitelist', FFMPEG_FORMATS,
            '-i', `file:${tmpPath}`,
            '-map', '0:a:0', '-map_metadata', '-1',
            '-ac', '1', '-ar', '16000',
            '-c:a', 'libopus', '-b:a', '16k', '-application', 'voip',
            '-f', 'ogg', 'pipe:1'
        ], { timeoutMs, maxOutputBytes: 64 * 1024 * 1024, signal })
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw new boom_1.Boom('Converting a voice note needs ffmpeg, which was not found on this system', { statusCode: 500 })
        }
        if (error instanceof boom_1.Boom) throw error
        throw new boom_1.Boom('ffmpeg could not convert the voice note (damaged or unsupported audio)', {
            statusCode: 400,
            data: { stderr: String(error?.message || error).slice(-1000) }
        })
    } finally {
        await fs_1.promises.unlink(tmpPath).catch(() => {})
    }
}

/**
 * Converts audio bytes to a WhatsApp phone voice note (mono Ogg Opus,
 * 16 kHz, multi-frame packets). Already-correct audio is returned as-is;
 * Ogg Opus that only has single-frame packets is repacked without
 * ffmpeg; anything else is re-encoded with the system ffmpeg.
 * Throws (nothing should be sent) when the audio is damaged or ffmpeg
 * is missing/fails.
 */
const convertToVoiceNote = async (buffer, options = {}) => {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
        throw new boom_1.Boom('convertToVoiceNote requires non-empty audio bytes', { statusCode: 400 })
    }
    const issues = await getVoiceNoteIssues(buffer)
    if (issues.includes('damaged')) throw damaged('it holds no intact audio')
    if (!issues.length) return buffer
    if (issues.every(issue => issue === 'single-frame-packets')) return joinOpusFrames(buffer)
    const encoded = await encodeWithFfmpeg(buffer, options)
    // ffmpeg writes single-frame packets; repack to the phone layout
    return joinOpusFrames(encoded)
}

module.exports = { getVoiceNoteIssues, convertToVoiceNote, joinOpusFrames }
