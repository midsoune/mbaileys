"use strict"

// Reading a received sticker pack (original Baileys #3396): the pack
// arrives as one ZIP archive; this unpacks it in memory with WA Web's
// bounded-unzip limits. Sending a pack already existed in this fork,
// reading one did not.

const boom_1 = require("@hapi/boom")
const util_1 = require("util")
const zlib_1 = require("zlib")
const { isAnimatedWebp } = require("./messages-media")

const inflateRaw = util_1.promisify(zlib_1.inflateRaw)

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
const MAX_UNPACKED_BYTES = 61 * 1024 * 1024
const MAX_ENTRIES = 128
const MAX_STICKERS = 60
const MAX_EMOJIS = 180
const MAX_ENTRY_BYTES = 1024 * 1024
const SOUND_FILE = /\.(?:opus|ogg|m4a|mp4)$/i

const invalid = (reason) => new boom_1.Boom(`the sticker pack could not be read: ${reason}`, { statusCode: 400 })
const isWebp = (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP'

const findDirectoryEnd = (zip) => {
    const last = zip.length - 22
    for (let offset = last; offset >= Math.max(0, last - 0xffff); offset--) {
        if (zip.readUInt32LE(offset) === 0x06054b50 && offset + 22 + zip.readUInt16LE(offset + 20) === zip.length) {
            return offset
        }
    }
    throw invalid('it is not a ZIP file')
}

/**
 * Lists ZIP entries, checking them before anything is unpacked:
 * no ZIP64, encryption, repeated names, overlapping files, or headers
 * that contradict each other (WAWebMediaBoundedUnzip rules).
 */
const listZipEntries = (zip) => {
    const directoryEnd = findDirectoryEnd(zip)
    const count = zip.readUInt16LE(directoryEnd + 10)
    const directoryStart = zip.readUInt32LE(directoryEnd + 16)
    if (
        zip.readUInt32LE(directoryEnd + 4) !== 0 ||
        zip.readUInt16LE(directoryEnd + 8) !== count ||
        directoryStart + zip.readUInt32LE(directoryEnd + 12) !== directoryEnd
    ) {
        throw invalid('its ZIP directory is not supported')
    }
    if (count > MAX_ENTRIES) throw invalid(`it holds more than ${MAX_ENTRIES} files`)

    const entries = []
    const ranges = []
    const names = new Set()
    let unpackedBytes = 0
    let offset = directoryStart
    for (let i = 0; i < count; i++) {
        if (offset + 46 > directoryEnd) throw invalid('its ZIP headers are damaged')
        const flags = zip.readUInt16LE(offset + 8)
        const method = zip.readUInt16LE(offset + 10)
        const packedSize = zip.readUInt32LE(offset + 20)
        const size = zip.readUInt32LE(offset + 24)
        const nameLength = zip.readUInt16LE(offset + 28)
        const local = zip.readUInt32LE(offset + 42)
        const nameBytes = zip.subarray(offset + 46, offset + 46 + nameLength)
        if (
            zip.readUInt32LE(offset) !== 0x02014b50 ||
            (flags & ~0x80e) !== 0 ||
            zip.readUInt16LE(offset + 34) !== 0 ||
            (method !== 0 && method !== 8) ||
            (method === 0 && packedSize !== size) ||
            nameBytes.length !== nameLength
        ) {
            throw invalid('a file in it is not supported')
        }
        const name = nameBytes.toString(flags & 0x800 ? 'utf8' : 'latin1')
        if (names.has(name)) throw invalid('two files in it have the same name')
        names.add(name)
        unpackedBytes += size
        if (size > MAX_ENTRY_BYTES || unpackedBytes > MAX_UNPACKED_BYTES) {
            throw invalid('its files are too large')
        }
        if (local + 30 > directoryStart) throw invalid('the headers of a file in it do not match')
        const localFlags = zip.readUInt16LE(local + 6)
        const hasDescriptor = !!(localFlags & 0x08)
        const start = local + 30 + nameLength + zip.readUInt16LE(local + 28)
        const end = start + packedSize
        if (
            zip.readUInt32LE(local) !== 0x04034b50 ||
            (localFlags & ~0x08) !== (flags & ~0x08) ||
            zip.readUInt16LE(local + 8) !== method ||
            zip.readUInt16LE(local + 26) !== nameLength ||
            zip.readUInt32LE(local + 18) === 0xffffffff ||
            zip.readUInt32LE(local + 22) === 0xffffffff ||
            !zip.subarray(local + 30, local + 30 + nameLength).equals(nameBytes) ||
            (!hasDescriptor && (zip.readUInt32LE(local + 18) !== packedSize || zip.readUInt32LE(local + 22) !== size)) ||
            end > directoryStart
        ) {
            throw invalid('the headers of a file in it do not match')
        }
        let rangeEnd = end
        if (hasDescriptor) {
            const fields = end + 4 <= directoryStart && zip.readUInt32LE(end) === 0x08074b50 ? end + 4 : end
            rangeEnd = fields + 12
            if (rangeEnd > directoryStart || !zip.subarray(fields, rangeEnd).equals(zip.subarray(offset + 16, offset + 28))) {
                throw invalid('the headers of a file in it do not match')
            }
        }
        ranges.push({ start: local, end: rangeEnd })
        entries.push({ name, isDeflated: method === 8, start, end, size })
        offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32)
    }
    ranges.sort((a, b) => a.start - b.start)
    if (offset !== directoryEnd || ranges.some((range, i) => i > 0 && range.start < ranges[i - 1].end)) {
        throw invalid('its files overlap')
    }
    return entries
}

const unzip = async (zip) => {
    let entries
    try {
        entries = listZipEntries(zip)
    } catch (error) {
        throw error instanceof boom_1.Boom ? error : invalid('its ZIP headers are damaged')
    }
    const files = new Map()
    for (const { name, isDeflated, start, end, size } of entries) {
        const packed = zip.subarray(start, end)
        const data = isDeflated
            ? await inflateRaw(packed, { maxOutputLength: Math.max(size, 1) }).catch(() => { throw invalid('a file in it is damaged') })
            : Buffer.from(packed)
        if (data.length !== size) throw invalid('a file in it is damaged')
        files.set(name, data)
    }
    return files
}

/**
 * Unpacks a sticker pack you received.
 *
 * @param {Buffer} archive the downloaded file of the message
 *   (sock.downloadMediaMessage(msg, 'buffer', {}))
 * @param {object} message the stickerPackMessage of the message
 * @returns {Promise<{packId?: string, name: string, publisher: string,
 *   description?: string, cover?: Buffer, stickers: Array<{data: Buffer,
 *   mimetype: string, emojis: string[], accessibilityLabel?: string,
 *   isAnimated: boolean, isLottie: boolean}>}>}
 * @throws Boom 400 when the archive cannot be unpacked, holds no
 *   stickers, or is over a limit (60 stickers, 1 MB each, WA Web limits)
 */
const readStickerPack = async (archive, message) => {
    if (!Buffer.isBuffer(archive)) throw invalid('the archive must be a Buffer')
    if (!message || typeof message !== 'object') throw invalid('the stickerPackMessage is required')
    const listed = message.stickers || []
    const emojis = listed.reduce((total, sticker) => total + (sticker.emojis?.length || 0), 0)
    if (listed.length > MAX_STICKERS || emojis > MAX_EMOJIS) throw invalid('it has too many stickers or emojis')
    if (archive.length > MAX_ARCHIVE_BYTES) throw invalid('it is too large')

    const files = await unzip(archive)
    const cover = message.trayIconFileName ? files.get(message.trayIconFileName) : undefined

    const others = new Set(files.keys())
    for (const name of [message.trayIconFileName, ...listed.flatMap(s => [s.fileName, s.audio?.fileName])]) {
        others.delete(name || '')
    }
    const candidates = [
        ...listed,
        // files the message does not list count as stickers only when
        // they really are WebP (folders and pack sounds are not stickers)
        ...[...others]
            .filter(name => !name.endsWith('/') && !SOUND_FILE.test(name) && isWebp(files.get(name)))
            .map(fileName => ({ fileName }))
    ]
    const stickers = []
    for (const sticker of candidates) {
        const data = files.get(sticker.fileName || '')
        if (!data) continue
        stickers.push({
            data,
            mimetype: sticker.mimetype || 'image/webp',
            emojis: sticker.emojis || [],
            ...(sticker.accessibilityLabel ? { accessibilityLabel: sticker.accessibilityLabel } : {}),
            isAnimated: !!sticker.isAnimated || isAnimatedWebp(data),
            isLottie: !!sticker.isLottie
        })
    }
    if (!stickers.length) throw invalid('it has no stickers')
    stickers.splice(MAX_STICKERS)

    return {
        ...(message.stickerPackId ? { packId: message.stickerPackId } : {}),
        name: message.name || '',
        publisher: message.publisher || '',
        ...(message.packDescription ? { description: message.packDescription } : {}),
        ...(cover ? { cover } : {}),
        stickers
    }
}

module.exports = { readStickerPack }
