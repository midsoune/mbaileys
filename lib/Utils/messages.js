"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const fs_1 = require("fs")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Types_1 = require("../Types")
const WABinary_1 = require("../WABinary")
const crypto_2 = require("./crypto")
const generics_1 = require("./generics")
const group_status_1 = require("./group-status")
const messages_media_1 = require("./messages-media")
const media_inspection_1 = require("./media-inspection")
const voice_note_1 = require("./voice-note")
const newsletter_media_1 = require("./newsletter-media")
const sent_uploads_1 = require("./sent-uploads")
const interactive_messages_1 = require("./interactive-messages")
const rich_message_utils_1 = require("./rich-message-utils")
const modern_messages_1 = require("./modern-messages")
// lazy: chat-theme -> messages-media/generics -> ... -> messages (cycle)
const getChatTheme = () => require("./chat-theme")

const MIMETYPE_MAP = {
    image: 'image/jpeg',
    video: 'video/mp4',
    document: 'application/pdf',
    audio: 'audio/ogg; codecs=opus',
    sticker: 'image/webp',
    'product-catalog-image': 'image/jpeg'
}

// Fields of one message, which a later message with the same cached file must not get (#3307, #3325)
const CACHED_MESSAGE_FIELDS = [
    'caption', 'contextInfo', 'annotations', 'interactiveAnnotations', 'viewOnce',
    'ptt', 'gifPlayback', 'backgroundArgb', 'qrUrl', 'gifAttribution', 'accessibilityLabel',
    'emojis', 'isAiSticker', 'isLottie', 'premium', 'contactVcard', 'stickerSentTs'
]

// WA Web sends no thumbnail with view-once media; one would preview it before opening (#3327)
const THUMBNAIL_FIELDS = [
    'jpegThumbnail', 'thumbnailDirectPath', 'thumbnailSha256',
    'thumbnailEncSha256', 'thumbnailWidth', 'thumbnailHeight'
]

// GHSA-fx4p-8mp6-vxg4: a caller/peer-supplied base64 thumbnail must never expand
// unbounded in memory. Truncate the base64 text BEFORE decoding (and cap raw
// bytes the same way); 256KB is far above any real inline thumbnail.
const MAX_JPEG_THUMBNAIL_BYTES = 256 * 1024
const truncateThumbnail = (value) => {
    if (typeof value === 'string') {
        const maxChars = Math.ceil(MAX_JPEG_THUMBNAIL_BYTES / 3) * 4
        return Buffer.from(value.length > maxChars ? value.slice(0, maxChars) : value, 'base64')
            .subarray(0, MAX_JPEG_THUMBNAIL_BYTES)
    }
    if (value instanceof Uint8Array) {
        return Buffer.from(value.buffer, value.byteOffset, Math.min(value.byteLength, MAX_JPEG_THUMBNAIL_BYTES))
    }
    return value
}


// Media annotation in sendMessage content, not necessarily a channel: annotation: { url, title? }                      
// tap opens the link annotation: { location: { latitude, longitude, name? } } annotation: { newsletterJid, serverMessageId,…
const buildAnnotation = (annotation = {}) => {
    const { url, tapUrl, title, location, newsletterJid, serverMessageId, newsletterName, accessibilityText } = annotation
    const polygonVertices = annotation.polygonVertices ??
        [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }]
    if (!Array.isArray(polygonVertices) || polygonVertices.length < 3 ||
        polygonVertices.some(point => !Number.isFinite(point?.x) || !Number.isFinite(point?.y))) {
        throw new TypeError('annotation.polygonVertices must contain at least three finite { x, y } points')
    }
    const base = {
        polygonVertices: polygonVertices.map(({ x, y }) => ({ x, y })),
        shouldSkipConfirmation: true
    }
    const link = url ?? tapUrl
    if (link) {
        let parsed
        try { parsed = new URL(String(link)) } catch { throw new TypeError('annotation.url must be a valid URL') }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new TypeError('annotation.url must be http(s)')
        }
        // Link sticker shape (LyncxTeams/Baileys status-stickers, read 2026-12-23, implemented here): interactiveAnnotations
        // field, sticker-size default area, statusLinkType PREVIEW default, title omitted unless given, no shouldSkipConfirmation.
        const area = annotation.area ?? { x: 0.25, y: 0.4, width: 0.5, height: 0.2 }
        const vertices = annotation.polygonVertices ??
            [{ x: area.x, y: area.y }, { x: area.x + area.width, y: area.y },
             { x: area.x + area.width, y: area.y + area.height }, { x: area.x, y: area.y + area.height }]
        return {
            polygonVertices: vertices.map(({ x, y }) => ({ x: Math.round(x * 1e6) / 1e6, y: Math.round(y * 1e6) / 1e6 })),
            statusLinkType: annotation.statusLinkType ??
                WAProto_1.proto.InteractiveAnnotation.StatusLinkType.RASTERIZED_LINK_PREVIEW,
            ...(annotation.embeddedAction ? { embeddedAction: true } : {}),
            tapAction: { tapUrl: parsed.href, ...(title ? { title: String(title) } : {}) }
        }
    }
    if (location) {
        const latitude = location.latitude ?? location.degreesLatitude
        const longitude = location.longitude ?? location.degreesLongitude
        if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
            !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
            throw new TypeError('annotation.location requires valid latitude/longitude')
        }
        return {
            ...base,
            location: {
                degreesLatitude: latitude,
                degreesLongitude: longitude,
                ...(location.name ? { name: String(location.name) } : {})
            }
        }
    }
    if (newsletterJid || serverMessageId !== undefined || newsletterName) {
        if (typeof newsletterJid !== 'string' || !newsletterJid.endsWith('@newsletter')) {
            throw new TypeError('annotation.newsletterJid must be a newsletter JID')
        }
        if (!/^\d+$/.test(String(serverMessageId ?? ''))) {
            throw new TypeError('annotation.serverMessageId must be a non-negative integer')
        }
        if (!Number.isSafeInteger(Number(serverMessageId))) {
            throw new TypeError('annotation.serverMessageId is outside the supported range')
        }
        if (typeof newsletterName !== 'string' || !newsletterName.trim()) {
            throw new TypeError('annotation.newsletterName is required')
        }
        return {
            ...base,
            newsletter: {
                newsletterJid,
                serverMessageId: Number(serverMessageId),
                newsletterName: newsletterName.trim(),
                contentType: WAProto_1.proto.ContextInfo.ForwardedNewsletterMessageInfo.ContentType.UPDATE,
                ...(accessibilityText ? { accessibilityText: String(accessibilityText) } : {})
            }
        }
    }
    if (accessibilityText) return base
    throw new TypeError('annotation requires url, location, newsletterJid, or accessibilityText')
}

// Caller thumbnail wins; otherwise fetch the preview picture. A group/newsletter
// without a picture (or one we may not see) must not fail the whole invite (#3314)
const inviteThumbnail = async (invite, options) => {
    if (invite.jpegThumbnail) {
        return truncateThumbnail(invite.jpegThumbnail)
    }
    if (!options.getProfilePicUrl) {
        return undefined
    }
    try {
        const pfpUrl = await options.getProfilePicUrl(invite.jid, 'preview')
        if (!pfpUrl) {
            return undefined
        }
        const { thumbnail } = await messages_media_1.generateThumbnail(pfpUrl, 'image')
        return thumbnail
    }
    catch (err) {
        options.logger?.warn({ err, jid: invite.jid }, 'failed to fetch invite thumbnail')
        return undefined
    }
}


// WhatsApp links a pack sticker to its sound through the WebP EXIF (tag 0x5741):
// sound-sha256 is the base64 sha256 of the .opus/.m4a inside the pack ZIP
// (WhatsApp/stickers sound spec; alkhrzmy/wa-sound-sticker, read 2026-12-29).
const injectStickerSoundExif = (webp, meta) => {
    const chunks = []
    for (let off = 12; off + 8 <= webp.length;) {
        const fourcc = webp.toString('ascii', off, off + 4)
        const size = webp.readUInt32LE(off + 4)
        if (off + 8 + size > webp.length) throw new boom_1.Boom('stickerPack sticker is a truncated WebP', { statusCode: 400 })
        chunks.push({ fourcc, data: webp.subarray(off + 8, off + 8 + size) })
        off += 8 + size + (size & 1)
    }
    const chunk = (fourcc, data) => {
        const out = Buffer.alloc(8 + data.length + (data.length & 1))
        out.write(fourcc, 0, 4, 'ascii'); out.writeUInt32LE(data.length, 4); data.copy(out, 8)
        return out
    }
    const json = Buffer.from(JSON.stringify(meta), 'utf8')
    const header = Buffer.alloc(26)
    header[0] = 0x4d; header[1] = 0x4d; header.writeUInt16BE(0x002a, 2)
    header.writeUInt32BE(8, 4); header.writeUInt16BE(1, 8)
    header.writeUInt16BE(0x5741, 10); header.writeUInt16BE(7, 12)
    header.writeUInt32BE(json.length, 14); header.writeUInt32BE(26, 18)
    const exif = chunk('EXIF', Buffer.concat([header, json]))
    const vp8x = chunks.find(c => c.fourcc === 'VP8X')
    const animated = chunks.some(c => c.fourcc === 'ANIM') && chunks.some(c => c.fourcc === 'ANMF')
    let body
    if (vp8x) {
        const flags = Buffer.from(vp8x.data); flags[0] |= 0x08
        body = Buffer.concat(chunks.filter(c => c.fourcc !== 'EXIF').map(c => chunk(c.fourcc, c.fourcc === 'VP8X' ? flags : c.data)).concat(exif))
    } else {
        // simple VP8/VP8L: wrap in VP8X (EXIF flag) with canvas size from the bitstream
        let width = 512, height = 512
        const vp8l = chunks.find(c => c.fourcc === 'VP8L')
        const vp8 = chunks.find(c => c.fourcc === 'VP8 ')
        if (vp8l && vp8l.data[0] === 0x2f) {
            const bits = vp8l.data.readUInt32LE(1)
            width = (bits & 0x3fff) + 1; height = ((bits >> 14) & 0x3fff) + 1
        } else if (vp8 && vp8.data.length >= 10) {
            width = vp8.data.readUInt16LE(6) & 0x3fff; height = vp8.data.readUInt16LE(8) & 0x3fff
        }
        const x = Buffer.alloc(10)
        x[0] = 0x08 | (vp8l ? 0x10 : 0)
        x.writeUIntLE(width - 1, 4, 3); x.writeUIntLE(height - 1, 7, 3)
        body = Buffer.concat([chunk('VP8X', x), ...chunks.filter(c => c.fourcc !== 'EXIF').map(c => chunk(c.fourcc, c.data)), exif])
    }
    const riff = Buffer.alloc(12)
    riff.write('RIFF', 0, 4, 'ascii'); riff.writeUInt32LE(4 + body.length, 4); riff.write('WEBP', 8, 4, 'ascii')
    return Buffer.concat([riff, body])
}

const MessageTypeProto = {
    'image': Types_1.WAProto.Message.ImageMessage,
    'video': Types_1.WAProto.Message.VideoMessage,
    'audio': Types_1.WAProto.Message.AudioMessage,
    'sticker': Types_1.WAProto.Message.StickerMessage,
    'document': Types_1.WAProto.Message.DocumentMessage,
}

const MESSAGE_PROTO_KEYS = new Set(
    Object.keys(WAProto_1.proto.Message.prototype).filter(
        key => !key.startsWith('_') && typeof WAProto_1.proto.Message.prototype[key] !== 'function'
    )
)

const hasNonNullishProperty = (object, property) =>
    Object.prototype.hasOwnProperty.call(object, property) && object[property] != null

const RAW_MODE_HELPER_KEYS = new Set([
    'raw', 'text', 'linkPreview', 'mentions', 'mentionAll', 'contextInfo', 'buttons',
    'interactiveButtons', 'nativeFlow', 'optionText', 'optionTitle', 'offerText', 'offerCode', 'offerUrl',
    'offerExpiration', 'title', 'subtitle', 'footer', 'hasMediaAttachment', 'sections', 'buttonText', 'listType',
    'cards', 'contacts', 'location', 'react', 'delete', 'forward', 'force', 'disappearingMessagesInChat',
    'groupInvite', 'adminInvite', 'pin', 'keep', 'call', 'event', 'payment', 'paymentInvite', 'poll', 'photoPoll', 'pollResult',
    'order', 'product', 'businessOwnerJid', 'stickerPack', 'sharePhoneNumber', 'requestPhoneNumber', 'album',
    'groupStatus', 'closeFriends', 'statusAudience', 'ephemeral', 'edit', 'viewOnce', 'viewOnceV2', 'viewOnceV2Extension',
    'viewOnceExt', 'spoiler', 'isLottie', 'secureMetaServiceLabel', 'code', 'links', 'table', 'richResponse',
    'html', 'source', 'trusted_sources', 'typename', 'headerText', 'botJid',
    'productList', 'thumbnail', 'audioFooter', 'caption', 'shop', 'shopSurface', 'collection', 'bizJid', 'id',
    'ptv', 'image', 'video', 'audio', 'sticker', 'document', 'mimetype', 'jpegThumbnail', 'gifPlayback', 'fileName',
    'seconds'
])

// #3579 (original): raw protobuf send with `upload` inside the proto. The fork's { raw: true, ...proto }
// keeps working, and the original's { raw: { ...proto } } envelope is accepted too. An `upload` on an
// image/video/ptv/audio/document/sticker message at any depth is uploaded through prepareWAMessageMedia
// and the prepared fields (url, directPath, mediaKey, hashes, size, thumbnail, length) replace the old
// file fields; every other field the caller set wins. `jpegThumbnail: { upload }` makes the thumbnail
// from an image (a document also gets its larger preview, except in channels).
const RAW_MEDIA_MESSAGE_KEYS = {
    imageMessage: 'image',
    videoMessage: 'video',
    ptvMessage: 'video',
    audioMessage: 'audio',
    documentMessage: 'document',
    stickerMessage: 'sticker'
}
const RAW_VIEW_ONCE_WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'])
// These identify a particular upload, even when replacing a file in a received message.
const RAW_FILE_FIELDS = new Set([
    'url', 'directPath', 'mediaKey', 'mediaKeyTimestamp', 'fileSha256', 'fileEncSha256', 'fileLength',
    'thumbnailDirectPath', 'thumbnailSha256', 'thumbnailEncSha256', 'thumbnailWidth', 'thumbnailHeight',
    'midQualityFileSha256', 'midQualityFileEncSha256', 'staticUrl', 'metadataUrl', 'dashManifestUrl',
    'processedVideos', 'streamingSidecar', 'firstFrameSidecar', 'firstFrameLength', 'scansSidecar',
    'scanLengths', 'firstScanSidecar', 'firstScanLength'
])
const RAW_PREPARATION_FIELDS = [
    'mimetype', 'ptt', 'seconds', 'waveform', 'gifPlayback', 'viewOnce', 'isAnimated', 'fileName',
    'jpegThumbnail', 'height', 'width'
]
// The media of an interactive header share a oneof, so receivers keep only the last one.
const RAW_HEADER_MEDIA_KEYS = ['documentMessage', 'imageMessage', 'videoMessage', 'locationMessage', 'productMessage']

const isRawUpload = (value) => Buffer.isBuffer(value) ||
    (!!value && typeof value === 'object' && !Array.isArray(value) &&
        ((typeof value.url === 'string' && !!value.url) || value.url instanceof URL ||
            (typeof value.path === 'string' && !!value.path) ||
            (!!value.stream && typeof value.stream.pipe === 'function')))

const buildRawMessageContent = async (message, options = {}) => {
    let rawPayload
    if (message.raw === true) {
        rawPayload = { ...message }
        delete rawPayload.raw
    }
    else {
        const extraKeys = Object.keys(message).filter(key => key !== 'raw')
        if (extraKeys.length) {
            throw new boom_1.Boom('Raw mode does not support helper fields: ' + extraKeys.join(', '), { statusCode: 400 })
        }
        rawPayload = message.raw
        if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
            throw new boom_1.Boom('raw must be true or a proto message object', { statusCode: 400 })
        }
    }

    const helperKeys = Object.keys(rawPayload).filter(
        key => RAW_MODE_HELPER_KEYS.has(key) && !MESSAGE_PROTO_KEYS.has(key)
    )
    if (helperKeys.length) {
        throw new boom_1.Boom('Raw mode does not support helper fields: ' + helperKeys.join(', '), { statusCode: 400 })
    }

    const invalidKeys = Object.keys(rawPayload).filter(key => !MESSAGE_PROTO_KEYS.has(key))
    if (invalidKeys.length) {
        throw new boom_1.Boom('Raw mode payload contains unsupported top-level keys: ' + invalidKeys.join(', '), { statusCode: 400 })
    }

    if (!Object.keys(rawPayload).length) {
        throw new boom_1.Boom('Raw mode payload must include at least one proto message key', { statusCode: 400 })
    }

    // The object the caller passed is never changed: work on a deep copy (bytes, streams and
    // upload values themselves are shared, they are only read).
    const clone = (value) => {
        if (Array.isArray(value)) {
            return value.map(clone)
        }
        if (!value || typeof value !== 'object' || value instanceof Uint8Array ||
            value instanceof URL || typeof value.pipe === 'function') {
            return value
        }
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)]))
    }
    const root = clone(rawPayload)

    // Collect and validate every upload before the first one runs, so a bad field
    // never leaves earlier files uploaded for a message that then throws.
    const jobs = []
    const collect = (node, key, path, viewOnce, parent) => {
        if (Array.isArray(node)) {
            node.forEach((item, index) => collect(item, key, path + '[' + index + ']', viewOnce, node))
            return
        }
        if (!node || typeof node !== 'object' || node instanceof Uint8Array) {
            return
        }
        const wrapped = viewOnce || RAW_VIEW_ONCE_WRAPPERS.has(key)
        if (key === 'header') {
            const media = RAW_HEADER_MEDIA_KEYS.filter(name => node[name] != null)
            const thumbnailUpload = node.jpegThumbnail && typeof node.jpegThumbnail === 'object' &&
                'upload' in node.jpegThumbnail
            const kinds = thumbnailUpload ? [...media, 'jpegThumbnail'] : media
            if (kinds.length > 1) {
                throw new boom_1.Boom(
                    'A header can carry only one kind of media, not ' + kinds.join(' and ') + ': ' + path,
                    { statusCode: 400 })
            }
            // WA Web ignores header media without it (WAWebParseInteractiveMessageProto);
            // a thumbnail alone does not count.
            if (media.length && node.hasMediaAttachment === undefined) {
                node.hasMediaAttachment = true
            }
        }
        const type = RAW_MEDIA_MESSAGE_KEYS[key]
        const once = wrapped || node.viewOnce === true
        if ('upload' in node) {
            if (!type) {
                throw new boom_1.Boom('upload is only for media messages: ' + path + '.upload', { statusCode: 400 })
            }
            if (node.upload !== undefined && !isRawUpload(node.upload)) {
                throw new boom_1.Boom(
                    'upload must be a Buffer, { url }, { path } or { stream }: ' + path + '.upload',
                    { statusCode: 400 })
            }
            if (node.upload !== undefined) {
                jobs.push({ kind: 'media', node, key, type, once, parent, depth: path.split('.').length })
            }
        }
        const thumbnail = node.jpegThumbnail
        if (thumbnail && typeof thumbnail === 'object' && !ArrayBuffer.isView(thumbnail) && 'upload' in thumbnail) {
            const extra = Object.keys(thumbnail).filter(name => name !== 'upload')
            if (extra.length) {
                throw new boom_1.Boom('Unknown raw message field: ' + path + '.jpegThumbnail.' + extra[0], { statusCode: 400 })
            }
            if (thumbnail.upload !== undefined && !isRawUpload(thumbnail.upload)) {
                throw new boom_1.Boom(
                    'upload must be a Buffer, { url }, { path } or { stream }: ' + path + '.jpegThumbnail.upload',
                    { statusCode: 400 })
            }
            // A document with its own upload takes the image as its preview instead (handled in the
            // media job); view-once media never gets a thumbnail.
            const documentPreview = type === 'document' && node.upload !== undefined
            if (thumbnail.upload !== undefined && !documentPreview && !once) {
                jobs.push({ kind: 'thumbnail', node, upload: thumbnail.upload, depth: path.split('.').length })
            }
            else if (once) {
                delete node.jpegThumbnail
            }
        }
        for (const [childKey, child] of Object.entries(node)) {
            if (childKey === 'upload' || childKey === 'jpegThumbnail') {
                continue
            }
            collect(child, childKey, path ? path + '.' + childKey : childKey, wrapped, node)
        }
    }
    collect(root, '', '', false, null)

    if (jobs.length && typeof options.upload !== 'function') {
        throw new boom_1.Boom('raw upload needs an upload function: send through sendMessage, or pass options.upload to generateWAMessageContent', { statusCode: 400 })
    }

    const makeThumbnail = async (upload) => {
        const input = Buffer.isBuffer(upload) ? upload
            : upload.path ? { path: upload.path }
            : upload.stream ? upload.stream
            : upload.url
        const { buffer } = await messages_media_1.extractImageThumb(input, 32, options.options || {})
        return buffer
    }

    // Deepest first, so nested media (a sticker's sound) is ready before its parent is
    // prepared; a thumbnail before the media message that carries it.
    jobs.sort((a, b) => b.depth - a.depth || (a.kind === b.kind ? 0 : a.kind === 'thumbnail' ? -1 : 1))
    for (const job of jobs) {
        if (job.kind === 'thumbnail') {
            try {
                job.node.jpegThumbnail = await makeThumbnail(job.upload)
            }
            catch (error) {
                // Sent without a thumbnail rather than not sent at all.
                options.logger?.warn({ err: error }, 'raw jpegThumbnail upload failed, sending without a thumbnail')
                delete job.node.jpegThumbnail
            }
            continue
        }
        const { node, key, type, once } = job
        const fields = Object.fromEntries(
            Object.entries(node).filter(([name]) => name !== 'upload' && !RAW_FILE_FIELDS.has(name)))
        if (once) {
            // A thumbnail would show the media before it is opened, and the wrapper
            // wins over a flag that says otherwise.
            for (const field of THUMBNAIL_FIELDS) {
                delete fields[field]
            }
            delete fields.viewOnce
        }
        const preparation = {}
        for (const field of RAW_PREPARATION_FIELDS) {
            if (fields[field] !== undefined) {
                preparation[field] = fields[field]
            }
        }
        // The image size is read while making the thumbnail; the caller's thumbnail is restored after.
        if (type === 'image' && (!fields.width || !fields.height)) {
            delete preparation.jpegThumbnail
        }
        if (once) {
            preparation.viewOnce = true
        }
        let previewImage
        if (type === 'document' && fields.jpegThumbnail && typeof fields.jpegThumbnail === 'object' &&
            'upload' in fields.jpegThumbnail) {
            previewImage = fields.jpegThumbnail.upload
            delete preparation.jpegThumbnail
            delete fields.jpegThumbnail
        }
        const prepared = await prepareWAMessageMedia({
            ...preparation,
            [type]: node.upload,
            ...(key === 'ptvMessage' ? { ptv: true } : {}),
            ...(previewImage !== undefined ? { previewImage } : {})
        }, options)
        const payload = key === 'ptvMessage' ? prepared.ptvMessage : prepared[type + 'Message']
        if (!payload) {
            throw new boom_1.Boom('No media returned for raw upload', { statusCode: 502 })
        }
        // A channel upload handle belongs to the prepared object, so it is kept and
        // the caller's fields are laid over it.
        job.parent[key] = Object.assign(payload, fields)
    }

    return Types_1.WAProto.Message.fromObject(root)
}

// Uses a regex to test whether the string contains a URL, and returns the URL if it does.
const extractUrlFromText = (text) => text.match(Defaults_1.URL_REGEX)?.[0]

const generateLinkPreviewIfRequired = async (text, getUrlInfo, logger) => {
    const url = extractUrlFromText(text)

    if (!!getUrlInfo && url) {
        try {
            const urlInfo = await getUrlInfo(url)
            return urlInfo
        }

        catch (error) {
            logger?.warn({ trace: error.stack }, 'url generation failed')
        }
    }
}

const assertColor = async (color) => {
    if (typeof color === 'number') {
        if (!Number.isFinite(color)) throw new boom_1.Boom('color must be finite', { statusCode: 400 })
        return color >>> 0
    }
    if (typeof color !== 'string') throw new boom_1.Boom('color must be a number or hex string', { statusCode: 400 })
    let hex = color.trim().replace(/^#/, '').replace(/^0x/i, '')
    if (!/^[0-9a-f]{1,8}$/i.test(hex)) throw new boom_1.Boom('invalid hex color', { statusCode: 400 })
    if (hex.length <= 6) hex = 'FF' + hex.padStart(6, '0')
    return parseInt(hex, 16) >>> 0
}

// Each message gets bytes of its own, so an app that changes them in one doesn't change a remembered upload (#3484)
const copyBytes = (fields) => Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [
        name,
        ArrayBuffer.isView(value) ? Buffer.from(value) : value
    ])
)

// A larger Buffer is encrypted in slices, so that it blocks nothing else; hashing it at once would
const MAX_HASHED_AT_ONCE = 1024 * 1024

const prepareWAMessageMedia = async (message, options) => {
    const logger = options.logger
    let mediaType

    for (const key of Defaults_1.MEDIA_KEYS) {
        if (key in message) {
            mediaType = key
        }
    }

    if (!mediaType) {
        throw new boom_1.Boom('Invalid media type', { statusCode: 400 });
    }

    const uploadData = {
        ...message,
        media: message[mediaType]
    }

    delete uploadData[mediaType]

    const isViewOnce = !!(uploadData.viewOnce || uploadData.viewOnceV2 ||
        uploadData.viewOnceV2Extension || uploadData.viewOnceExt)
    const callerThumbnail = typeof uploadData.jpegThumbnail !== 'undefined'
    if (callerThumbnail) {
        uploadData.jpegThumbnail = truncateThumbnail(uploadData.jpegThumbnail)
    }
    if (isViewOnce) {
        for (const field of THUMBNAIL_FIELDS) {
            delete uploadData[field]
        }
    }
    if (mediaType === 'video' && uploadData.gifPlayback && typeof uploadData.gifAttribution === 'undefined') {
        uploadData.gifAttribution = Types_1.WAProto.Message.VideoMessage.Attribution.NONE
    }
    // set before the cache is read: the timestamp belongs to this send, not to the uploaded file
    if (mediaType === 'sticker') {
        uploadData.stickerSentTs = Date.now()
    }

    const isNewsletter = !!options.jid && WABinary_1.isJidNewsletter(options.jid) || options.newsletter === true;

    // #3396: convertAudio (voice notes) and previewImage (documents) are
    // send-time helpers, never proto fields.
    const convertAudio = uploadData.convertAudio === true
    const previewImage = uploadData.previewImage
    delete uploadData.convertAudio
    delete uploadData.previewImage
    if (convertAudio && !(mediaType === 'audio' && uploadData.ptt === true)) {
        throw new boom_1.Boom('convertAudio requires a voice note: { audio, ptt: true, convertAudio: true }', { statusCode: 400 })
    }
    if (previewImage !== undefined && mediaType !== 'document') {
        throw new boom_1.Boom('previewImage is only for documents: { document, previewImage }', { statusCode: 400 })
    }
    if (convertAudio) {
        // Any format in, WhatsApp phone voice note out. Already-correct audio is sent as-is; single-frame Ogg Opus is repacked
        // in JS; anything else needs the system ffmpeg. Failure throws: a voice note that may not play is never sent silently.
        const source = await messages_media_1.toBuffer(
            (await messages_media_1.getStream(uploadData.media, options.options)).stream,
            128 * 1024 * 1024)
        uploadData.media = await voice_note_1.convertToVoiceNote(source, {
            signal: options.options?.signal,
            timeoutMs: options.convertAudioTimeoutMs
        })
        uploadData.mimetype = MIMETYPE_MAP.audio
    }

    // Document preview (#3396): inline jpegThumbnail (<=1300 bytes) plus, outside channels, a sharp <=480px preview uploaded
    // encrypted with the document's media key. Needs optional sharp or jimp. A preview failure never fails the document itself.
    const makeDocumentPreview = async (mediaKey) => {
        if (previewImage === undefined) return {}
        const build = async () => {
            const source = await messages_media_1.toBuffer(
                (await messages_media_1.getStream(previewImage, options.options)).stream,
                16 * 1024 * 1024)
            let sharp
            try { sharp = require('sharp') } catch { sharp = undefined }
            let preview
            let width
            let height
            if (sharp) {
                const out = await sharp(source, { limitInputPixels: 100 * 1000 * 1000 })
                    .rotate()
                    .resize({ width: 480, height: 480, fit: 'inside', withoutEnlargement: true })
                    .jpeg({ quality: 50 })
                    .toBuffer({ resolveWithObject: true })
                preview = out.data
                width = out.info.width
                height = out.info.height
            } else {
                const thumb = await messages_media_1.extractImageThumb(source, 480)
                preview = thumb.buffer
                const scale = Math.min(1, 480 / Math.max(thumb.original?.width || 480, thumb.original?.height || 480))
                width = Math.round((thumb.original?.width || 480) * scale) || undefined
                height = Math.round((thumb.original?.height || 480) * scale) || undefined
            }
            const fields = {}
            if (typeof uploadData.jpegThumbnail === 'undefined') {
                for (const edge of [64, 48, 32, 16, 8]) {
                    const { buffer } = await messages_media_1.extractImageThumb(preview, edge)
                    if (buffer.length <= 1300) {
                        fields.jpegThumbnail = buffer
                        break
                    }
                }
            }
            if (!mediaKey) return fields
            const thumbUpload = await messages_media_1.encryptedStream(preview, 'thumbnail-document', {
                logger,
                opts: { ...(options.options || {}), mediaKey }
            })
            try {
                const result = await options.upload(thumbUpload.encFilePath, {
                    fileEncSha256B64: thumbUpload.fileEncSha256.toString('base64'),
                    mediaType: 'thumbnail-document',
                    timeoutMs: options.mediaUploadTimeoutMs
                })
                if (!result?.directPath) throw new Error('document preview upload returned no directPath')
                fields.thumbnailDirectPath = result.directPath
                fields.thumbnailSha256 = thumbUpload.fileSha256
                fields.thumbnailEncSha256 = thumbUpload.fileEncSha256
                if (width) fields.thumbnailWidth = width
                if (height) fields.thumbnailHeight = height
            } finally {
                await fs_1.promises.unlink(thumbUpload.encFilePath).catch(() => {})
            }
            return fields
        }
        try {
            return await Promise.race([
                build(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('document preview timed out')), 30000).unref?.())
            ])
        } catch (error) {
            logger?.warn({ err: error }, 'failed to prepare document preview, sending document without it')
            return {}
        }
    }

    // check if cacheable + generate cache key The protobuf cache holds encrypted chat media and cannot carry a newsletter
    // upload handle.
    const mediaCacheTtlMs = options.mediaCacheTtlMs ?? 12 * 60 * 60 * 1000
    const cacheableKey = (() => {
        if (isNewsletter || previewImage !== undefined || !options.mediaCache ||
            typeof uploadData.media !== 'object' || !uploadData.media ||
            (!uploadData.media.url && !uploadData.media.path)) {
            return false
        }
        // F4: a local path in { url } must not reach even the cache
        // (a hit would send the file without the allowLocalFiles gate)
        const urlStr = (uploadData.media.path ?? uploadData.media.url).toString()
        const isLocal = !/^https?:\/\//i.test(urlStr) && !urlStr.startsWith('data:')
        if (isLocal && !uploadData.media.path && options.options?.allowLocalFiles !== true) {
            return false
        }
        let fileStamp = ''
        if (isLocal) {
            try {
                const stat = fs_1.statSync(urlStr)
                fileStamp = `:${stat.size}:${Math.floor(stat.mtimeMs)}`
            }
            catch { }
        }
        const variant = [mediaType, urlStr + fileStamp, uploadData.ptv ? 'ptv' : '', uploadData.gifPlayback ? 'gif' : '', isViewOnce ? 'viewonce' : '', uploadData.mimetype || ''].join(':')
        const digest = crypto_1.createHash('sha256').update(variant).digest('hex')
        const window = mediaCacheTtlMs > 0 ? Math.floor(Date.now() / mediaCacheTtlMs) : 0
        return `media:v2:${mediaType}:${digest}:${window}`
    })()

    if (mediaType === 'document' && !uploadData.fileName) {
        uploadData.fileName = 'file'
    }

    // a mimetype read from the file replaces the default, never one the caller set
    const callerMimetype = uploadData.mimetype
    if (!uploadData.mimetype) {
        uploadData.mimetype = MIMETYPE_MAP[mediaType]
    }

    // animated-sticker detection: Buffer inline, url/stream from the saved original
    let requiresAnimationDetection = mediaType === 'sticker' && typeof uploadData.isAnimated === 'undefined'
    if (requiresAnimationDetection && Buffer.isBuffer(uploadData.media)) {
        uploadData.isAnimated = messages_media_1.isAnimatedWebp(uploadData.media)
        requiresAnimationDetection = false
    }

    if (cacheableKey) {
        let mediaBuff
        try {
            mediaBuff = await options.mediaCache.get(cacheableKey)
        }
        catch (error) {
            logger?.warn({ err: error }, 'media cache get failed, uploading fresh')
        }
        if (mediaBuff) {
            try {
                const obj = Types_1.WAProto.Message.decode(mediaBuff)
                // a video note is cached as ptvMessage, a plain video as videoMessage
                const cached = obj.ptvMessage ?? obj[`${mediaType}Message`]
                if (!cached) throw new Error('cached media has unexpected shape')
                const timestamp = Number(cached.mediaKeyTimestamp)
                const ageMs = Date.now() - timestamp * 1000
                if (!cached.directPath || !(timestamp > 0) || ageMs < 0 || (mediaCacheTtlMs > 0 && ageMs > mediaCacheTtlMs)) {
                    logger?.debug('media cache entry expired, uploading fresh')
                }
                else {
                    logger?.debug({ cacheableKey }, 'got media cache hit')
                    // these belong to the message that uploaded the file, not to the file
                    for (const field of CACHED_MESSAGE_FIELDS) {
                        delete cached[field]
                    }
                    if (isViewOnce) {
                        for (const field of THUMBNAIL_FIELDS) {
                            delete cached[field]
                        }
                    }
                    // keep the uploaded payload from cache, but caller fields (fileName, caption, dimensions...) win when provided;
                    // previously the cached fileName silently overrode them
                    const overlay = {}
                    for (const [field, value] of Object.entries(uploadData)) {
                        if (value !== undefined && field !== 'media' && field !== 'ptv') overlay[field] = value
                    }
                    // defaults we filled in are not caller fields: keep the cached
                    // detected mimetype / real fileName instead of overwriting them
                    if (!callerMimetype) delete overlay.mimetype
                    if (mediaType === 'document' && typeof message.fileName === 'undefined') delete overlay.fileName
                    if (mediaType === 'audio' && uploadData.ptt && options.backgroundColor) {
                        overlay.backgroundArgb = await assertColor(options.backgroundColor)
                    }
                    Object.assign(cached, overlay, { media: undefined })
                    if (mediaType === 'video') {
                        delete obj.videoMessage
                        delete obj.ptvMessage
                        obj[uploadData.ptv ? 'ptvMessage' : 'videoMessage'] = cached
                    }
                    return obj
                }
            }
            catch (error) {
                logger?.warn({ err: error }, 'media cache entry unusable, uploading fresh')
            }
        }
    }

    const requiresDurationComputation = mediaType === 'audio' && typeof uploadData.seconds === 'undefined'
    const requiresVideoMetadata = mediaType === 'video' &&
        (typeof uploadData.seconds === 'undefined' || typeof uploadData.width === 'undefined' || typeof uploadData.height === 'undefined')
    // Skip thumbnail compression for HD mode - generate higher quality thumbnail
    const isHDMode = 'hd' in uploadData && uploadData.hd === true
    // a view-once thumbnail is dropped, so generating one is only worth it for image dimensions
    const requiresThumbnailComputation = isViewOnce
        ? mediaType === 'image' && (typeof uploadData.width === 'undefined' || typeof uploadData.height === 'undefined')
        : (mediaType === 'image' || mediaType === 'video') && !callerThumbnail
    const requiresWaveformProcessing = mediaType === 'audio' && uploadData.ptt === true && typeof uploadData.waveform === 'undefined'
    const requiresAudioBackground = options.backgroundColor && mediaType === 'audio' && uploadData.ptt === true
    // with music-metadata installed, audio & video are read to find their type, duration & playability (#3231)
    const requiresMediaInspection = (mediaType === 'audio' || mediaType === 'video') && !!(await media_inspection_1.loadMusicMetadata())
    // Reads what the receiving client needs to render the media and the caller left out (#3484)
    const readMediaDetails = async (filePath) => {
        const details = {}
        let inspection
        try {
            if (requiresMediaInspection) {
                inspection = await media_inspection_1.inspectMedia(filePath, mediaType, {
                    ptt: uploadData.ptt,
                    mimetype: callerMimetype,
                    duration: typeof uploadData.seconds === 'undefined',
                    logger
                }).catch(error => {
                    logger?.debug({ error }, 'could not inspect the media')
                    return undefined
                })
                if (inspection) {
                    details.inspectionMimetype = inspection.mimetype
                    details.inspectionSeconds = inspection.seconds
                    if (inspection.width && inspection.height) {
                        details.inspectionSize = { width: inspection.width, height: inspection.height }
                    }
                    if (inspection.problems.length) {
                        logger?.warn(
                            { problems: inspection.problems, mimetype: uploadData.mimetype, ptt: uploadData.ptt },
                            `this ${mediaType} may not play on the recipient's phone`
                        )
                    }
                    logger?.debug({ inspection }, 'inspected media')
                }
            }
            if (requiresThumbnailComputation) {
                const { thumbnail, originalImageDimensions } = await messages_media_1.generateThumbnail(
                    filePath,
                    mediaType,
                    {
                        ...options,
                        // Pass HD mode flag for higher quality thumbnail
                        hdMode: isHDMode
                    }
                )
                details.thumbnail = thumbnail
                details.imageSize = originalImageDimensions
                logger?.debug(isHDMode ? 'generated HD thumbnail' : 'generated thumbnail')
            }
            if (requiresDurationComputation && typeof uploadData.seconds === 'undefined' && !details.inspectionSeconds) {
                details.durationSeconds = await messages_media_1.getAudioDuration(filePath)
                logger?.debug('computed audio duration')
            }
            // the built-in MP4 reader also turns the size of a mirrored quarter turn, which music-metadata reports unturned
            const isVideoMetadataMissing =
                (typeof uploadData.seconds === 'undefined' && !details.inspectionSeconds) ||
                (typeof uploadData.width === 'undefined' && !details.imageSize?.width) ||
                (typeof uploadData.height === 'undefined' && !details.imageSize?.height)
            if (requiresVideoMetadata && isVideoMetadataMissing) {
                details.video = await messages_media_1.getVideoMetadata(filePath)
                if (details.video) {
                    logger?.debug('computed video metadata')
                }
            }
            if (requiresAnimationDetection) {
                details.isAnimated = await messages_media_1.isAnimatedWebpFile(filePath)
                logger?.debug('detected sticker animation')
            }
            if (requiresWaveformProcessing) {
                details.waveform = await messages_media_1.getAudioWaveform(filePath, logger)
                logger?.debug('processed waveform')
            }
            if (requiresAudioBackground) {
                details.backgroundArgb = await assertColor(options.backgroundColor)
                logger?.debug('computed backgroundColor audio status')
            }
        }
        catch (error) {
            logger?.warn({ trace: error.stack }, 'failed to obtain extra info')
        }
        return details
    }

    // Fills in the details, where the caller gave nothing
    const addMediaDetails = (details) => {
        // a voice note keeps the Ogg Opus label it always had; a different file only gets a warning
        if (!callerMimetype && !uploadData.ptt && details.inspectionMimetype) {
            uploadData.mimetype = details.inspectionMimetype
        }
        if (typeof uploadData.seconds === 'undefined' && details.inspectionSeconds) {
            uploadData.seconds = details.inspectionSeconds
        }
        if (requiresThumbnailComputation && !isViewOnce) {
            uploadData.jpegThumbnail = details.thumbnail
        }
        if (details.imageSize) {
            uploadData.width ??= details.imageSize.width
            uploadData.height ??= details.imageSize.height
            logger?.debug('set dimensions')
        }
        if (requiresDurationComputation && typeof uploadData.seconds === 'undefined') {
            uploadData.seconds = details.durationSeconds
        }
        if (details.video) {
            uploadData.seconds ??= details.video.seconds
            // never mix caller dimensions with file dimensions
            if (typeof uploadData.width === 'undefined' && typeof uploadData.height === 'undefined') {
                uploadData.width = details.video.width
                uploadData.height = details.video.height
            }
        }
        // a size music-metadata read where the MP4 reader has none, e.g. for WebM
        if (
            typeof uploadData.width === 'undefined' &&
            typeof uploadData.height === 'undefined' &&
            details.inspectionSize
        ) {
            uploadData.width = details.inspectionSize.width
            uploadData.height = details.inspectionSize.height
        }
        if (requiresAnimationDetection) {
            uploadData.isAnimated = details.isAnimated
        }
        if (requiresWaveformProcessing) {
            uploadData.waveform = details.waveform
        }
        if (requiresAudioBackground) {
            uploadData.backgroundArgb = details.backgroundArgb
        }
    }

    if (isNewsletter) {
        logger?.info('Preparing raw media for newsletter')
        const { filePath, fileSha256, fileLength } = await messages_media_1.getRawMediaUploadData(uploadData.media, options.mediaTypeOverride || mediaType, logger, options.options)

        let uploadType = mediaType

        if (mediaType === 'video') {
            uploadType = uploadData.ptv ? 'ptv' : uploadData.gifPlayback ? 'gif' : 'video'
        } else if (mediaType === 'audio' && uploadData.ptt) {
            uploadType = 'ptt'
        }

        // channel media is sent unencrypted, so the uploaded file is the original
        const details = readMediaDetails(filePath)

        let upload

        try {
            upload = await options.upload(filePath, {
                fileEncSha256B64: fileSha256.toString('base64'),
                mediaType: uploadType,
                newsletter: true,
                timeoutMs: options.mediaUploadTimeoutMs
            })
        } finally {
            // readMediaDetails never rejects; let it finish reading the file before it is removed
            addMediaDetails(await details)
            await fs_1.promises.unlink(filePath).catch(err => logger?.warn({ err }, 'failed to remove temporary newsletter media'))
        }

        const { mediaUrl, directPath, handle, thumbnailDirectPath, thumbnailSha256 } = upload

        const obj = Types_1.WAProto.Message.fromObject({
            // todo: add more support here
            [`${mediaType}Message`]: MessageTypeProto[mediaType].fromObject({
                ...uploadData,
                url: mediaUrl,
                directPath,
                fileSha256,
                fileLength,
                streamingSidecar: undefined,
                // sidecars are computed from the encrypted file; channel media
                // is sent unencrypted, so a caller-supplied value never applies
                firstFrameSidecar: undefined,
                firstFrameLength: undefined,
                scansSidecar: undefined,
                scanLengths: undefined,
                ...(!isViewOnce && thumbnailDirectPath ? { thumbnailDirectPath, thumbnailSha256: Buffer.from(thumbnailSha256, 'base64') } : {}),
                media: undefined
            })
        })

        if (uploadData.ptv) {
            obj.ptvMessage = obj.videoMessage
            delete obj.videoMessage
        }
        if (mediaType === 'document' && obj.documentMessage) {
            Object.assign(obj.documentMessage, await makeDocumentPreview(undefined))
        }

        if (handle) {
            const key = getContentType(obj)
            const payload = key && obj[key]
            if (payload && typeof payload === 'object') {
                newsletter_media_1.registerNewsletterMediaHandle(payload, handle)
            }
        }

        return obj
    }

    const requiresOriginalForSomeProcessing = requiresMediaInspection || requiresDurationComputation || requiresThumbnailComputation || requiresWaveformProcessing || requiresVideoMetadata || requiresAnimationDetection
    const encryptionMediaType = options.mediaTypeOverride || mediaType

    // Like WA Web, which sends a file it has uploaded to other chats without uploading it again, but not to
    // bots and hosted businesses (WAWebMediaFastForwardUtils). Without a jid, as for a link preview, it could be one (#3484)
    const needsOwnUpload =
        !options.jid || [WABinary_1.isJidMetaAI, WABinary_1.isJidBot, WABinary_1.isHostedPnUser, WABinary_1.isHostedLidUser]
            .some(is => is(options.jid))
    // a preview is encrypted with the key of its own message; a caller-given media key is its own upload too
    const sentUploads = previewImage !== undefined || isViewOnce || needsOwnUpload || options.options?.mediaKey
        ? undefined
        : sent_uploads_1.getSentUploads(options.upload)
    const mediaIsBuffer = Buffer.isBuffer(uploadData.media)
    const hashesFirst = !!sentUploads && mediaIsBuffer && uploadData.media.length <= MAX_HASHED_AT_ONCE
    // the hash must be of the bytes that are encrypted, and the app may already use its Buffer again
    const mediaCopy = hashesFirst ? Buffer.from(uploadData.media) : undefined

    let finishUpload
    // The upload of the same file for an earlier message. If there is none, this one is announced as such.
    const findSentUpload = async (hash) => {
        const id = [
            hash.toString('base64'),
            encryptionMediaType,
            mediaType,
            // a message that needs other details can't use the ones of an earlier message
            requiresMediaInspection,
            requiresThumbnailComputation,
            requiresDurationComputation,
            requiresVideoMetadata,
            requiresWaveformProcessing,
            requiresAnimationDetection,
            requiresAudioBackground,
            isHDMode,
            !!uploadData.ptt,
            callerMimetype || '',
            options.backgroundColor || ''
        ].join()
        const running = sentUploads.find(id, options.mediaUploadTimeoutMs)
        // nothing may run between finding none and announcing this one
        const sent = running && (await running)
        if (!sent) {
            finishUpload = sentUploads.start(id)
        }
        return sent
    }

    const encryptAndUpload = async (knownHash) => {
        const encrypted = await messages_media_1.encryptedStream(mediaCopy ?? uploadData.media, encryptionMediaType, {
            logger,
            saveOriginalFileIfRequired: requiresOriginalForSomeProcessing,
            fileSha256: knownHash,
            opts: options.options
        })
        const { mediaKey, encFilePath, originalFilePath, fileEncSha256, fileSha256, fileLength, streamingSidecar, firstFrameSidecar, firstFrameLength, scansSidecar, scanLengths } = encrypted
        let details
        try {
            // only now is the hash of a stream, a URL or a large Buffer known
            const sent = sentUploads && !knownHash ? await findSentUpload(fileSha256) : undefined
            if (sent) {
                logger?.debug({ mediaType }, 'file was uploaded for an earlier message')
                return sent
            }
            details = readMediaDetails(originalFilePath)
            const { mediaUrl, directPath } = await options.upload(encFilePath, {
                fileEncSha256B64: fileEncSha256.toString('base64'),
                mediaType,
                timeoutMs: options.mediaUploadTimeoutMs
            })
            logger?.debug({ mediaType, cacheableKey }, 'uploaded media')
            const file = {
                url: mediaUrl,
                directPath,
                mediaKey,
                fileEncSha256,
                fileSha256,
                fileLength,
                ...(streamingSidecar ? { streamingSidecar } : {}),
                ...(firstFrameSidecar ? { firstFrameSidecar, firstFrameLength } : {}),
                ...(scansSidecar ? { scansSidecar, scanLengths } : {}),
                mediaKeyTimestamp: generics_1.unixTimestampSeconds()
            }
            return { file, details: await details }
        } finally {
            // readMediaDetails never rejects; let it finish reading the original before it is removed
            await details
            // each on its own, so a failure doesn't leave the other file behind
            await Promise.all(
                [encFilePath, originalFilePath].map(path =>
                    path && fs_1.promises.unlink(path).catch(() => logger?.warn('failed to remove tmp file')))
            )
            logger?.debug('removed tmp files')
        }
    }

    const hash = hashesFirst ? crypto_2.sha256(mediaCopy) : undefined
    let sent = hash && (await findSentUpload(hash))
    if (!sent) {
        try {
            sent = await encryptAndUpload(hash)
        } catch (error) {
            finishUpload?.()
            throw error
        }
        finishUpload?.(sent)
    }

    addMediaDetails(copyBytes(sent.details))
    const obj = Types_1.WAProto.Message.fromObject({
        [`${mediaType}Message`]: MessageTypeProto[mediaType].fromObject({
            ...uploadData,
            // computed from this upload; overrides any caller-supplied value
            streamingSidecar: undefined,
            firstFrameSidecar: undefined,
            firstFrameLength: undefined,
            scansSidecar: undefined,
            scanLengths: undefined,
            ...copyBytes(sent.file),
            media: undefined
        })
    })

    if (uploadData.ptv) {
        obj.ptvMessage = obj.videoMessage
        delete obj.videoMessage
    }
    if (mediaType === 'document' && obj.documentMessage) {
        Object.assign(obj.documentMessage, await makeDocumentPreview(sent.file.mediaKey))
    }

    if (cacheableKey) {
        logger?.debug({ cacheableKey }, 'set cache');
        try {
            // per-message fields stay out of the entry itself, so an older
            // reader sharing the cache cannot pass them to a later message
            const cachedObj = Types_1.WAProto.Message.decode(Types_1.WAProto.Message.encode(obj).finish())
            const cachedKey = getContentType(cachedObj)
            const cachedPayload = cachedKey && cachedObj[cachedKey]
            if (cachedPayload && typeof cachedPayload === 'object') {
                for (const field of CACHED_MESSAGE_FIELDS) {
                    delete cachedPayload[field]
                }
            }
            // node-cache style caches accept a TTL in seconds; others ignore it
            await options.mediaCache.set(cacheableKey, Types_1.WAProto.Message.encode(cachedObj).finish(), mediaCacheTtlMs > 0 ? Math.ceil(mediaCacheTtlMs / 1000) : undefined)
        }
        catch (error) {
            logger?.warn({ err: error }, 'media cache set failed')
        }
    }

    return obj
}

const hashImagePollOption = (optionName, fileSha256) => {
    const optionNameHash = crypto_2.sha256(Buffer.from(String(optionName), 'utf-8')).toString('hex')
    const mediaHash = Buffer.from(fileSha256).toString('base64')
    return crypto_2.sha256(Buffer.from(optionNameHash + mediaHash, 'utf-8')).toString('hex')
}

const generateWAMessageFromImagePoll = async (jid, content, relay, options) => {
    const isQuiz = content.pollType === 1 || content.pollType === 'QUIZ'
    const selectableCount = isQuiz ? 1 : (content.selectableCount ?? 1)
    const correctAnswer = content.correctAnswer?.optionName ?? content.correctAnswer ?? content.answer?.optionName ?? content.answer
    if (isQuiz && (correctAnswer == null || !content.options?.some(option => option.name === String(correctAnswer)))) {
        throw new boom_1.Boom('quiz correctAnswer must be one of photoPoll option names', { statusCode: 400 })
    }
    const preparedOptions = []
    const pollOptions = []
    const messageSecret = content.messageSecret
        ? Buffer.from(content.messageSecret)
        : crypto_1.randomBytes(32)

    if (messageSecret.length !== 32) {
        throw new boom_1.Boom('photoPoll.messageSecret must be exactly 32 bytes', { statusCode: 400 })
    }

    for (const option of content.options) {
        const media = await prepareWAMessageMedia({ image: option.image }, {
            ...options,
            jid,
            newsletter: WABinary_1.isJidNewsletter(jid)
        })
        const imageMessage = media.imageMessage
        if (!imageMessage?.fileSha256) {
            throw new boom_1.Boom(`Could not calculate image hash for poll option "${option.name}"`, { statusCode: 500 })
        }

        preparedOptions.push(media)
        pollOptions.push({
            optionName: option.name,
            optionHash: hashImagePollOption(option.name, imageMessage.fileSha256)
        })
    }

    const pollCreation = {
        name: content.name,
        options: pollOptions,
        selectableOptionsCount: selectableCount,
        pollContentType: Types_1.WAProto.Message.PollContentType.IMAGE,
        ...(isQuiz ? { pollType: 1, correctAnswer: { optionName: String(correctAnswer) } } : {}),
        ...(content.endTime != null ? { endTime: content.endTime } : {}),
        ...(content.hideParticipantName ? { hideParticipantName: true } : {}),
        ...(content.allowAdd ? { allowAddOption: true } : {}),
        ...(content.contextInfo ? { contextInfo: content.contextInfo } : {})
    }
    // Channel image polls/quizzes use V5 like every channel poll; the option
    // images follow as MEDIA_POLL children. Chat keeps V3 (V6 when hidden/add).
    const wrapper = WABinary_1.isJidNewsletter(jid)
        ? 'pollCreationMessageV5'
        : (content.hideParticipantName || content.allowAdd ? 'pollCreationMessageV6' : 'pollCreationMessageV3')
    const pollContent = Types_1.WAProto.Message.fromObject({
        messageContextInfo: {
            messageSecret
        },
        [wrapper]: pollCreation
    })
    const pollOptionsForMessage = {
        ...options,
        messageId: options.messageId || generics_1.generateMessageID(options.userJid)
    }
    const pollMessage = generateWAMessageFromContent(jid, pollContent, pollOptionsForMessage)

    await relay(pollMessage.message, {
        messageId: pollMessage.key.id,
        newsletterMessage: pollMessage,
        additionalNodes: [
            { tag: 'meta', attrs: { polltype: 'creation', contenttype: 'image' } },
            ...(options.additionalNodes || [])
        ]
    })
    await options.onMessageSent?.(pollMessage)

    for (const media of preparedOptions) {
        const optionContent = Types_1.WAProto.Message.fromObject({
            messageContextInfo: {
                messageAssociation: {
                    associationType: Types_1.WAProto.MessageAssociation.AssociationType.MEDIA_POLL,
                    parentMessageKey: pollMessage.key
                }
            },
            pollCreationOptionImageMessage: {
                message: media
            }
        })
        const optionMessage = generateWAMessageFromContent(jid, optionContent, {
            ...options,
            messageId: generics_1.generateMessageID(options.userJid),
            quoted: undefined
        })

        await relay(optionMessage.message, {
            messageId: optionMessage.key.id,
            newsletterMessage: optionMessage,
            additionalNodes: [
                { tag: 'meta', attrs: { message_association_type: 'media_poll' } },
                ...(options.additionalNodes || [])
            ]
        })
        await options.onMessageSent?.(optionMessage)
    }

    return pollMessage
}

const prepareAlbumMessageContent = async (jid, albums, options) => {
    if (!Array.isArray(albums) || !albums.length) {
        throw new boom_1.Boom('album must be a non-empty array', { statusCode: 400 })
    }
    for (const item of albums) {
        if (!item || typeof item !== 'object' || (!('image' in item) && !('video' in item))) {
            throw new boom_1.Boom('album items must contain image or video', { statusCode: 400 })
        }
    }
    const albumMsg = generateWAMessageFromContent(jid, {
        albumMessage: {
            expectedImageCount: albums.filter(item => 'image' in item).length,
            expectedVideoCount: albums.filter(item => 'video' in item).length
        }
    }, options)
    // prepare (upload) every child first: a failure must not leave an empty album behind
    const children = []
    for (const media of albums) {
        const kind = 'image' in media ? 'image' : 'video'
        const { image, video, ...mediaOptions } = media
        const mediaMsg = await generateWAMessage(jid, {
            [kind]: media[kind],
            ...mediaOptions
        }, {
            userJid: options.userJid,
            logger: options.logger,
            mediaCache: options.mediaCache,
            mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
            getUrlInfo: options.getUrlInfo,
            upload: sent_uploads_1.shareUploads(async (encFilePath, opts) => options.sock.waUploadToServer(encFilePath, { ...opts, newsletter: WABinary_1.isJidNewsletter(jid) }), options.sock.waUploadToServer)
        })
        mediaMsg.message.messageContextInfo = {
            ...(mediaMsg.message.messageContextInfo || {}),
            messageSecret: crypto_1.randomBytes(32),
            messageAssociation: {
                associationType: Types_1.WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
                parentMessageKey: albumMsg.key
            }
        }
        children.push(mediaMsg)
    }
    await options.sock.relayMessage(jid, albumMsg.message, { messageId: albumMsg.key.id })
    // caller relays the returned children (existing API); parent is exposed for association
    children.albumMessage = albumMsg
    return children
}

const prepareDisappearingMessageSettingContent = (expiration) => {
    const content = {
        ephemeralMessage: {
            message: {
                protocolMessage: {
                    type: Types_1.WAProto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
                    ephemeralExpiration: expiration ? expiration : 0,
                    // WAWebGenerateProtocolEphemeralSettingMessageProto (#3311)
                    disappearingMode: {
                        initiator: Types_1.WAProto.DisappearingMode.Initiator.CHANGED_IN_CHAT,
                        trigger: Types_1.WAProto.DisappearingMode.Trigger.CHAT_SETTING,
                        initiatedByMe: true
                    }
                }
            }
        }
    }

    return Types_1.WAProto.Message.fromObject(content)
}

// Generate forwarded message content like WA does
const generateForwardMessageContent = (message, forceForward) => {
    let content = message.message

    if (!content) {
        throw new boom_1.Boom('no content in message', { statusCode: 400 })
    }

    // Wrappers that change how the content is shown, so a forwarded message keeps them (#3311). spoilerMessage is
    // deliberately NOT re-wrapped: forwarding a spoiler unwraps it (live-test decision 2026-12-14).
    const wrappers = []
    for (let node = content, i = 0; node && i < 10; i++) {
        const entry = Object.entries(node).find(([k, v]) =>
            k.endsWith('Message') && v && typeof v === 'object' &&
            v.message && typeof v.message === 'object')
        if (!entry) break
        if (entry[0] === 'lottieStickerMessage' || entry[0] === 'audioStickerPackMessage') {
            wrappers.push(entry[0])
        }
        node = entry[1].message
    }

    content = normalizeMessageContent(content)
    if (!content) {
        throw new boom_1.Boom('no content in message', { statusCode: 400 })
    }
    content = WAProto_1.proto.Message.decode(WAProto_1.proto.Message.encode(content).finish())

    let key = getContentType(content)
    if (!key) {
        throw new boom_1.Boom('no content in message', { statusCode: 400 })
    }

    let score = content[key]?.contextInfo?.forwardingScore || 0
    // +1 per forward, except forwarding your own message without force;
    // a numeric force adds that many (existing fork behaviour)
    score += forceForward
        ? (typeof forceForward === 'number' ? forceForward : 1)
        : (message.key?.fromMe ? 0 : 1)

    // content only: strip senderKeyDistributionMessage, messageContextInfo
    // and any other envelope fields riding along with the real content
    const forwarded = key === 'conversation'
        ? { extendedTextMessage: { text: content.conversation } }
        : { [key]: content[key] }
    if (key === 'conversation') {
        key = 'extendedTextMessage'
    }

    const payload = forwarded[key]
    if (payload && typeof payload === 'object') {
        // replaced, not merged: quoted/mentions/etc. of the original stay behind
        payload.contextInfo = score > 0 ? { forwardingScore: score, isForwarded: true } : {}
    }

    return WAProto_1.proto.Message.create(
        wrappers.reduceRight((inner, wrapper) => ({ [wrapper]: { message: inner } }), forwarded)
    )
}

// `cta_copy.copy_code` must be a non-empty string for WhatsApp to render the button. Numbers (common for OTPs) are
// coerced; empty/missing values would produce a copy button with nothing to copy, so they are rejected.
const normalizeCopyCode = (copyCode) => {
    if (typeof copyCode === 'number' || typeof copyCode === 'bigint') {
        copyCode = String(copyCode)
    }

    // Whitespace-only values are rejected too: they render a useless button
    if (typeof copyCode !== 'string' || copyCode.trim().length === 0) {
        throw new boom_1.Boom('cta_copy button requires a non-empty string copy_code', { statusCode: 400 })
    }

    return copyCode
}

// Validates a button already in { name, buttonParamsJson } form.
const normalizeNativeFlowButton = (button) => {
    if (button?.name !== 'cta_copy') {
        return button
    }

    let params
    try {
        params = typeof button.buttonParamsJson === 'string'
            ? JSON.parse(button.buttonParamsJson)
            : button.buttonParamsJson
    }
    catch {
        throw new boom_1.Boom('cta_copy buttonParamsJson must be valid JSON', { statusCode: 400 })
    }

    if (!params || typeof params !== 'object') {
        throw new boom_1.Boom('cta_copy button requires a buttonParamsJson object with copy_code', { statusCode: 400 })
    }

    return {
        ...button,
        buttonParamsJson: JSON.stringify({ ...params, copy_code: normalizeCopyCode(params.copy_code) })
    }
}

// Converts shorthand nativeFlow button objects into the WA-compatible { name, buttonParamsJson } format that WhatsApp
// expects.
const prepareNativeFlowButtons = (messageOrCard) => {
    const raw = messageOrCard.nativeFlow
    // accept both Array and { buttons: Array } shapes
    const buttons = Array.isArray(raw) ? raw : (raw?.buttons || [])
    const messageParamsJson = {}
    if (!Array.isArray(raw) && raw?.messageParamsJson) {
        let parsed
        try {
            parsed = JSON.parse(raw.messageParamsJson)
        }
        catch {
            throw new boom_1.Boom('nativeFlow.messageParamsJson must be valid JSON', { statusCode: 400 })
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new boom_1.Boom('nativeFlow.messageParamsJson must be a JSON object', { statusCode: 400 })
        }
        Object.assign(messageParamsJson, parsed)
    }
    if (!Array.isArray(raw) && raw?.limitedTimeOffer) {
        Object.assign(
            messageParamsJson,
            JSON.parse(interactive_messages_1.mergeLimitedTimeOfferParams(raw.limitedTimeOffer, '{}'))
        )
    }

    if (messageOrCard.offerText) {
        messageParamsJson.limited_time_offer = {
            text: messageOrCard.offerText,
            url: messageOrCard.offerUrl || '',
            copy_code: messageOrCard.offerCode,
            expiration_time: messageOrCard.offerExpiration instanceof Date
                ? messageOrCard.offerExpiration.getTime()
                : messageOrCard.offerExpiration
        }
    }

    if (messageOrCard.optionText) {
        messageParamsJson.bottom_sheet = {
            in_thread_buttons_limit: 1,
            divider_indices: Array.from({ length: buttons.length }, (_, i) => i),
            list_title: messageOrCard.optionTitle || '📄 Select Options',
            button_title: messageOrCard.optionText
        }
    }

    return {
        buttons: buttons.map((button, idx) => {
            const buttonText = button.text || button.buttonText
            const buttonIcon = button.icon ? String(button.icon).toUpperCase() : undefined

            if (button.copy != null) {
                return {
                    name: 'cta_copy',
                    buttonParamsJson: JSON.stringify({
                        display_text: buttonText || '📋 Copy',
                        id: button.id != null ? String(button.id) : `cta_copy_${idx}`,
                        copy_code: normalizeCopyCode(button.copy),
                        icon: buttonIcon
                    })
                }
            } else if (button.id != null) {
                return {
                    name: 'quick_reply',
                    buttonParamsJson: JSON.stringify({
                        display_text: buttonText || '👉 Click',
                        id: button.id,
                        icon: buttonIcon
                    })
                }
            } else if (button.url != null) {
                return {
                    name: 'cta_url',
                    buttonParamsJson: JSON.stringify({
                        display_text: buttonText || '🌐 Visit',
                        url: button.url,
                        merchant_url: button.url,
                        // #3470 (original): webview: true is an alias of the fork's useWebview
                        webview_interaction: !!(button.webview ?? button.useWebview),
                        icon: buttonIcon
                    })
                }
            } else if (button.call != null) {
                return {
                    name: 'cta_call',
                    buttonParamsJson: JSON.stringify({
                        display_text: buttonText || '📞 Call',
                        phone_number: button.call,
                        icon: buttonIcon
                    })
                }
            } else if (button.sections != null) {
                return {
                    name: 'single_select',
                    buttonParamsJson: JSON.stringify({
                        title: buttonText || '📋 Select',
                        sections: button.sections,
                        icon: buttonIcon
                    })
                }
            }
            // already in { name, buttonParamsJson } format – validate cta_copy
            return normalizeNativeFlowButton(button)
        }),
        messageParamsJson: JSON.stringify(messageParamsJson)
    }
}

// Build the mention-related portion of contextInfo.
const buildMentionContextInfo = (message) => {
    if (message.mentionAll) {
        return {
            nonJidMentions: 1,
            ...(message.mentions?.length ? { mentionedJid: message.mentions } : {})
        }
    }

    if (message.mentions?.length) {
        return { mentionedJid: message.mentions }
    }

    return {}
}

const generatePollUpdateMessage = async (pollUpdate, options) => {
    const pollKey = pollUpdate?.pollCreationMessageKey
    if (!pollKey?.id || !pollKey.remoteJid) {
        throw new boom_1.Boom('pollUpdate.pollCreationMessageKey must include remoteJid and id', { statusCode: 400 })
    }
    // an empty list withdraws the vote (#2870)
    if (!Array.isArray(pollUpdate.votes) ||
        pollUpdate.votes.some(vote => typeof vote !== 'string')) {
        throw new boom_1.Boom('pollUpdate.votes must be an array of option names', { statusCode: 400 })
    }

    const pollMessage = pollUpdate.pollMessage ||
        (typeof options.getMessage === 'function'
            ? await options.getMessage(pollKey)
            : undefined)
    if (!pollMessage) {
        throw new boom_1.Boom('Poll creation message not found; configure getMessage or pass pollUpdate.pollMessage', { statusCode: 400 })
    }

    const pollContent = normalizeMessageContent(pollMessage.message || pollMessage)
    const pollSecret = pollContent?.messageContextInfo?.messageSecret
    const poll = pollContent?.pollCreationMessageV5 ||
        pollContent?.pollCreationMessageV6 ||
        pollContent?.pollCreationMessageV4 ||
        pollContent?.pollCreationMessageV3 ||
        pollContent?.pollCreationMessageV2 ||
        pollContent?.pollCreationMessage
    if (!pollSecret || !poll?.name || !Array.isArray(poll.options)) {
        throw new boom_1.Boom('Poll creation message is missing its secret or options', { statusCode: 400 })
    }
    if (pollMessage.key?.id && pollMessage.key.id !== pollKey.id) {
        throw new boom_1.Boom('Poll creation message does not match pollCreationMessageKey.id', { statusCode: 400 })
    }

    // The creator derives the vote key from these exact JID strings, so creator and voter must use the same addressing mode:
    // both LID or both phone number, as the poll key itself is addressed (#2870).
    const validatePollJid = (field, value) => {
        if (!value || typeof value !== 'string' || WABinary_1.jidNormalizedUser(value) !== value) {
            throw new boom_1.Boom(`pollUpdate.${field} must be a JID without device, got ${value}`, { statusCode: 400 })
        }
        const server = WABinary_1.jidDecode(value)?.server
        if (server !== 'lid' && server !== 's.whatsapp.net') {
            throw new boom_1.Boom(`pollUpdate.${field} must be a LID or phone-number JID, got ${value}`, { statusCode: 400 })
        }
        return value
    }
    const creatorRaw = pollKey.participant || pollKey.remoteJid
    const creatorMode = WABinary_1.isLidUser(creatorRaw) ? 'lid'
        : WABinary_1.isPnUser(creatorRaw) ? 's.whatsapp.net'
        : undefined
    let creatorJid = pollUpdate.pollCreatorJid
        ? validatePollJid('pollCreatorJid', pollUpdate.pollCreatorJid)
        : pollKey.fromMe
            ? undefined
            : WABinary_1.jidNormalizedUser(creatorRaw)
    let voterJid = pollUpdate.voterJid
        ? validatePollJid('voterJid', pollUpdate.voterJid)
        : undefined
    if (!voterJid) {
        const mode = creatorJid ? WABinary_1.jidDecode(creatorJid)?.server : creatorMode
        const meJid = mode === 'lid' ? (options.userLid || options.userJid)
            : mode === 's.whatsapp.net' ? (options.userJid || options.userLid)
            : (options.userLid || options.userJid)
        if (!meJid) {
            throw new boom_1.Boom('Authenticated user JID is required to vote in a poll', { statusCode: 400 })
        }
        voterJid = WABinary_1.jidNormalizedUser(meJid)
    }
    if (!creatorJid) {
        // own poll: creator is me, in the voter's addressing mode
        creatorJid = voterJid
    }
    if (!voterJid || !creatorJid) {
        throw new boom_1.Boom('Could not resolve poll creator or voter JID', { statusCode: 400 })
    }
    if (WABinary_1.jidDecode(creatorJid)?.server !== WABinary_1.jidDecode(voterJid)?.server) {
        throw new boom_1.Boom(
            `poll creator and voter JIDs must use the same addressing mode, got ${creatorJid} and ${voterJid}`,
            { statusCode: 400 }
        )
    }

    const optionHashes = new Map(
        poll.options.map(option => {
            const stored = option.optionHash
            const hash = stored && /^[0-9a-f]{64}$/i.test(String(stored))
                ? Buffer.from(String(stored), 'hex')
                : stored instanceof Uint8Array && stored.length === 32
                    ? Buffer.from(stored)
                    : crypto_2.sha256(Buffer.from(option.optionName || ''))
            return [option.optionName, hash]
        })
    )
    const selectedOptions = []
    for (const vote of pollUpdate.votes) {
        const hash = optionHashes.get(vote)
        if (!hash) {
            throw new boom_1.Boom(`Unknown poll option: ${vote}`, { statusCode: 400 })
        }
        selectedOptions.push(hash)
    }
    if (new Set(pollUpdate.votes).size !== pollUpdate.votes.length) {
        throw new boom_1.Boom('pollUpdate.votes cannot contain duplicate options', { statusCode: 400 })
    }
    if (pollUpdate.votes.length && poll.selectableOptionsCount > 0 && selectedOptions.length > poll.selectableOptionsCount) {
        throw new boom_1.Boom(`Poll accepts at most ${poll.selectableOptionsCount} selected option(s)`, { statusCode: 400 })
    }

    const sign = Buffer.concat([
        Buffer.from(pollKey.id),
        Buffer.from(creatorJid),
        Buffer.from(voterJid),
        Buffer.from('Poll Vote'),
        new Uint8Array([1])
    ])
    const key0 = crypto_2.hmacSign(pollSecret, new Uint8Array(32), 'sha256')
    const encryptionKey = crypto_2.hmacSign(sign, key0, 'sha256')
    const encIv = crypto_1.randomBytes(12)
    const aad = Buffer.from(`${pollKey.id}\u0000${voterJid}`)
    const payload = WAProto_1.proto.Message.PollVoteMessage
        .encode({ selectedOptions })
        .finish()
    const encPayload = crypto_2.aesEncryptGCM(payload, encryptionKey, encIv, aad)

    return {
        pollUpdateMessage: {
            pollCreationMessageKey: pollKey,
            vote: { encPayload, encIv },
            // a phone's votes carry an empty metadata (#2870)
            metadata: {},
            senderTimestampMs: Date.now()
        }
    }
}

const generateEventResponseMessage = async (eventResponse, options) => {
    const eventKey = eventResponse?.eventCreationMessageKey
    if (!eventKey?.id || !eventKey.remoteJid) {
        throw new boom_1.Boom('eventResponse.eventCreationMessageKey must include remoteJid and id', { statusCode: 400 })
    }
    const responses = { going: 1, not_going: 2, notGoing: 2, maybe: 3, GOING: 1, NOT_GOING: 2, MAYBE: 3 }
    const response = typeof eventResponse.response === 'number'
        ? eventResponse.response
        : responses[eventResponse.response]
    if (![1, 2, 3].includes(response)) {
        throw new boom_1.Boom("eventResponse.response must be 'going', 'not_going' or 'maybe'", { statusCode: 400 })
    }
    const eventMessage = eventResponse.eventMessage ||
        (typeof options.getMessage === 'function' ? await options.getMessage(eventKey) : undefined)
    if (!eventMessage) {
        throw new boom_1.Boom('Event creation message not found; configure getMessage or pass eventResponse.eventMessage', { statusCode: 400 })
    }
    const eventContent = normalizeMessageContent(eventMessage.message || eventMessage)
    const eventSecret = eventContent?.messageContextInfo?.messageSecret
    if (!eventSecret || !eventContent?.eventMessage) {
        throw new boom_1.Boom('Event creation message is missing its secret or eventMessage', { statusCode: 400 })
    }
    if (eventMessage.key?.id && eventMessage.key.id !== eventKey.id) {
        throw new boom_1.Boom('Event creation message does not match eventCreationMessageKey.id', { statusCode: 400 })
    }
    // Same addressing-mode rule as poll votes: creator and responder JID
    // strings feed the key derivation, so both must be LID or both PN.
    const creatorRaw = eventKey.participant || eventKey.remoteJid
    const creatorMode = WABinary_1.isLidUser(creatorRaw) ? 'lid'
        : WABinary_1.isPnUser(creatorRaw) ? 's.whatsapp.net'
        : undefined
    let creatorJid = eventResponse.eventCreatorJid
        ? WABinary_1.jidNormalizedUser(eventResponse.eventCreatorJid)
        : eventKey.fromMe ? undefined : WABinary_1.jidNormalizedUser(creatorRaw)
    let responderJid = eventResponse.responderJid
        ? WABinary_1.jidNormalizedUser(eventResponse.responderJid)
        : undefined
    if (!responderJid) {
        const mode = creatorJid ? WABinary_1.jidDecode(creatorJid)?.server : creatorMode
        const meJid = mode === 'lid' ? (options.userLid || options.userJid)
            : mode === 's.whatsapp.net' ? (options.userJid || options.userLid)
            : (options.userLid || options.userJid)
        if (!meJid) {
            throw new boom_1.Boom('Authenticated user JID is required to respond to an event', { statusCode: 400 })
        }
        responderJid = WABinary_1.jidNormalizedUser(meJid)
    }
    if (!creatorJid) creatorJid = responderJid
    if (WABinary_1.jidDecode(creatorJid)?.server !== WABinary_1.jidDecode(responderJid)?.server) {
        throw new boom_1.Boom(
            `event creator and responder JIDs must use the same addressing mode, got ${creatorJid} and ${responderJid}`,
            { statusCode: 400 }
        )
    }
    const sign = Buffer.concat([
        Buffer.from(eventKey.id),
        Buffer.from(creatorJid),
        Buffer.from(responderJid),
        Buffer.from('Event Response'),
        new Uint8Array([1])
    ])
    const key0 = crypto_2.hmacSign(eventSecret, new Uint8Array(32), 'sha256')
    const encryptionKey = crypto_2.hmacSign(sign, key0, 'sha256')
    const encIv = crypto_1.randomBytes(12)
    const aad = Buffer.from(`${eventKey.id}\u0000${responderJid}`)
    const payload = WAProto_1.proto.Message.EventResponseMessage.encode({
        response,
        timestampMs: Date.now(),
        ...(eventResponse.extraGuestCount ? { extraGuestCount: eventResponse.extraGuestCount } : {})
    }).finish()
    const encPayload = crypto_2.aesEncryptGCM(payload, encryptionKey, encIv, aad)
    return {
        encEventResponseMessage: {
            eventCreationMessageKey: eventKey,
            encPayload,
            encIv
        }
    }
}


// Official clients ignore events whose optional fields are absent on the wire,
// so every event/edit carries explicit defaults (Mido server correction).
const normalizeEventMessage = (event = {}) => {
    const startTime = Math.floor(Number(event.startTime) || 0)
    const endTime = Math.floor(Number(event.endTime) || 0)
    const reminderOffsetSec = Math.max(0, Math.floor(Number(event.reminderOffsetSec) || 0))
    const loc = event.location
    const location = loc && (loc.name || loc.address || loc.degreesLatitude != null || loc.degreesLongitude != null)
        ? {
            ...loc,
            degreesLatitude: isFinite(Number(loc.degreesLatitude)) && Math.abs(Number(loc.degreesLatitude)) <= 90 ? Number(loc.degreesLatitude) : 0,
            degreesLongitude: isFinite(Number(loc.degreesLongitude)) && Math.abs(Number(loc.degreesLongitude)) <= 180 ? Number(loc.degreesLongitude) : 0,
            name: loc.name || loc.address || ''
        }
        : undefined
    return {
        ...event,
        isCanceled: event.isCanceled === true,
        description: typeof event.description === 'string' ? event.description : '',
        ...(location ? { location } : {}),
        startTime,
        endTime: endTime > startTime ? endTime : startTime + 3600,
        extraGuestsAllowed: event.extraGuestsAllowed === true,
        isScheduleCall: event.isScheduleCall === true,
        hasReminder: reminderOffsetSec > 0,
        reminderOffsetSec
    }
}

const buildEventEditMessage = (options, messageSecret, jids) => {
    const key = options?.key
    if (!key?.id || !key.remoteJid) throw new boom_1.Boom('eventEdit.key must include remoteJid and id', { statusCode: 400 })
    if (!messageSecret || messageSecret.length !== 32) throw new boom_1.Boom('eventEdit.messageSecret must be 32 bytes', { statusCode: 400 })
    const name = typeof options.name === 'string' ? options.name.trim() : ''
    if (!name) throw new boom_1.Boom('eventEdit.name is required', { statusCode: 400 })
    const toSeconds = (date, seconds) => date instanceof Date ? Math.floor(date.getTime() / 1000)
        : typeof date === 'number' ? Math.floor(date > 1e12 ? date / 1000 : date)
        : typeof seconds === 'number' ? Math.floor(seconds) : undefined
    const startTime = toSeconds(options.startDate, options.startTime)
    const endTime = toSeconds(options.endDate, options.endTime)
    if (!startTime) throw new boom_1.Boom('eventEdit.startDate is required', { statusCode: 400 })
    const isCancelled = options.isCancelled ?? options.isCanceled ?? false
    if (!isCancelled && endTime !== undefined && endTime < startTime) {
        throw new boom_1.Boom('eventEdit.endDate cannot be before startDate', { statusCode: 400 })
    }
    if (options.reminderOffsetSec !== undefined &&
        (!Number.isInteger(options.reminderOffsetSec) || options.reminderOffsetSec < 0)) {
        throw new boom_1.Boom('eventEdit.reminderOffsetSec must be a whole number of seconds, 0 or more', { statusCode: 400 })
    }
    const wireKey = {
        remoteJid: key.remoteJid, fromMe: !!key.fromMe, id: key.id,
        ...(key.participant ? { participant: WABinary_1.jidNormalizedUser(key.participant) } : {})
    }
    const eventMessage = normalizeEventMessage({
        name,
        description: options.description,
        startTime,
        endTime,
        isCanceled: isCancelled,
        location: options.location,
        joinLink: options.joinLink,
        extraGuestsAllowed: options.extraGuestsAllowed,
        isScheduleCall: options.isScheduleCall,
        reminderOffsetSec: options.reminderOffsetSec
    })
    const plaintext = WAProto_1.proto.Message.encode({
        protocolMessage: {
            key: wireKey,
            type: WAProto_1.proto.Message.ProtocolMessage.Type.MESSAGE_EDIT,
            timestampMs: Date.now(),
            editedMessage: { eventMessage }
        }
    }).finish()
    const creator = WABinary_1.jidNormalizedUser(jids?.originalSender)
    const sender = WABinary_1.jidNormalizedUser(jids?.addonSender)
    if (!creator || !sender) throw new boom_1.Boom('eventEdit requires creator and sender JIDs', { statusCode: 400 })
    const sign = Buffer.concat([
        Buffer.from(key.id), Buffer.from(creator), Buffer.from(sender),
        Buffer.from('Event Edit'), new Uint8Array([1])
    ])
    const key0 = crypto_2.hmacSign(messageSecret, new Uint8Array(32), 'sha256')
    const encryptionKey = crypto_2.hmacSign(sign, key0, 'sha256')
    const encIv = crypto_1.randomBytes(12)
    const encPayload = crypto_2.aesEncryptGCM(plaintext, encryptionKey, encIv)
    return {
        secretEncryptedMessage: {
            targetMessageKey: wireKey,
            encPayload,
            encIv,
            secretEncType: WAProto_1.proto.Message.SecretEncryptedMessage.SecretEncType.EVENT_EDIT
        }
    }
}

// #3468 sticker reaction: sticker linked via STICKER_ANNOTATION association
const prepareStickerReaction = async ({ key, ...sticker }, options) => {
    const jid = options.jid || key?.remoteJid
    if (jid && (WABinary_1.isJidNewsletter(jid) || WABinary_1.isJidBroadcast(jid))) {
        throw new boom_1.Boom('Sticker reactions can only be sent in individual chats and groups', { statusCode: 400 })
    }
    if (!key?.id) throw new boom_1.Boom('A sticker reaction needs the key of the message to react to', { statusCode: 400 })
    const remoteJid = key.remoteJid || jid
    if (jid && remoteJid !== jid && (WABinary_1.isJidGroup(jid) || WABinary_1.isJidGroup(remoteJid))) {
        throw new boom_1.Boom('A sticker reaction must go to the chat of the message it reacts to', { statusCode: 400 })
    }
    if (jid && WABinary_1.isJidGroup(jid) && !key.fromMe && !key.participant) {
        throw new boom_1.Boom('A sticker reaction in a group needs the participant in the key', { statusCode: 400 })
    }
    const content = await prepareWAMessageMedia(sticker, options)
    return {
        ...content,
        messageContextInfo: {
            messageAssociation: {
                associationType: Types_1.WAProto.MessageAssociation.AssociationType.STICKER_ANNOTATION,
                parentMessageKey: {
                    remoteJid, fromMe: !!key.fromMe, id: key.id,
                    ...(key.participant ? { participant: WABinary_1.jidNormalizedUser(key.participant) } : {})
                }
            }
        }
    }
}
const getStickerReaction = (message) => {
    const content = normalizeMessageContent(message)
    const association = content?.messageContextInfo?.messageAssociation ?? message?.messageContextInfo?.messageAssociation
    const sticker = content?.stickerMessage ?? content?.lottieStickerMessage?.message?.stickerMessage
    if (!sticker || !association?.parentMessageKey ||
        association.associationType !== Types_1.WAProto.MessageAssociation.AssociationType.STICKER_ANNOTATION) return undefined
    return { key: association.parentMessageKey, sticker }
}
const generateWAMessageContent = async (message, options = {}) => {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
        throw new boom_1.Boom('message content must be an object', { statusCode: 400 })
    }
    message = { ...message }
    // Close Friends / custom-list status: { closeFriends: true } or { closeFriends: { listName, listEmoji } }
    // (statusAudience kept as a backward-compat alias).
    const closeFriends = message.closeFriends ?? message.statusAudience
    if (closeFriends != null && closeFriends !== false) {
        if (message.groupStatus) {
            throw new boom_1.Boom('statusAudience/closeFriends lists are only for personal status@broadcast statuses; group statuses do not support custom lists', { statusCode: 400 })
        }
        const ctx = { ...(message.contextInfo || {}) }
        ctx.statusAudienceMetadata = modern_messages_1.makeStatusAudienceMetadata(closeFriends)
        const attributions = Array.isArray(ctx.statusAttributions) ? [...ctx.statusAttributions] : []
        if (!attributions.some(a => a?.type === 10)) {
            attributions.push(modern_messages_1.makeStatusCloseSharingAttribution())
        }
        ctx.statusAttributions = attributions
        message.contextInfo = ctx
        delete message.closeFriends
        delete message.statusAudience
    }
    if ('raw' in message && (message.raw === true ||
        (!!message.raw && typeof message.raw === 'object' && !Array.isArray(message.raw)))) {
        return buildRawMessageContent(message, options)
    }

    let m = {}
    const prepareInteractiveMedia = media => prepareWAMessageMedia(media, options)
    if (hasNonNullishProperty(message, 'editCaption')) {
        // #3398: caption only, media is not uploaded again
        const { key, mediaType, caption } = message.editCaption || {}
        if (!key?.id) throw new boom_1.Boom('editCaption needs the `key` of the message to edit', { statusCode: 400 })
        if (!key.fromMe) throw new boom_1.Boom('You can only edit the caption of your own message', { statusCode: 400 })
        if (!caption?.trim()) throw new boom_1.Boom('editCaption needs a caption; WhatsApp ignores an edit without one', { statusCode: 400 })
        const field = { image: 'imageMessage', video: 'videoMessage', document: 'documentMessage' }[mediaType]
        if (!field) throw new boom_1.Boom(`editCaption can't edit the caption of "${mediaType}"`, { statusCode: 400 })
        m = { [field]: { caption } }
    }
    else if (hasNonNullishProperty(message, 'chatTheme')) {
        // Shared with setChatTheme/setChatBubbles/setChatWallpaper: strict validation, chatTheme: false clears, and a
        // customImage wallpaper is uploaded through the same encrypted chat-wallpaper path.
        if (options.jid != null) {
            getChatTheme().assertChatThemeEligible(options.jid)
        }
        const theme = message.chatTheme
        const sockShim = options.sock || {
            waUploadToServer: options.waUploadToServer || options.upload,
            logger: options.logger,
            options: options.options
        }
        const themeSetting = await getChatTheme().buildThemeSetting(sockShim, theme, {
            logger: options.logger,
            mediaOptions: options.options,
            mediaUploadTimeoutMs: options.mediaUploadTimeoutMs,
            dimLevel: (theme && typeof theme === 'object') ? theme.dimLevel : undefined
        })
        m.protocolMessage = {
            type: WAProto_1.proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
            chatThemeSetting: WAProto_1.proto.Message.ChatThemeSetting.fromObject({
                settingTimestampMs: (theme && typeof theme === 'object' ? theme.settingTimestampMs : undefined) ?? Date.now(),
                ...themeSetting
            })
        }
    }
    else if (hasNonNullishProperty(message, 'interactive')) {
        m = await interactive_messages_1.buildInteractiveContent(message.interactive, prepareInteractiveMedia, options.logger)
        const interactiveTarget = m.interactiveMessage || m.documentWithCaptionMessage?.message?.interactiveMessage
        if (interactiveTarget) {
            interactiveTarget.contextInfo = {
                ...(message.contextInfo || {}),
                ...buildMentionContextInfo(message)
            }
        }
    }
    else if (hasNonNullishProperty(message, 'replyButtons')) {
        m.buttonsMessage = await interactive_messages_1.buildButtonsMessage(message.replyButtons, prepareInteractiveMedia)
        m.buttonsMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }
    else if (hasNonNullishProperty(message, 'template')) {
        throw new boom_1.Boom('template messages are removed: they do not render on phone or web, use interactive or replyButtons', { statusCode: 400 })
    }
    else if (hasNonNullishProperty(message, 'list')) {
        m.listMessage = interactive_messages_1.buildListMessage(message.list)
        m.listMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }
    else if (hasNonNullishProperty(message, 'nativeFlowResponse')) {
        m.interactiveResponseMessage = interactive_messages_1.buildNativeFlowResponse(message.nativeFlowResponse)
        m.interactiveResponseMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }
    else if ('text' in message && typeof message.text === 'string') {
        const extContent = { text: message.text }
        let urlInfo = message.linkPreview

        if (typeof urlInfo === 'undefined') {
            urlInfo = await generateLinkPreviewIfRequired(message.text, options.getUrlInfo, options.logger)
        }

        if (urlInfo) {
            extContent.matchedText = urlInfo['matched-text']
            extContent.jpegThumbnail = urlInfo.jpegThumbnail
            extContent.description = urlInfo.description
            extContent.title = urlInfo.title
            extContent.previewType = 0
            const img = urlInfo.highQualityThumbnail

            if (img) {
                extContent.thumbnailDirectPath = img.directPath
                extContent.mediaKey = img.mediaKey
                extContent.mediaKeyTimestamp = img.mediaKeyTimestamp
                extContent.thumbnailWidth = img.width
                extContent.thumbnailHeight = img.height
                extContent.thumbnailSha256 = img.fileSha256
                extContent.thumbnailEncSha256 = img.fileEncSha256
            }

            if (urlInfo.linkPreviewMetadata) {
                extContent.linkPreviewMetadata = urlInfo.linkPreviewMetadata
            }
        }

        if (message.favicon) {
            const { imageMessage: faviconImage } = await prepareWAMessageMedia(
                { image: message.favicon },
                { ...options, mediaTypeOverride: 'thumbnail-link' }
            )
            if (faviconImage) {
                extContent.faviconMmsMetadata = {
                    thumbnailDirectPath: faviconImage.directPath,
                    mediaKey: faviconImage.mediaKey,
                    mediaKeyTimestamp: faviconImage.mediaKeyTimestamp,
                    thumbnailWidth: faviconImage.width,
                    thumbnailHeight: faviconImage.height,
                    thumbnailSha256: faviconImage.fileSha256,
                    thumbnailEncSha256: faviconImage.fileEncSha256
                }
            }
        }

        const backgroundColor = options.backgroundColor || message.backgroundColor
        if (backgroundColor) {
            extContent.backgroundArgb = await assertColor(backgroundColor)
        }
        const textColor = options.textColor || message.textColor
        if (textColor) {
            extContent.textArgb = await assertColor(textColor)
        }
        if (options.font || message.font) {
            extContent.font = options.font || message.font
        }

        extContent.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m.extendedTextMessage = extContent
    }

    else if ('contacts' in message) {
        if (!Array.isArray(message.contacts?.contacts)) throw new boom_1.Boom('contacts.contacts must be an array', { statusCode: 400 })
        const contactLen = message.contacts.contacts.length

        let contactMessage

        if (!contactLen) {
            throw new boom_1.Boom('require atleast 1 contact', { statusCode: 400 })
        }

        if (contactLen === 1) {
            contactMessage = {
                contactMessage: Types_1.WAProto.Message.ContactMessage.fromObject(message.contacts.contacts[0])
            }
        }

        else {
            contactMessage = {
                contactsArrayMessage: Types_1.WAProto.Message.ContactsArrayMessage.fromObject(message.contacts)
            }
        }

        const [type] = Object.keys(contactMessage)

        contactMessage[type].contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = contactMessage
    }

    else if ('location' in message) {
        let locationMessage

        if (message.live) {
            locationMessage = {
                liveLocationMessage: Types_1.WAProto.Message.LiveLocationMessage.fromObject(message.location)
            }
        }

        else {
            locationMessage = {
                locationMessage: Types_1.WAProto.Message.LocationMessage.fromObject(message.location)
            }
        }

        const [type] = Object.keys(locationMessage)

        locationMessage[type].contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = locationMessage
    }

    else if ('react' in message) {
        message.react = { ...message.react, senderTimestampMs: message.react.senderTimestampMs || Date.now() }

        // #3150: status reactions carry a normalized participant (no device suffix) and
        // remoteJid=status@broadcast; copy the key so the caller's object is not mutated
        const react =
            options.jid && (WABinary_1.isJidStatusBroadcast(options.jid) || WABinary_1.isJidGroup(options.jid)) && message.react.key
                ? {
                    ...message.react,
                    key: {
                        ...message.react.key,
                        remoteJid: message.react.key.remoteJid || options.jid,
                        ...(message.react.key.participant
                            ? { participant: WABinary_1.jidNormalizedUser(message.react.key.participant) }
                            : {})
                    }
                }
                : message.react

        m.reactionMessage = Types_1.WAProto.Message.ReactionMessage.fromObject(react)
    }

    else if ('stickerReaction' in message && message.stickerReaction) {
        m = await prepareStickerReaction(message.stickerReaction, options)
    }

    else if ('delete' in message) {
        m.protocolMessage = {
            key: {
                ...message.delete,
                ...(options.jid && !message.delete.remoteJid ? { remoteJid: options.jid } : {}),
                ...(message.delete.participant ? { participant: WABinary_1.jidNormalizedUser(message.delete.participant) } : {})
            },
            type: Types_1.WAProto.Message.ProtocolMessage.Type.REVOKE
        }
    }

    else if ('forward' in message) {
        const mess = generateForwardMessageContent(message.forward, message.force)
        const [type] = Object.keys(mess)

        if (typeof mess[type] === 'object') {
            mess[type].contextInfo = {
                ...(mess[type].contextInfo || {}),
                ...(message.contextInfo || {}),
                ...buildMentionContextInfo(message)
            }
        }
        m = mess
    }

    else if ('disappearingMessagesInChat' in message) {
        const exp = typeof message.disappearingMessagesInChat === 'boolean' ?
            (message.disappearingMessagesInChat ? Defaults_1.WA_DEFAULT_EPHEMERAL : 0) :
            message.disappearingMessagesInChat
        m = prepareDisappearingMessageSettingContent(exp)
    }

    else if ('groupInvite' in message) {
        const invite = message.groupInvite
        m.groupInviteMessage = {
            inviteCode: invite.code ?? invite.inviteCode,
            inviteExpiration: invite.expiration ?? invite.inviteExpiration,
            caption: invite.caption ?? invite.text,
            groupJid: invite.jid,
            groupName: invite.name ?? invite.subject,
            ...(invite.groupType !== undefined ? { groupType: invite.groupType } : {})
        }
        m.groupInviteMessage.jpegThumbnail = await inviteThumbnail(invite, options)

        m.groupInviteMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('adminInvite' in message) {
        const invite = message.adminInvite
        m.newsletterAdminInviteMessage = {
            newsletterJid: invite.jid,
            newsletterName: invite.name ?? invite.subject,
            caption: invite.caption ?? invite.text,
            inviteExpiration: invite.expiration ?? invite.inviteExpiration
        }
        m.newsletterAdminInviteMessage.jpegThumbnail = await inviteThumbnail(invite, options)

        m.newsletterAdminInviteMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('pin' in message) {
        const pin = message.pin
        if (!pin || typeof pin !== 'object') throw new boom_1.Boom('pin must be an object with key', { statusCode: 400 })
        const pinKey = pin.key ?? (pin.id ? pin : undefined)
        if (!pinKey?.id) throw new boom_1.Boom('pin.key with id is required', { statusCode: 400 })
        const pinType = pin.type ?? message.type ?? 1
        // duration (secs) and timestamp are separate: pin.duration / pin.time<=30d is duration,
        // pin.timestampMs / a large pin.time is the sender timestamp
        const rawTime = pin.time ?? message.time
        const duration = pin.duration ?? pin.durationInSecs ?? (rawTime != null && rawTime <= 30 * 24 * 3600 ? rawTime : 86400)
        const senderTimestampMs = pin.timestampMs ?? (rawTime != null && rawTime > 30 * 24 * 3600 ? (rawTime < 1e12 ? rawTime * 1000 : rawTime) : Date.now())
        m.pinInChatMessage = { key: pinKey, type: pinType, senderTimestampMs }
        m.messageContextInfo = {
            messageAddOnDurationInSecs: pinType === 1 ? duration : 0,
            messageAddOnExpiryType: WAProto_1.proto.MessageContextInfo.MessageAddonExpiryType.STATIC
        }
    }
    else if ('keep' in message) {
        m.keepInChatMessage = {}

        if (!message.keep || typeof message.keep !== 'object') throw new boom_1.Boom('keep must be an object with key', { statusCode: 400 })
        m.keepInChatMessage.key = message.keep.key ?? message.keep
        m.keepInChatMessage.keepType = message.keep?.type ?? 1
        m.keepInChatMessage.timestampMs = message.keep?.time ?? Date.now()
    }
    else if ('copy' in message) {
        // Accepted shapes: { copy: 'CODE' } | { copy: { code, text?, button?, footer?, link? } }
        // (copyCode / value are accepted as aliases for code)
        const copyObj = (message.copy && typeof message.copy === 'object') ? message.copy : {}
        const copyCode = copyObj.code ?? copyObj.copyCode ?? copyObj.value ?? (typeof message.copy === 'string' || typeof message.copy === 'number' ? message.copy : undefined)
        if (copyCode === undefined || copyCode === null || String(copyCode).trim().length === 0) {
            throw new boom_1.Boom("copy message requires a code: { copy: { text: '...', code: 'CODE' } } or { copy: 'CODE' }", { statusCode: 400 })
        }
        const copyButton = copyObj.link
            ? (() => { const v = String(normalizeCopyCode(copyCode)); if (!/^[\w-]{1,64}$/.test(v)) throw new boom_1.Boom('copyLink code must be 1-64 letters, digits, - or _', { statusCode: 400 }); const url = `https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp${v}`; return { name: 'cta_url', buttonParamsJson: JSON.stringify({ display_text: copyObj.button ?? 'Copy', url, merchant_url: url }) } })()
            : { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: copyObj.button ?? 'Copy', id: normalizeCopyCode(copyCode), copy_code: normalizeCopyCode(copyCode) }) }
        let interactiveMessage = {
            body: { text: copyObj.text ?? 'Your code is ready' },
            footer: { text: copyObj.footer ?? 'Tap to copy' },
            header: { hasMediaAttachment: false },
            nativeFlowMessage: { buttons: [copyButton] }
        }
        m.interactiveMessage = Types_1.WAProto.Message.InteractiveMessage.fromObject(interactiveMessage);
        m.interactiveMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        };
    }
    else if ('call' in message) {
        if (!message.call || typeof message.call !== 'object') throw new boom_1.Boom('call must be an object', { statusCode: 400 })
        m.scheduledCallCreationMessage = {}

        m.scheduledCallCreationMessage.scheduledTimestampMs = message.call?.time ?? Date.now()
        m.scheduledCallCreationMessage.callType = message.call?.type ?? 1
        m.scheduledCallCreationMessage.title = message.call?.name ?? 'Call Creation'

        m.scheduledCallCreationMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('paymentInvite' in message) {
        const invite = message.paymentInvite
        if (!invite || typeof invite !== 'object' || invite.type == null) {
            throw new boom_1.Boom('paymentInvite requires { type }', { statusCode: 400 })
        }
        m.paymentInviteMessage = {
            serviceType: invite.type,
            expiryTimestamp: invite.expiry ?? 0,
            ...(invite.incentiveEligible != null ? { incentiveEligible: invite.incentiveEligible } : {}),
            ...(invite.referralId ? { referralId: invite.referralId } : {}),
            ...(invite.inviteType != null ? { inviteType: invite.inviteType } : {}),
            contextInfo: { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
        }
    }

    else if ('buttonReply' in message) {
        switch (message.type) {
            case 'list':
                m.listResponseMessage = {
                    title: message.buttonReply.title,
                    description: message.buttonReply.description,
                    singleSelectReply: {
                        selectedRowId: message.buttonReply.rowId
                    },
                    listType: WAProto_1.proto.Message.ListResponseMessage.ListType.SINGLE_SELECT
                }
                break
            case 'template':
                m.templateButtonReplyMessage = {
                    selectedDisplayText: message.buttonReply.displayText,
                    selectedId: message.buttonReply.id,
                    selectedIndex: message.buttonReply.index,
                    selectedCarouselCardIndex: message.buttonReply.carouselCardIndex
                }
                break
            case 'plain':
                m.buttonsResponseMessage = {
                    selectedButtonId: message.buttonReply.id,
                    selectedDisplayText: message.buttonReply.displayText,
                    type: WAProto_1.proto.Message.ButtonsResponseMessage.Type.DISPLAY_TEXT
                }
                break
            case 'interactive':
                m.interactiveResponseMessage = {
                    body: {
                        text: message.buttonReply.displayText,
                        format: WAProto_1.proto.Message.InteractiveResponseMessage.Body.Format.EXTENSIONS_1
                    },
                    nativeFlowResponseMessage: {
                        name: message.buttonReply.nativeFlows.name,
                        paramsJson: message.buttonReply.nativeFlows.paramsJson,
                        version: message.buttonReply.nativeFlows.version
                    }
                }
                break
            default:
                throw new boom_1.Boom(`unknown buttonReply type: ${message.type}`, { statusCode: 400 })
        }
    }

    else if ('ptv' in message && message.ptv && !(options.jid && WABinary_1.isJidNewsletter(options.jid))) {
        const { videoMessage } = await prepareWAMessageMedia({ video: message.video, viewOnce: message.viewOnce }, options)
        m.ptvMessage = videoMessage
    }

    else if ('album' in message) {
        if (!Array.isArray(message.album) || !message.album.length) throw new boom_1.Boom('album requires at least 1 image/video', { statusCode: 400 })
        const imageMessages = message.album.filter(item => 'image' in item)
        const videoMessages = message.album.filter(item => 'video' in item)

        m.albumMessage = Types_1.WAProto.Message.AlbumMessage.fromObject({
            expectedImageCount: imageMessages.length,
            expectedVideoCount: videoMessages.length
        })
    }

    else if ('order' in message) {
        m.orderMessage = Types_1.WAProto.Message.OrderMessage.fromObject(message.order)
        m.orderMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('event' in message) {
        const eventInput = { ...message.event }
        if (!eventInput.startTime) eventInput.startTime = generics_1.unixTimestampSeconds() + 86400
        m.eventMessage = Types_1.WAProto.Message.EventMessage.fromObject(normalizeEventMessage(eventInput))

        if (options.getCallLink && message.event.call) {
            const link = await options.getCallLink(message.event.call, m.eventMessage.startTime)
            m.eventMessage.joinLink = link
        }


        m.eventMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('product' in message) {
        const { imageMessage } = await prepareWAMessageMedia({ image: message.product.productImage, viewOnce: message.viewOnce }, options)

        m.productMessage = Types_1.WAProto.Message.ProductMessage.fromObject({
            product: { ...message.product, productImage: imageMessage },
            businessOwnerJid: message.businessOwnerJid ?? message.product.businessOwnerJid,
            body: message.body ?? message.product.body,
            footer: message.footer ?? message.product.footer
        })

        m.productMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }

    else if ('pollResult' in message) {
        if (!message.pollResult?.name || !Array.isArray(message.pollResult.values) || !message.pollResult.values.length ||
            message.pollResult.values.some(v => !Array.isArray(v) || typeof v[0] !== 'string' || !Number.isFinite(v[1]))) {
            throw new boom_1.Boom('pollResult requires name and values [[option,count],...]', { statusCode: 400 })
        }

        const pollResultSnapshotMessage = {
            name: message.pollResult.name,
            pollVotes: message.pollResult.values.map(([optionName, optionVoteCount]) => ({
                optionName,
                optionVoteCount
            }))
        }

        pollResultSnapshotMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m.pollResultSnapshotMessage = pollResultSnapshotMessage
    }

    else if ('requestLocation' in message) {
        const req = message.requestLocation === true ? {} : (message.requestLocation || {})
        m.requestLocationMessage = Types_1.WAProto.Message.RequestLocationMessage.fromObject({
            ...req,
            contextInfo: {
                ...(req.contextInfo || {}),
                ...(message.contextInfo || {}),
                ...buildMentionContextInfo(message)
            }
        })
    }

    else if ('pollUpdate' in message) {
        m = await generatePollUpdateMessage(message.pollUpdate, options)
    }

    else if ('eventResponse' in message) {
        m = await generateEventResponseMessage(message.eventResponse, options)
    }

else if ('poll' in message) {
        const poll = message.poll
        if (!poll || typeof poll !== 'object') throw new boom_1.Boom('poll requires { name, values }', { statusCode: 400 })
        const values = Array.isArray(poll.values)
            ? poll.values
            : Array.isArray(poll.options)
                ? poll.options.map(option => typeof option === 'string' ? option : option?.optionName)
                : undefined
        const selectableCount = poll.selectableCount ?? 0
        const pollName = poll.name || poll.question || poll.text
        if (!pollName || !Array.isArray(values) || values.length < 2 ||
            values.some(option => typeof option !== 'string' || !option.trim()) ||
            new Set(values).size !== values.length) {
            throw new boom_1.Boom('poll requires a name and >= 2 unique non-empty values', { statusCode: 400 })
        }
        if (poll.contentType && !(poll.contentType in Types_1.WAProto.Message.PollContentType)) {
            throw new boom_1.Boom(`invalid poll.contentType: ${poll.contentType}`, { statusCode: 400 })
        }
        if (poll.pollType != null && poll.pollType !== 1 && poll.pollType !== 'QUIZ') {
            throw new boom_1.Boom(`unsupported poll.pollType: ${poll.pollType}`, { statusCode: 400 })
        }
        const isQuiz = poll.pollType === 1 || poll.pollType === 'QUIZ'
        // Destination wins: a caller-supplied options.newsletter must not turn a
        // channel poll into a chat poll (or the reverse).
        const isNewsletterPoll = options?.jid
            ? WABinary_1.isJidNewsletter(options.jid)
            : options?.newsletter === true
        if (poll.messageSecret && Buffer.from(poll.messageSecret).length !== 32) {
            throw new boom_1.Boom('poll.messageSecret must be exactly 32 bytes', { statusCode: 400 })
        }
        if (!Number.isInteger(selectableCount) || selectableCount < 0 || selectableCount > values.length) {
            throw new boom_1.Boom(`poll.selectableCount should be >= 0 and <= ${values.length}`, { statusCode: 400 })
        }
        if (poll.hideParticipantName !== undefined && typeof poll.hideParticipantName !== 'boolean') {
            throw new boom_1.Boom('poll.hideParticipantName must be a boolean', { statusCode: 400 })
        }
        if (poll.allowAdd !== undefined && typeof poll.allowAdd !== 'boolean') {
            throw new boom_1.Boom('poll.allowAdd must be a boolean', { statusCode: 400 })
        }
        // #3001: image polls — one SHA-256 digest per option, in the same order as values.
        // WhatsApp Web uses these to match each MEDIA_POLL child image to its option.
        const { contentType, optionImageHashes } = poll
        if (
            (contentType === 'IMAGE' || optionImageHashes) &&
            (contentType !== 'IMAGE' ||
                optionImageHashes?.length !== values.length ||
                values.some((_, index) => optionImageHashes[index]?.length !== 32))
        ) {
            throw new boom_1.Boom('Provide one SHA-256 image digest per image poll option', { statusCode: 400 })
        }
        m.messageContextInfo = {
            messageSecret: poll.messageSecret || crypto_1.randomBytes(32),
        };
        const pollCreationMessage = {
            name: pollName,
            ...(poll.endTime != null ? { endTime: poll.endTime } : {}),
            ...(poll.shuffleOptions != null ? { shuffleOptions: poll.shuffleOptions } : {}),
            selectableOptionsCount: selectableCount,
            pollContentType: contentType && Types_1.WAProto.Message.PollContentType[contentType],
            options: values.map((optionName, index) => {
                const imageHash = optionImageHashes?.[index]
                if (!imageHash) return { optionName }
                return { optionName, optionHash: hashImagePollOption(optionName, imageHash) }
            }),
            contextInfo: { ...(poll.contextInfo || {}), ...(message.contextInfo || {}), ...buildMentionContextInfo(message) },
        };
        if (isQuiz) {
            const correctAnswer = poll.correctAnswer?.optionName ?? poll.correctAnswer ?? poll.answer?.optionName ?? poll.answer
            if (correctAnswer == null || !values.includes(String(correctAnswer))) {
                throw new boom_1.Boom('quiz correctAnswer must be one of poll.values', { statusCode: 400 })
            }
            // Quiz fields (pollType + correctAnswer) render on phone and web when
            // wrapped in V3/V6. V5 is the newsletter wrapper: phones drop it in
            // chats, and channel posts (quiz or plain poll) carry V5.
            const quizMessage = {
                ...pollCreationMessage,
                correctAnswer: { optionName: String(correctAnswer) },
                pollType: 1,
                selectableOptionsCount: 1
            }
            if (isNewsletterPoll) {
                m.pollCreationMessageV5 = { ...quizMessage, ...(poll.hideParticipantName ? { hideParticipantName: true } : {}), ...(poll.allowAdd ? { allowAddOption: true } : {}) }
            } else if (poll.hideParticipantName || poll.allowAdd) {
                m.pollCreationMessageV6 = {
                    ...quizMessage,
                    ...(poll.hideParticipantName ? { hideParticipantName: true } : {}),
                    ...(poll.allowAdd ? { allowAddOption: true } : {})
                }
            } else {
                m.pollCreationMessageV3 = quizMessage
            }
        } else if (isNewsletterPoll) {
            // Channel polls use the V5 wrapper too, not the chat V1/V3/V6 forms.
            m.pollCreationMessageV5 = {
                ...pollCreationMessage,
                ...(poll.hideParticipantName ? { hideParticipantName: true } : {}),
                ...(poll.allowAdd ? { allowAddOption: true } : {})
            };
        } else if (poll.hideParticipantName || poll.allowAdd) {
            m.pollCreationMessageV6 = {
                ...pollCreationMessage,
                ...(poll.hideParticipantName ? { hideParticipantName: true } : {}),
                ...(poll.allowAdd ? { allowAddOption: true } : {})
            };
        } else if (poll.toAnnouncementGroup) {
            // poll v2 is for community announcement groups (single select and multiple)
            m.pollCreationMessageV2 = pollCreationMessage;
        } else if (!isQuiz) {
            // WA Web uses v3 for single-select and image polls.
            if (selectableCount === 1 || contentType === 'IMAGE') {
                m.pollCreationMessageV3 = pollCreationMessage;
            }
            else {
                 m.pollCreationMessage = pollCreationMessage;
            }
        }
    }

    else if (hasNonNullishProperty(message, 'vpcRequest') || hasNonNullishProperty(message, 'vpcRequestMessage')) {
        const request = message.vpcRequest ?? message.vpcRequestMessage
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            throw new boom_1.Boom('vpcRequest must be a VpcRequestMessage content object', { statusCode: 400 })
        }
        const token = typeof request.token === 'string' ? Buffer.from(request.token, 'base64') : request.token
        if (!(token instanceof Uint8Array) || token.byteLength === 0) {
            throw new boom_1.Boom('vpcRequest requires a non-empty token (requestId is not a Message.VpcRequestMessage field)', { statusCode: 400 })
        }
        m.vpcRequestMessage = Types_1.WAProto.Message.VpcRequestMessage.fromObject({ ...request, token, requestId: undefined })
    }

    else if (hasNonNullishProperty(message, 'paymentDetails') || hasNonNullishProperty(message, 'paymentDetailsMessage')) {
        const details = message.paymentDetails ?? message.paymentDetailsMessage
        if (!details || typeof details !== 'object' || Array.isArray(details)) {
            throw new boom_1.Boom('paymentDetails must be a PaymentDetailsMessage content object', { statusCode: 400 })
        }
        if (typeof details.transactionId !== 'string' || !details.transactionId.trim()) {
            throw new boom_1.Boom('paymentDetails requires a non-empty transactionId', { statusCode: 400 })
        }
        m.paymentDetailsMessage = Types_1.WAProto.Message.PaymentDetailsMessage.fromObject(details)
    }

    else if (hasNonNullishProperty(message, 'groupRootKeyRequest') || hasNonNullishProperty(message, 'groupRootKeyRequestMessage')) {
        const request = message.groupRootKeyRequest ?? message.groupRootKeyRequestMessage
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            throw new boom_1.Boom('groupRootKeyRequest must be a GroupRootKeyRequest content object', { statusCode: 400 })
        }
        if (typeof request.keyId !== 'string' || !request.keyId.trim()) {
            throw new boom_1.Boom('groupRootKeyRequest requires a non-empty keyId', { statusCode: 400 })
        }
        m.protocolMessage = {
            type: Types_1.WAProto.Message.ProtocolMessage.Type.GROUP_ROOT_KEY_REQUEST,
            groupRootKeyRequest: Types_1.WAProto.GroupRootKeyRequest.fromObject(request)
        }
    }

    else if ('payment' in message) {
        const pay = message.payment
        if (!pay || typeof pay !== 'object' || !Number.isFinite(pay.amount) || pay.amount <= 0 || !pay.from) {
            throw new boom_1.Boom('payment requires { amount > 0, from, currency? }', { statusCode: 400 })
        }
        const offset = pay.offset ?? 0
        m.requestPaymentMessage = {
            amount: { currencyCode: pay.currency || 'MAD', offset, value: pay.amount },
            expiryTimestamp: pay.expiry || 0,
            amount1000: Math.round(pay.amount * 1000 / 10 ** offset),
            currencyCodeIso4217: pay.currency || 'MAD',
            requestFrom: pay.from,
            noteMessage: { extendedTextMessage: { text: pay.note || '', contextInfo: { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) } } },
            background: {
                placeholderArgb: pay.image?.placeholderArgb ?? 4278190080,
                textArgb: pay.image?.textArgb ?? 4294967295,
                subtextArgb: pay.image?.subtextArgb ?? 4294967295,
                type: pay.image?.type ?? 1
            }
        }
    }

    else if ('stickerPack' in message || 'audioStickerPack' in message) {
        const pack = message.stickerPack ?? message.audioStickerPack
        const hasAudio = Array.isArray(pack?.stickers) && pack.stickers.some(s => s?.audio != null)
        if ('audioStickerPack' in message && message.stickerPack == null && !hasAudio) {
            throw new boom_1.Boom('audioStickerPack needs at least one sticker with audio', { statusCode: 400 })
        }
        if (!pack || !Array.isArray(pack.stickers) || !pack.stickers.length || !pack.cover) {
            throw new boom_1.Boom('stickerPack requires stickers[] and cover', { statusCode: 400 })
        }
        const { stickers, cover, name, publisher, packId, description } = pack
        if (typeof name !== 'string' || !name.trim() || typeof publisher !== 'string' || !publisher.trim()) {
            throw new boom_1.Boom('stickerPack requires name and publisher', { statusCode: 400 })
        }
        if (packId !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(packId)) {
            throw new boom_1.Boom('stickerPack packId may only use letters, digits, ".", "_" and "-"', { statusCode: 400 })
        }
        if (stickers.length > 60) {
            throw new boom_1.Boom('stickerPack supports at most 60 stickers', { statusCode: 400 })
        }
        const totalEmojis = stickers.reduce((n, s) => n + (Array.isArray(s?.emojis) ? s.emojis.length : 0), 0)
        if (totalEmojis > 180) {
            throw new boom_1.Boom('stickerPack supports at most 180 emojis in total', { statusCode: 400 })
        }
        let sharp
        try { sharp = require('sharp') } catch { sharp = undefined }
        const isWebp = b => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'
        const isPng = b => b.length > 8 && b[0] === 0x89 && b.toString('ascii', 1, 4) === 'PNG'
        const stickerPackId = packId || crypto_1.randomUUID()
        const zipEntries = []
        const seenHashes = new Set()
        const converted = []
        const stickerMetadata = []
        for (let i = 0; i < stickers.length; i++) {
            const s = stickers[i]
            // Original shape is { data, emojis?, audio? }; our { sticker } stays accepted.
            const stickerInput = s?.data ?? s?.sticker
            if (!s || !stickerInput) throw new boom_1.Boom(`stickerPack.stickers[${i}].data is required`, { statusCode: 400 })
            let buffer = await messages_media_1.toBuffer((await messages_media_1.getStream(stickerInput)).stream)
            if (buffer.length > 1024 * 1024) throw new boom_1.Boom(`stickerPack sticker ${i} exceeds 1MB`, { statusCode: 400 })
            if (!s.isLottie && !isWebp(buffer)) {
                if (!sharp) {
                    throw new boom_1.Boom('stickerPack stickers must be WebP (install sharp to convert other formats)', { statusCode: 400 })
                }
                // WebP inputs stay byte-for-byte (animation/EXIF kept); other
                // formats become square 512x512 like WhatsApp stickers.
                buffer = await sharp(buffer, { animated: true, limitInputPixels: 100 * 1000 * 1000 }).rotate().resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).webp().toBuffer()
            }
            if (buffer.length > 1024 * 1024) throw new boom_1.Boom(`stickerPack sticker ${i} exceeds 1MB`, { statusCode: 400 })
            let audioMetadata
            let audioEntry
            if (s.audio) {
                const audioInput = s.audio.audio ?? s.audio
                let audioBuffer = await messages_media_1.toBuffer((await messages_media_1.getStream(audioInput)).stream)
                let audioMimetype = s.audio.mimetype || 'audio/ogg; codecs=opus'
                const isOgg = audioBuffer.length > 4 && audioBuffer.toString('ascii', 0, 4) === 'OggS'
                const isM4a = audioBuffer.length > 8 && audioBuffer.toString('ascii', 4, 8) === 'ftyp'
                if (!isOgg && !isM4a) {
                    audioBuffer = await messages_media_1.toOpusAudio(audioBuffer)
                    audioMimetype = 'audio/ogg; codecs=opus'
                }
                if (audioBuffer.length > 256 * 1024) throw new boom_1.Boom(`stickerPack sticker ${i} audio exceeds 256KB`, { statusCode: 400 })
                const audioHash = crypto_2.sha256(audioBuffer)
                const audioFileName = `${audioHash.toString('base64').replace(/\//g, '-')}.${isM4a && !isOgg ? 'm4a' : 'opus'}`
                audioEntry = { name: audioFileName, data: audioBuffer }
                // Sticker.Audio proto carries fileName/fileSha256/mimetype/waveform; the
                // link itself is sound-sha256 in the sticker WebP EXIF below.
                audioMetadata = { fileName: audioFileName, fileSha256: audioHash, mimetype: audioMimetype, ...(s.audio.waveform ? { waveform: s.audio.waveform } : {}) }
                buffer = injectStickerSoundExif(buffer, {
                    'sticker-pack-id': stickerPackId,
                    'sticker-pack-name': name,
                    'sticker-pack-publisher': publisher,
                    emojis: s.emojis?.length ? s.emojis : ['🔊'],
                    'sound-sha256': audioHash.toString('base64')
                })
                if (buffer.length > 1024 * 1024) throw new boom_1.Boom(`stickerPack sticker ${i} exceeds 1MB`, { statusCode: 400 })
            }
            const hash = crypto_2.sha256(buffer).toString('base64')
            if (seenHashes.has(hash)) throw new boom_1.Boom('stickerPack contains duplicate stickers', { statusCode: 400 })
            seenHashes.add(hash)
            // Android validates this form: base64 sha256 of the sticker, '/' -> '-'
            const fileName = `${hash.replace(/\//g, '-')}.webp`
            zipEntries.push({ name: fileName, data: buffer })
            if (audioEntry && !zipEntries.some(e => e.name === audioEntry.name)) zipEntries.push(audioEntry)
            converted.push(buffer)
            stickerMetadata.push({ fileName, mimetype: 'image/webp', isAnimated: s.isAnimated ?? messages_media_1.isAnimatedWebp(buffer), isLottie: s.isLottie || false, emojis: s.emojis || [], ...(s.accessibilityLabel ? { accessibilityLabel: s.accessibilityLabel } : {}), ...(audioMetadata ? { audio: audioMetadata } : {}) })
        }
        let coverBuffer = await messages_media_1.toBuffer((await messages_media_1.getStream(cover)).stream)
        if (sharp) {
            coverBuffer = await sharp(coverBuffer, { limitInputPixels: 100 * 1000 * 1000 }).rotate().resize(252, 252, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
        } else if (!isPng(coverBuffer)) {
            throw new boom_1.Boom('stickerPack cover must be PNG (install sharp to convert other formats)', { statusCode: 400 })
        }
        if (coverBuffer.length > 1024 * 1024) throw new boom_1.Boom('stickerPack cover exceeds 1MB', { statusCode: 400 })
        zipEntries.push({ name: `${stickerPackId}.png`, data: coverBuffer })
        // Stored (uncompressed) ZIP with no ZIP64/data descriptors, inside
        // what WA Web's bounded unzip and Android accept.
        const crcTable = []
        for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0 }
        const crc32 = data => { let crc = 0xffffffff; for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0 }
        const locals = []
        const centrals = []
        let zipOffset = 0
        for (const { name: entryName, data } of zipEntries) {
            const nameBytes = Buffer.from(entryName, 'utf8')
            const crc = crc32(data)
            const local = Buffer.alloc(30)
            local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE((1 << 5) | 1, 12)
            local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22)
            local.writeUInt16LE(nameBytes.length, 26)
            const central = Buffer.alloc(46)
            central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6)
            central.writeUInt16LE((1 << 5) | 1, 14); central.writeUInt32LE(crc, 16)
            central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24)
            central.writeUInt16LE(nameBytes.length, 28); central.writeUInt32LE(zipOffset, 42)
            locals.push(local, nameBytes, data)
            centrals.push(central, nameBytes)
            zipOffset += local.length + nameBytes.length + data.length
        }
        const centralDirectory = Buffer.concat(centrals)
        const zipEnd = Buffer.alloc(22)
        zipEnd.writeUInt32LE(0x06054b50, 0)
        zipEnd.writeUInt16LE(zipEntries.length, 8); zipEnd.writeUInt16LE(zipEntries.length, 10)
        zipEnd.writeUInt32LE(centralDirectory.length, 12); zipEnd.writeUInt32LE(zipOffset, 16)
        const zipBuffer = Buffer.concat([...locals, centralDirectory, zipEnd])
        let stickerPackUpload
        let thumbnailUpload
        try {
            stickerPackUpload = await messages_media_1.encryptedStream(zipBuffer, 'sticker-pack', { logger: options.logger, opts: options.options })
            const stickerPackUploadResult = await options.upload(stickerPackUpload.encFilePath, {
                fileEncSha256B64: stickerPackUpload.fileEncSha256.toString('base64'),
                mediaType: 'sticker-pack',
                timeoutMs: options.mediaUploadTimeoutMs
            })
            // WA Web thumbnail: 600x600 grid of the first 4 stickers, encrypted with the pack media key under Sticker Pack Thumbnail
            // HKDF info and uploaded to /mms/thumbnail-sticker-pack.
            let thumbnailFields = {}
            if (sharp) {
                let thumbBuffer
                if (converted.length < 4) {
                    thumbBuffer = await sharp(converted[0], { animated: false, limitInputPixels: 100 * 1000 * 1000 }).resize(600, 600, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
                } else {
                    const tiles = []
                    for (let i = 0; i < 4; i++) {
                        const tile = await sharp(converted[i], { animated: false, limitInputPixels: 100 * 1000 * 1000 }).resize(250, 250, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
                        tiles.push({ input: tile, left: 25 + (i % 2) * 300, top: 25 + Math.floor(i / 2) * 300 })
                    }
                    thumbBuffer = await sharp({ create: { width: 600, height: 600, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(tiles).png().toBuffer()
                }
                thumbnailUpload = await messages_media_1.encryptedStream(thumbBuffer, 'thumbnail-sticker-pack', { logger: options.logger, opts: { ...(options.options || {}), mediaKey: stickerPackUpload.mediaKey } })
                const thumbResult = await options.upload(thumbnailUpload.encFilePath, {
                    fileEncSha256B64: thumbnailUpload.fileEncSha256.toString('base64'),
                    mediaType: 'thumbnail-sticker-pack',
                    timeoutMs: options.mediaUploadTimeoutMs
                })
                thumbnailFields = {
                    thumbnailDirectPath: thumbResult.directPath,
                    thumbnailSha256: thumbnailUpload.fileSha256,
                    thumbnailEncSha256: thumbnailUpload.fileEncSha256
                }
            }
            m.stickerPackMessage = {
                name,
                publisher,
                stickerPackId,
                ...(description ? { packDescription: description } : {}),
                stickerPackSize: zipBuffer.length,
                stickerPackOrigin: 2, // USER_CREATED
                stickers: stickerMetadata,
                fileSha256: stickerPackUpload.fileSha256,
                fileEncSha256: stickerPackUpload.fileEncSha256,
                mediaKey: stickerPackUpload.mediaKey,
                directPath: stickerPackUploadResult.directPath,
                fileLength: stickerPackUpload.fileLength,
                mediaKeyTimestamp: generics_1.unixTimestampSeconds(),
                trayIconFileName: `${stickerPackId}.png`,
                ...thumbnailFields
            }
            m.stickerPackMessage.contextInfo = {
                ...(message.contextInfo || {}),
                ...buildMentionContextInfo(message)
            }
            // Any sticker with sound: the pack goes inside audioStickerPackMessage,
            // whichever key was used; no sound stays a plain stickerPackMessage.
            if (hasAudio) {
                m.audioStickerPackMessage = { message: { stickerPackMessage: m.stickerPackMessage } }
                delete m.stickerPackMessage
            }
        }
        finally {
            for (const up of [stickerPackUpload, thumbnailUpload]) {
                if (up?.encFilePath) await fs_1.promises.unlink(up.encFilePath).catch(err => options.logger?.warn({ err }, 'failed to remove temporary sticker pack'))
            }
        }
    }

    else if (message.sharePhoneNumber === true) {
        m.protocolMessage = { type: Types_1.WAProto.Message.ProtocolMessage.Type.SHARE_PHONE_NUMBER }
    }
    else if (message.requestPhoneNumber === true || (message.requestPhoneNumber && typeof message.requestPhoneNumber === 'object')) {
        m.requestPhoneNumberMessage = { contextInfo: { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) } }
    }
    else if ('requestPayment' in message) {
        const requestPayment = message.requestPayment
        if (!requestPayment || typeof requestPayment !== 'object' || !Number.isFinite(requestPayment.amount) || requestPayment.amount <= 0 || (!requestPayment.cih && !requestPayment.orange)) {
            throw new boom_1.Boom('requestPayment requires { amount > 0, cih|orange }', { statusCode: 400 })
        }
        const accounts = []

        if (requestPayment.cih) {
            if (!requestPayment.cih.rib || !requestPayment.cih.name) throw new boom_1.Boom('requestPayment.cih requires { rib, name }', { statusCode: 400 })
            accounts.push({
                type: 'payment_account',
                payment_account: {
                    account_type: 'bank_account',
                    identifier_type: 'rib',
                    identifier_value: requestPayment.cih.rib,
                    institution_name: requestPayment.cih.bank ?? 'CIH Bank',
                    beneficiary_name: requestPayment.cih.name
                }
            })
        }
        if (requestPayment.orange) {
            if (!requestPayment.orange.phone || !requestPayment.orange.name) throw new boom_1.Boom('requestPayment.orange requires { phone, name }', { statusCode: 400 })
            accounts.push({
                type: 'payment_account',
                payment_account: {
                    account_type: 'mobile_money',
                    identifier_type: 'phone_number',
                    identifier_value: requestPayment.orange.phone,
                    institution_name: requestPayment.orange.operator
                        ? `${requestPayment.orange.operator} Money`
                        : 'Orange Money',
                    beneficiary_name: requestPayment.orange.name
                }
            })
        }

        const interactiveMessageData = {
            nativeFlowMessage: {
                buttons: [
                    {
                        name: 'review_and_pay',
                        buttonParamsJson: JSON.stringify({
                            currency: requestPayment.currency || 'MAD',
                            payment_type: 'upr',
                            total_amount: {
                                value: Math.round(requestPayment.amount * 100),
                                offset: 100
                            },
                            reference_id: requestPayment.referenceId || generics_1.generateMessageID(),
                            type: 'physical-goods',
                            order: {
                                status: 'pending',
                                description: requestPayment.description || 'Payment Request',
                                order_type: 'PAYMENT_REQUEST'
                            },
                            payment_settings: accounts,
                            share_payment_status: true,
                            is_soft_deleted: false
                        })
                    }
                ]
            }
        }

        m.interactiveMessage = Types_1.WAProto.Message.InteractiveMessage.fromObject(interactiveMessageData)
        m.interactiveMessage.contextInfo = {
            ...(message.interactiveMessage?.contextInfo || message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }
    }
    else if ('interactiveMessage' in message) {
        m.interactiveMessage = Types_1.WAProto.Message.InteractiveMessage.fromObject(message.interactiveMessage);
        m.interactiveMessage.contextInfo = {
            ...(message.interactiveMessage.contextInfo || message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        };
    }
    else if ('buttonsMessage' in message) {
        m.buttonsMessage = Types_1.WAProto.Message.ButtonsMessage.fromObject(message.buttonsMessage);
        m.buttonsMessage.contextInfo = {
            ...(message.buttonsMessage.contextInfo || message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        };
    }
    else if ('listMessage' in message) {
        m.listMessage = Types_1.WAProto.Message.ListMessage.fromObject(message.listMessage);
        m.listMessage.contextInfo = {
            ...(message.listMessage.contextInfo || message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        };
    }
    else if ('templateMessage' in message) {
        m.templateMessage = Types_1.WAProto.Message.TemplateMessage.fromObject(message.templateMessage);
        m.templateMessage.contextInfo = {
            ...(message.templateMessage.contextInfo || message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        };
    }
    else if ('viewOnceMessage' in message) {
        m.viewOnceMessage = Types_1.WAProto.Message.fromObject(message.viewOnceMessage);
    }
    else if ('viewOnceMessageV2' in message) {
        m.viewOnceMessageV2 = Types_1.WAProto.Message.fromObject(message.viewOnceMessageV2);
    }

    else if ('html' in message) {
        m = rich_message_utils_1.prepareRichHtmlMessage(message).message
    }
    else if ('code' in message || 'links' in message || 'table' in message || 'richResponse' in message) {
        m = rich_message_utils_1.prepareRichResponseMessage(message)
    }
    else if ("qResponse" in message) {
        m.questionResponseMessage = WAProto_1.proto.Message.QuestionResponseMessage.create({
            key: message.qResponse.key,
            text: message.qResponse.text ?? ''
        });
    }
    else if ("qReply" in message) {
        m.questionReplyMessage = WAProto_1.proto.Message.FutureProofMessage.create({
            message: {
                extendedTextMessage: WAProto_1.proto.Message.ExtendedTextMessage.create({
                    text: message.qReply.text,
                    contextInfo: {
                        ...(message.qReply.contextInfo || {}),
                        questionReplyQuotedMessage: {
                            serverQuestionId: Number(message.qReply.id),
                            ...(message.qReply.quotedQuestion ? { quotedQuestion: message.qReply.quotedQuestion } : {}),
                            ...(message.qReply.quotedResponse ? { quotedResponse: message.qReply.quotedResponse } : {})
                        }
                    }
                })
            }
        });
    }
    else if ("question" in message) {
        const q = typeof message.question === "string" ? { text: message.question } : message.question;
        // Official channel questions (text and gif, capture 9) carry
        // messageContextInfo.messageSecret like polls do; the generic
        // newsletter path adds none, so the builder must.
        const qSecret = q.messageSecret ? Buffer.from(q.messageSecret) : crypto_1.randomBytes(32);
        if (qSecret.length !== 32) {
            throw new boom_1.Boom('question.messageSecret must be exactly 32 bytes', { statusCode: 400 });
        }
        m.messageContextInfo = { ...(m.messageContextInfo || {}), messageSecret: qSecret };
        if (q.message && typeof q.message === 'object') {
            // raw inner content, e.g. a gif/video/image question post
            const inner = { ...q.message };
            const innerKey = Object.keys(inner).find(k => k.endsWith('Message'));
            if (innerKey && inner[innerKey] && typeof inner[innerKey] === 'object') {
                inner[innerKey] = { ...inner[innerKey], contextInfo: { ...(inner[innerKey].contextInfo || {}), isQuestion: true } };
            }
            m.questionMessage = WAProto_1.proto.Message.FutureProofMessage.create({ message: inner });
        } else {
            m.questionMessage = WAProto_1.proto.Message.FutureProofMessage.create({
                message: {
                    extendedTextMessage: { text: q.text, contextInfo: { ...(q.contextInfo || {}), isQuestion: true } }
                }
            });
        }
    }
    else if ('listReply' in message) {
        const r = message.listReply || {}
        m.listResponseMessage = {
            title: r.title, description: r.description,
            singleSelectReply: { selectedRowId: r.rowId ?? r.selectedRowId },
            listType: WAProto_1.proto.Message.ListResponseMessage.ListType.SINGLE_SELECT,
            contextInfo: { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
        }
    }
    else if (typeof message.limitSharing === 'boolean') {
        // Advanced Chat Privacy toggle (1:1): LIMIT_SHARING protocol message.
        m.limitSharingMessage = {
            message: {
                protocolMessage: {
                    type: WAProto_1.proto.Message.ProtocolMessage.Type.LIMIT_SHARING,
                    limitSharing: {
                        sharingLimited: message.limitSharing,
                        trigger: WAProto_1.proto.LimitSharing.TriggerType.CHAT_SETTING,
                        limitSharingSettingTimestamp: Date.now(),
                        initiatedByMe: true
                    }
                }
            }
        }
    }
    else if ('limitSharing' in message) {
        const inner = typeof message.limitSharing === 'object' && message.limitSharing?.message
            ? message.limitSharing.message
            : await generateWAMessageContent(
                typeof message.limitSharing === 'string' ? { text: message.limitSharing } : message.limitSharing, options)
        m.limitSharingMessage = { message: inner }
    }
    else if ('scheduledCallEdit' in message) {
        const e = message.scheduledCallEdit || {}
        if (!e.key?.id) throw new boom_1.Boom('scheduledCallEdit requires key', { statusCode: 400 })
        m.scheduledCallEditMessage = { key: e.key, editType: e.editType ?? e.type ?? 1 }
    }
    else if ('comment' in message) {
        const c = message.comment || {}
        const inner = c.message || await generateWAMessageContent(
            typeof c === 'string' ? { text: c } : { text: c.text }, options)
        m.commentMessage = { message: inner, targetMessageKey: c.targetMessageKey ?? c.key }
    }
    else if ('addPollOption' in message) {
        throw new boom_1.Boom('addPollOption can only be sent through sendMessage', { statusCode: 400 })
    }
    else if ('eventEdit' in message) {
        throw new boom_1.Boom('eventEdit can only be sent through sendMessage', { statusCode: 400 })
    }
    else if ('pollAddOption' in message) {
        const a = message.pollAddOption || {}
        // Accept every shape the other poll-add-option builders accept: modern-messages.js takes `option: 'Maybe'` / `option: {
        // optionName }`, this path historically took `optionName` / `addOption: { optionName }`.
        const addOption = a.addOption
            || (typeof a.option === 'string' ? { optionName: a.option } : a.option)
            || (a.optionName ? { optionName: a.optionName } : undefined)
        if (!a.pollCreationMessageKey?.id || !addOption?.optionName) {
            throw new boom_1.Boom('pollAddOption requires pollCreationMessageKey and optionName', { statusCode: 400 })
        }
        m.pollAddOptionMessage = {
            pollCreationMessageKey: a.pollCreationMessageKey,
            addOption: a.optionHash && !addOption.optionHash
                ? { ...addOption, optionHash: a.optionHash }
                : addOption,
            metadata: a.metadata || {}
        }
    }
    else if ('eventInvite' in message) {
        const e = message.eventInvite || {}
        m.eventInviteMessage = Types_1.WAProto.Message.EventInviteMessage.fromObject({
            ...e,
            contextInfo: { ...(e.contextInfo || {}), ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
        })
    }
    else if ('music' in message) {
        const mu = typeof message.music === 'object' ? message.music : {}
        m.musicMessage = Types_1.WAProto.Message.MusicMessage.fromObject({
            ...mu,
            contextInfo: { ...(mu.contextInfo || {}), ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
        })
    }
    else if ('instantImage' in message) {
        const { imageMessage } = await prepareWAMessageMedia(
            { image: message.instantImage?.image ?? message.instantImage, caption: message.caption ?? message.instantImage?.caption }, options)
        m.instantImageMessage = imageMessage
    }
    else if ('instantVideo' in message) {
        const { videoMessage } = await prepareWAMessageMedia(
            { video: message.instantVideo?.video ?? message.instantVideo, caption: message.caption ?? message.instantVideo?.caption }, options)
        m.instantVideoMessage = videoMessage
    }
    else if ('requestLocationUpdate' in message) {
        const u = message.requestLocationUpdate || {}
        if (!u.key?.id) throw new boom_1.Boom('requestLocationUpdate requires key', { statusCode: 400 })
        m.requestLocationUpdateMessage = { key: u.key, updateType: u.updateType ?? u.type ?? 1, senderTimestampMs: u.senderTimestampMs ?? Date.now() }
    }
    else if ('conditionalReveal' in message) {
        const c = message.conditionalReveal || {}
        if (!c.encPayload || !c.encIv) throw new boom_1.Boom('conditionalReveal requires encPayload and encIv', { statusCode: 400 })
        m.conditionalRevealMessage = Types_1.WAProto.Message.ConditionalRevealMessage.fromObject(c)
    }
    else if ('newsletterScheduled' in message) {
        const inner = message.newsletterScheduled?.message ||
            await generateWAMessageContent(
                typeof message.newsletterScheduled === 'string' ? { text: message.newsletterScheduled } : message.newsletterScheduled, options)
        m.newsletterScheduledMessage = { message: inner }
    }
    else if ('invoice' in message) {
        m.invoiceMessage = Types_1.WAProto.Message.InvoiceMessage.fromObject(message.invoice || {})
    }
    else if ('sendPayment' in message) {
        const sp = message.sendPayment || {}
        m.sendPaymentMessage = Types_1.WAProto.Message.SendPaymentMessage.fromObject({
            ...sp,
            noteMessage: sp.noteMessage || (sp.note ? { extendedTextMessage: { text: sp.note } } : undefined)
        })
    }
    else if ('highlyStructured' in message) {
        const h = message.highlyStructured || {}
        if (!h.namespace || !h.elementName) throw new boom_1.Boom('highlyStructured requires namespace and elementName', { statusCode: 400 })
        m.highlyStructuredMessage = Types_1.WAProto.Message.HighlyStructuredMessage.fromObject(h)
    }
    else if ('statusAddYours' in message) {
        const inner = message.statusAddYours?.message ||
            await generateWAMessageContent(
                typeof message.statusAddYours === 'string' ? { text: message.statusAddYours } : message.statusAddYours, options)
        m.statusAddYours = { message: inner }
    }
    else if ('audioSticker' in message) {
        const a = message.audioSticker || {}
        const { stickerMessage } = await prepareWAMessageMedia({ sticker: a.sticker ?? a }, options)
        let audioMessage
        if (a.audio) {
            ;({ audioMessage } = await prepareWAMessageMedia({ audio: a.audio, ptt: a.ptt }, options))
            stickerMessage.audioMessage = audioMessage
        }
        m.audioStickerMessage = { message: { stickerMessage } }
    }
    else if ('stickerWithSound' in message || (message.sticker && message.audio && message.sound)) {
        const sw = message.stickerWithSound || message
        const { stickerMessage } = await prepareWAMessageMedia({ sticker: sw.sticker }, options)
        const { audioMessage } = await prepareWAMessageMedia({ audio: sw.audio }, options)
        stickerMessage.audioMessage = audioMessage
        m.stickerMessage = stickerMessage
    }
    else if ('lottieSticker' in message) {
        const { stickerMessage } = await prepareWAMessageMedia(
            { sticker: message.lottieSticker?.sticker ?? message.lottieSticker, isLottie: true }, options)
        m.lottieStickerMessage = { message: { stickerMessage } }
    }
    else if ('spoilerMessage' in message) {
        const inner = message.spoilerMessage?.message ||
            await generateWAMessageContent({ text: message.spoilerMessage?.text ?? String(message.spoilerMessage) }, options)
        m.spoilerMessage = { message: inner }
    }
    else {
        const hasMedia = Defaults_1.MEDIA_KEYS.some(key => key in message)
        if (hasMedia) {
            const mess = await prepareWAMessageMedia(message, options)
            const [type] = Object.keys(mess)

            mess[type].contextInfo = {
                ...(message.contextInfo || {}),
                ...buildMentionContextInfo(message)
            }

            m = mess
        }
    }
	if ('byai' in message && message.byai === true) {
		if (m.videoMessage) {
			m.videoMessage.videoSourceType = WAProto_1.proto.Message.VideoMessage.VideoSourceType.AI_GENERATED
		}
		if (m.imageMessage) {
			m.imageMessage.imageSourceType = WAProto_1.proto.Message.ImageMessage.ImageSourceType.AI_GENERATED
		}
	}
    if ('sections' in message && message.sections?.length) {
        const listMessage = {
            title: message.title,
            buttonText: message.buttonText,
            footerText: message.footer,
            description: message.text,
            sections: message.sections,
            listType: WAProto_1.proto.Message.ListMessage.ListType.SINGLE_SELECT
        }

        listMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = { listMessage }
    }

    else if ('productList' in message && message.productList?.length) {
        const thumbnail = message.thumbnail ? await messages_media_1.generateThumbnail(message.thumbnail, 'image') : null

        const listMessage = {
            title: message.title,
            buttonText: message.buttonText,
            footerText: message.footer,
            description: message.text,
            productListInfo: {
                productSections: message.productList,
                headerImage: {
                    productId: message.productList[0].products[0].productId,
                    jpegThumbnail: thumbnail?.thumbnail || null
                },
                businessOwnerJid: message.businessOwnerJid
            },
            listType: WAProto_1.proto.Message.ListMessage.ListType.PRODUCT_LIST
        }

        listMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = { listMessage }
    }

    else if ('buttons' in message && message.buttons?.length) {
        const buttonsMessage = {
            buttons: message.buttons.map(button => {
                const buttonText = button.text || button.buttonText;
                if (button.sections) {
                    return {
                        nativeFlowInfo: {
                            name: 'single_select',
                            paramsJson: JSON.stringify({
                                title: buttonText,
                                sections: button.sections
                            })
                        },
                        type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW
                    };
                }
                else if (button.name) {
                    return {
                        nativeFlowInfo: {
                            name: button.name,
                            paramsJson: button.paramsJson
                        },
                        type: WAProto_1.proto.Message.ButtonsMessage.Button.Type.NATIVE_FLOW
                    };
                }
                return {
                    buttonId: button.id || button.buttonId,
                    buttonText: typeof buttonText === 'string' ? { displayText: buttonText } : buttonText,
                    type: button.type || WAProto_1.proto.Message.ButtonsMessage.Button.Type.RESPONSE
                };
            })
        }

        if ('text' in message) {
            buttonsMessage.contentText = message.text
            buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.EMPTY
        }

        else {
            if ('caption' in message) {
                buttonsMessage.contentText = message.caption
            }

            const mediaKey = Object.keys(m)[0]
            const type = mediaKey?.replace('Message', '').toUpperCase()
            if (!type || !(type in WAProto_1.proto.Message.ButtonsMessage.HeaderType)) {
                throw new boom_1.Boom('buttons require text or a media message', { statusCode: 400 })
            }

            buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType[type]

            Object.assign(buttonsMessage, m)
        }

        if ('footer' in message && !!message.footer) {
            buttonsMessage.footerText = message.footer
        }

        if ('title' in message && !!message.title) {
            buttonsMessage.text = message.title
            buttonsMessage.headerType = WAProto_1.proto.Message.ButtonsMessage.HeaderType.TEXT
        }

        buttonsMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = { buttonsMessage }
    }

    else if ('templateButtons' in message && message.templateButtons?.length) {
        throw new boom_1.Boom('templateButtons are removed: template messages do not render on phone or web, use interactive or replyButtons', { statusCode: 400 })
    }

    else if (('interactiveButtons' in message && !!message.interactiveButtons) || ('nativeFlow' in message && !!message.nativeFlow)) {
        // Convert shorthand nativeFlow buttons to WA format if needed
        const rawNativeFlow = message.interactiveButtons || message.nativeFlow

        const convertedNativeFlow = prepareNativeFlowButtons({ ...message, nativeFlow: rawNativeFlow })

        const interactiveMessage = {
            nativeFlowMessage: convertedNativeFlow
        }

        if (message.collection || message.bizJid) {
            interactiveMessage.collectionMessage = {
                bizJid: message.collection?.bizJid || message.bizJid,
                id: message.collection?.id || message.id,
                messageVersion: message?.collection?.version || 1
            }
        }
        else if (message.shop || message.shopSurface) {
            interactiveMessage.shopStorefrontMessage = {
                surface: message.shop?.surface || message.shopSurface,
                id: message.shop?.id || message.id,
                messageVersion: 1
            }
        }

        if ('body' in message && !!message.body) {
            interactiveMessage.body = typeof message.body === 'string'
                ? { text: message.body }
                : message.body
        }
        else if ('text' in message) {
            interactiveMessage.body = {
                text: message.text
            }
        }
        else if ('caption' in message) {
            interactiveMessage.body = {
                text: message.caption
            }
        }

        const hasMedia = Defaults_1.MEDIA_KEYS.some(key => key in message)
        if (hasMedia) {
            interactiveMessage.header = {
                title: message.title,
                subtitle: message.subtitle,
                hasMediaAttachment: true,
                ...m
            }
        }
        else if (message.title || message.subtitle) {
            interactiveMessage.header = {
                title: message.title,
                subtitle: message.subtitle,
                hasMediaAttachment: false
            }
        }

        if ('thumbnail' in message && !!message.thumbnail) {
            interactiveMessage.jpegThumbnail = truncateThumbnail(message.thumbnail)
        }

        if ('audioFooter' in message && !!message.audioFooter) {
            const { audioMessage } = await prepareWAMessageMedia({
                audio: message.audioFooter
            }, options)
            interactiveMessage.footer = {
                audioMessage,
                hasMediaAttachment: true
            }
        }
        else if ('footer' in message && !!message.footer) {
            interactiveMessage.footer = typeof message.footer === 'string'
                ? { text: message.footer }
                : message.footer
        }

        interactiveMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = interactive_messages_1.applyCopyButtonFormat(
            { interactiveMessage },
            (!Array.isArray(rawNativeFlow) && rawNativeFlow?.copyButtonFormat) || 'auto',
            options.logger
        )
    }

    else if ('shop' in message && !!message.shop) {
        const interactiveMessage = {
            shopStorefrontMessage: {
                surface: message.shop.surface,
                id: message.shop.id
            }
        }

        if ('text' in message) {
            interactiveMessage.body = {
                text: message.text
            },
                interactiveMessage.header = {
                    title: message.title,
                    subtitle: message.subtitle,
                    hasMediaAttachment: false
                }
        }

        else {
            if ('caption' in message) {
                interactiveMessage.body = {
                    text: message.caption
                }

                interactiveMessage.header = {
                    title: message.title,
                    subtitle: message.subtitle,
                    hasMediaAttachment: message.hasMediaAttachment ? message.hasMediaAttachment : false,
                    ...m
                }
            }
        }

        if ('footer' in message && !!message.footer) {
            interactiveMessage.footer = { text: message.footer }
        }
        interactiveMessage.contextInfo = { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
        m = { interactiveMessage }
    }

    else if ('collection' in message && !!message.collection) {
        const interactiveMessage = {
            collectionMessage: {
                bizJid: message.collection.bizJid,
                id: message.collection.id,
                messageVersion: message?.collection?.version
            }
        }

        if ('text' in message) {
            interactiveMessage.body = {
                text: message.text
            },
                interactiveMessage.header = {
                    title: message.title,
                    subtitle: message.subtitle,
                    hasMediaAttachment: false
                }
        }

        else {
            if ('caption' in message) {
                interactiveMessage.body = {
                    text: message.caption
                }
                interactiveMessage.header = {
                    title: message.title,
                    subtitle: message.subtitle,
                    hasMediaAttachment: message.hasMediaAttachment ? message.hasMediaAttachment : false,
                    ...m
                }
            }
        }

        if ('footer' in message && !!message.footer) {
            interactiveMessage.footer = {
                text: message.footer
            }
        }

        interactiveMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = { interactiveMessage }
    }

    else if ('cards' in message && message.cards?.length) {
        // Normalize media input to the format expected by prepareWAMessageMedia
        // Supports: Buffer, string (file path), { url: '...' }, or { stream: Readable }
        const normalizeMediaInput = (media) => {
            if (!media) return media
            if (Buffer.isBuffer(media)) return media
            if (typeof media === 'string') return { url: media }
            return media // already { url: '...' } or { stream: ... }
        }

        const slides = await Promise.all(message.cards.map(async (card) => {
            const { image, video, product, title, caption, body, footer, nativeFlow, ...mediaOptions } = card
            let header = {}

            if (product) {
                const normalizedProductImage = normalizeMediaInput(product.productImage)
                const { imageMessage } = await prepareWAMessageMedia({ image: normalizedProductImage, ...mediaOptions }, options)
                header = {
                    productMessage: {
                        product: {
                            ...product,
                            productImage: imageMessage,
                        }
                    }
                }
            }

            else if (image) {
                const normalizedImage = normalizeMediaInput(image)
                header = await prepareWAMessageMedia({ image: normalizedImage, ...mediaOptions }, options)
                if (header.imageMessage) {
                    header.imageMessage.viewOnce = true
                }
            }

            else if (video) {
                const normalizedVideo = normalizeMediaInput(video)
                header = await prepareWAMessageMedia({ video: normalizedVideo, ...mediaOptions }, options)
                if (header.videoMessage) {
                    header.videoMessage.viewOnce = true
                    header.videoMessage.gifPlayback = false
                }
            }

            const hasMedia = !!(header.imageMessage || header.videoMessage || header.productMessage)
            if (!hasMedia) {
                throw new boom_1.Boom('Each carousel card must have an image, video, or product', { statusCode: 400 })
            }

            const headerProps = {
                title: title || '',
                hasMediaAttachment: hasMedia,
                ...header
            }

            // Convert shorthand nativeFlow buttons (e.g. { url, text }) to WA format.
            let convertedNativeFlow = { buttons: [], messageParamsJson: '{}' }
            if (nativeFlow) {
                convertedNativeFlow = prepareNativeFlowButtons({ nativeFlow, ...card })
            }

            const cardContent = {
                header: WAProto_1.proto.Message.InteractiveMessage.Header.create(headerProps),
                body: WAProto_1.proto.Message.InteractiveMessage.Body.create({
                    text: caption || body || ''
                }),
                footer: WAProto_1.proto.Message.InteractiveMessage.Footer.create({
                    text: footer || ''
                }),
                nativeFlowMessage: WAProto_1.proto.Message.InteractiveMessage.NativeFlowMessage.create(
                    convertedNativeFlow
                )
            }

            return WAProto_1.proto.Message.InteractiveMessage.create(cardContent)
        }))

        const interactiveMessage = {
            carouselMessage: WAProto_1.proto.Message.InteractiveMessage.CarouselMessage.create({
                cards: slides,
                carouselCardType: 0,
                messageVersion: 1
            })
        }

        if ('text' in message) {
            interactiveMessage.body = WAProto_1.proto.Message.InteractiveMessage.Body.create({
                text: message.text
            })
            interactiveMessage.header = WAProto_1.proto.Message.InteractiveMessage.Header.create({
                title: message.title,
                subtitle: message.subtitle,
                hasMediaAttachment: false
            })
        }

        if ('footer' in message && !!message.footer) {
            interactiveMessage.footer = WAProto_1.proto.Message.InteractiveMessage.Footer.create({
                text: message.footer
            })
        }

        interactiveMessage.contextInfo = {
            ...(message.contextInfo || {}),
            ...buildMentionContextInfo(message)
        }

        m = {
            interactiveMessage: interactiveMessage
        }
    }
    if ('annotation' in message && message.annotation) {
        const target = m.imageMessage || m.videoMessage
        if (!target) throw new boom_1.Boom('annotation requires an image or video message', { statusCode: 400 })
        const built = buildAnnotation(message.annotation)
        if (built.tapAction) {
            target.interactiveAnnotations = [...(target.interactiveAnnotations || []), built]
        } else {
            target.annotations = [...(target.annotations || []), built]
        }
        if (message.annotation.accessibilityText) {
            target.accessibilityLabel = target.accessibilityLabel || String(message.annotation.accessibilityText)
        }
        delete message.annotation
    }
    if ("add" in message && message.add) {
        const newsletterJid = typeof message.add === 'string' && message.add.includes('@newsletter')
            ? message.add
            : message.add?.newsletterJid || message.newsletterJid
        if (!newsletterJid) {
            throw new boom_1.Boom('add requires a newsletter JID: { add: "120...@newsletter", text }', { statusCode: 400 })
        }
        const annotations = message.annotations || [{
            polygonVertices: [{ x: 60, y: -36 }, { x: -16, y: 49 }, { x: -56, y: 37 }, { x: 20, y: -47 }],
            shouldSkipConfirmation: true,
            newsletter: {
                contentType: WAProto_1.proto.ContextInfo.ForwardedNewsletterMessageInfo.ContentType.UPDATE,
                newsletterJid,
                accessibilityText: message.accessibilityText || "UPDATE"
            }
        }]
        const target = m.imageMessage || m.videoMessage
        if (!target) throw new boom_1.Boom('add requires an image or video message', { statusCode: 400 })
        target.annotations = annotations
    }
    // statusMusic: the sticker/annotation is attribution only. The sound itself must be muxed into the video's audio track
    // (official app does this); a silent video renders the sticker with no audio.
    if ('statusMusic' in message && message.statusMusic) {
        let sm = message.statusMusic
        if (!sm.songId || !sm.musicContentMediaId) throw new boom_1.Boom('statusMusic requires songId and musicContentMediaId from the WhatsApp music catalog', { statusCode: 400 })
        const target = m.imageMessage || m.videoMessage
        if (!target) throw new boom_1.Boom('statusMusic requires an image or video status', { statusCode: 400 })
        // artwork: upload your own album image (Buffer/{url}) as music-artwork
        if (sm.artwork && !sm.artworkDirectPath) {
            if (!options.upload) throw new boom_1.Boom('statusMusic.artwork requires an upload function (send via sock.sendMessage)', { statusCode: 400 })
            const up = await messages_media_1.encryptedStream(sm.artwork, 'music-artwork', { logger: options.logger, opts: options.options })
            try {
                const { directPath } = await options.upload(up.encFilePath, { fileEncSha256B64: up.fileEncSha256.toString('base64'), mediaType: 'music-artwork', timeoutMs: options.mediaUploadTimeoutMs })
                sm = { ...sm, artworkDirectPath: directPath, artworkSha256: up.fileSha256, artworkEncSha256: up.fileEncSha256, artworkMediaKey: up.mediaKey }
            } finally { await fs_1.promises.unlink(up.encFilePath).catch(() => {}) }
        }
        const embeddedMusic = {
            musicContentMediaId: String(sm.musicContentMediaId), songId: String(sm.songId),
            author: sm.author || '', title: sm.title || '',
            artworkDirectPath: sm.artworkDirectPath, artworkSha256: sm.artworkSha256,
            artworkEncSha256: sm.artworkEncSha256, artistAttribution: sm.artistAttribution,
            countryBlocklist: sm.countryBlocklist || '', isExplicit: !!sm.isExplicit,
            artworkMediaKey: sm.artworkMediaKey,
            musicSongStartTimeInMs: String(sm.musicSongStartTimeInMs ?? sm.startTimeInMs ?? 0),
            derivedContentStartTimeInMs: String(sm.derivedContentStartTimeInMs ?? 0),
            overlapDurationInMs: String(sm.overlapDurationInMs ?? sm.durationInMs ?? 15000)
        }
        target.annotations = [...(target.annotations || []), {
            polygonVertices: sm.polygonVertices || [{x:0.175,y:0.34},{x:0.825,y:0.34},{x:0.825,y:0.66},{x:0.175,y:0.66}],
            shouldSkipConfirmation: true,
            embeddedContent: { embeddedMusic },
            embeddedAction: true
        }]
        target.accessibilityLabel = target.accessibilityLabel || 'Music sticker'
        const ctx = { ...(target.contextInfo || message.contextInfo || {}) }
        ctx.statusSourceType = 'MUSIC_STANDALONE'
        const attrs = Array.isArray(ctx.statusAttributions) ? [...ctx.statusAttributions] : []
        if (!attrs.some(a => a?.type === 3 || a?.type === 'MUSIC')) attrs.push({ type: 'MUSIC', music: { songId: String(sm.songId), title: sm.title || '', author: sm.author || '', artistAttribution: sm.artistAttribution, isExplicit: !!sm.isExplicit } })
        ctx.statusAttributions = attrs
        target.contextInfo = ctx
        delete message.statusMusic
    }
    // Group Status: set contextInfo.isGroupStatus and wrap into groupStatusMessageV2
    if ('groupStatus' in message && !!message.groupStatus) {
        if (typeof m.conversation === 'string') m = { extendedTextMessage: { text: m.conversation } }
        const messageType = Object.keys(m)[0]
        const key = m[messageType]
        if (!key || typeof key !== 'object') throw new boom_1.Boom('groupStatus requires message content', { statusCode: 400 })
        // No fake Close Friends metadata on group statuses: only an
        // explicit closeFriends (handled above) adds audience metadata.
        key.contextInfo = { ...(key.contextInfo || {}), isGroupStatus: message.groupStatus }
        m = { groupStatusMessageV2: { message: m } }
        delete message.groupStatus
    }
    if ('interactiveAsTemplate' in message && !!message.interactiveAsTemplate) {
        throw new boom_1.Boom('interactiveAsTemplate is removed: template messages do not render on phone or web', { statusCode: 400 })
    }

    if ('spoiler' in message && !!message.spoiler) {
        // Live-tested 2026-12-14: the spoilerMessage wrapper renders as "your version of WhatsApp doesn't support it" on current
        // clients, while contextInfo.isSpoiler alone is accepted (ignored until the client rolls spoiler out). No wrapper.
        if (typeof m.conversation === 'string') {
            m = { extendedTextMessage: { text: m.conversation } }
        }
        const messageType = Object.keys(m)[0]
        const key = m[messageType]
        if (key && typeof key === 'object') {
            key.contextInfo = { ...(key.contextInfo || {}), isSpoiler: true }
        }
        delete message.spoiler
    }

    if ('ephemeral' in message && !!message.ephemeral) {
        m = { ephemeralMessage: { message: m } }
        delete message.ephemeral
    }

    if ('isLottie' in message && !!message.isLottie) {
        m = { lottieStickerMessage: { message: m } }
    }
    else if ('viewOnce' in message && !!message.viewOnce) {
        if (typeof m.conversation === 'string') m = { extendedTextMessage: { text: m.conversation } }
        const messageType = Object.keys(m)[0]
        const key = m[messageType]
        if (key && typeof key === 'object') key.viewOnce = true
        m = { viewOnceMessage: { message: m } }
    }
    else if ('viewOnceV2' in message && !!message.viewOnceV2) {
        const messageType = Object.keys(m)[0]
        const key = m[messageType]
        if (key && typeof key === 'object') key.viewOnce = true
        m = { viewOnceMessageV2: { message: m } }
        delete message.viewOnceV2
    }
    else if (('viewOnceV2Extension' in message && !!message.viewOnceV2Extension) || ('viewOnceExt' in message && !!message.viewOnceExt)) {
        const messageType = Object.keys(m)[0]
        const key = m[messageType]
        if (key && typeof key === 'object') key.viewOnce = true
        m = { viewOnceMessageV2Extension: { message: m } }
        delete message.viewOnceV2Extension
        delete message.viewOnceExt
    }

    if (('edit' in message && message.edit) || hasNonNullishProperty(message, 'editCaption')) {
        m = {
            protocolMessage: {
                key: message.edit || message.editCaption.key,
                editedMessage: m,
                timestampMs: Date.now(),
                type: Types_1.WAProto.Message.ProtocolMessage.Type.MESSAGE_EDIT
            }
        }
    }

    // #3001: deprecated albumParentKey still works — associate this media with its album.
    const albumParent = message.albumParentKey ||
        (message.association?.type === 'MEDIA_ALBUM' ? message.association.parent : undefined)
    const parentMessageKey = albumParent?.key || albumParent
    if (parentMessageKey) {
        if (!parentMessageKey.id || !parentMessageKey.remoteJid) {
            throw new boom_1.Boom('albumParentKey must be a message key with id and remoteJid', { statusCode: 400 })
        }
        m.messageContextInfo = {
            ...m.messageContextInfo,
            messageAssociation: {
                associationType: Types_1.WAProto.MessageAssociation.AssociationType.MEDIA_ALBUM,
                parentMessageKey
            }
        }
    }

    if (!m || !Object.keys(m).length) {
        throw new boom_1.Boom('message content is empty or unsupported: ' + Object.keys(message).join(','), { statusCode: 400 })
    }
    // contextInfo post-pass: mentions/contextInfo must survive every branch
    const ctx = { ...(message.contextInfo || {}), ...buildMentionContextInfo(message) }
    if (Object.keys(ctx).length) {
        const type = Object.keys(m).find(k => k !== 'messageContextInfo' && m[k] && typeof m[k] === 'object')
        const inner = type && (m[type].message && typeof m[type].message === 'object' ? m[type].message : m)
        const innerType = inner && Object.keys(inner).find(k => k !== 'messageContextInfo' && inner[k] && typeof inner[k] === 'object')
        const target = innerType ? inner[innerType] : undefined
        if (target && !('contextInfo' in target && target.contextInfo && Object.keys(target.contextInfo).length)) {
            target.contextInfo = { ...(target.contextInfo || {}), ...ctx }
        } else if (target) {
            target.contextInfo = { ...ctx, ...target.contextInfo, ...(ctx.mentionedJid ? { mentionedJid: ctx.mentionedJid } : {}), ...(ctx.nonJidMentions ? { nonJidMentions: ctx.nonJidMentions } : {}) }
        }
    }
    const generated = Types_1.WAProto.Message.fromObject(m)
    const copyButtonFormat =
        message.interactive?.nativeFlow?.copyButtonFormat ||
        (!Array.isArray(message.nativeFlow) && message.nativeFlow?.copyButtonFormat) ||
        (!Array.isArray(message.interactiveButtons) && message.interactiveButtons?.copyButtonFormat)
    if (copyButtonFormat && copyButtonFormat !== 'auto') {
        interactive_messages_1.markNoHybridInteractivePatch(generated, options.messageId)
    }
    return generated
}

const generateWAMessageFromContent = (jid, message, options = {}) => {
    if (!message || typeof message !== 'object') throw new boom_1.Boom('message content must be an object', { statusCode: 400 })
    message = { ...message }
    if (!options.timestamp) {
        options.timestamp = new Date()
    }

    const innerMessage = normalizeMessageContent(message)
    if (!innerMessage) {
        throw new boom_1.Boom('no content in message', { statusCode: 400 })
    }
    const timestamp = generics_1.unixTimestampSeconds(options.timestamp)
    const threadId = []
    const { quoted, userJid } = options
    if (quoted && !quoted.key) {
        throw new boom_1.Boom('quoted needs the `key` and `message` of the message to reply to', { statusCode: 400 })
    }
    // a string/NaN/negative timer must not reach contextInfo.expiration (#3311)
    const rawEphemeral = options.ephemeralExpiration !== undefined ? Number(options.ephemeralExpiration) : 0
    const ephemeralExpiration = Number.isFinite(rawEphemeral) && rawEphemeral > 0 ? rawEphemeral : 0

    // #3144: WA Web only lets a channel post quote the same channel, so a quote from another chat is left out
    const isNewsletter = WABinary_1.isJidNewsletter(jid)
    const quotedChat = quoted?.key.remoteJid
    const canQuote = !isNewsletter || !quotedChat || WABinary_1.jidNormalizedUser(quotedChat) === WABinary_1.jidNormalizedUser(jid)

    // plain text has nowhere to carry contextInfo (quote or disappearing
    // timer), so send it as extended text like sendMessage does (#3311)
    if (((quoted && canQuote) || (ephemeralExpiration > 0 && !isNewsletter)) &&
        typeof innerMessage?.conversation === 'string') {
        innerMessage.extendedTextMessage = { text: innerMessage.conversation }
        delete innerMessage.conversation
        if (typeof message.conversation === 'string') {
            message.extendedTextMessage = innerMessage.extendedTextMessage
            delete message.conversation
        }
    }

    const key = getContentType(innerMessage)

    if (quoted && canQuote) {
        // WAWebMsgModelUtils.getQuotedParticipantForContextInfo sets participant to the channel JID for channel posts
        const participant = isNewsletter
            ? jid
            : WABinary_1.isJidNewsletter(quotedChat ?? undefined)
                ? quotedChat
                : quoted.key.fromMe
                    ? userJid
                    : quoted.participant || quoted.key.participant || quoted.key.remoteJid

        let quotedMsg = normalizeMessageContent(quoted.message)
        const msgType = getContentType(quotedMsg)

        if (!quotedMsg || !msgType) {
            // nothing to quote: warn and send without the quote (#3322)
            options.logger?.warn(
                { quotedId: quoted.key.id },
                'sending without the quote: `quoted` has no content in `message`; pass the whole WAMessage'
            )
        }
        else {
        quotedMsg = WAProto_1.proto.Message.fromObject({ [msgType]: quotedMsg[msgType] })

        const quotedContent = quotedMsg[msgType]

        // #3144: copy the quoted payload so stripping its context leaves the caller's message as it was
        if (typeof quotedContent === 'object' && quotedContent && 'contextInfo' in quotedContent) {
            const copy = { ...quotedContent }
            delete copy.contextInfo
            quotedMsg = WAProto_1.proto.Message.fromObject({ [msgType]: copy })
        }

        let requestPayment

        if (key === 'requestPaymentMessage') {
            if (innerMessage?.requestPaymentMessage && innerMessage?.requestPaymentMessage?.noteMessage?.extendedTextMessage) {
                requestPayment = innerMessage?.requestPaymentMessage?.noteMessage?.extendedTextMessage
            } else if (innerMessage?.requestPaymentMessage && innerMessage?.requestPaymentMessage?.noteMessage?.stickerMessage) {
                requestPayment = innerMessage.requestPaymentMessage?.noteMessage?.stickerMessage
            }
        }

        const contextInfo = (key === 'requestPaymentMessage' ? requestPayment?.contextInfo : (typeof innerMessage[key] === 'object' ? innerMessage[key].contextInfo : undefined)) || {}

        contextInfo.participant = WABinary_1.jidNormalizedUser(participant)
        contextInfo.stanzaId = quoted.key.id
        contextInfo.quotedMessage = quotedMsg

        // a device suffix or LID/PN alias of the same 1:1 chat is not a
        // cross-chat quote; mobile hides the quote if remoteJid is set spuriously
        const quotedChats = [quoted.key.remoteJid, quoted.key.remoteJidAlt]
            .filter(Boolean)
            .map(chatJid => WABinary_1.jidNormalizedUser(chatJid))
        if (!quotedChats.includes(WABinary_1.jidNormalizedUser(jid))) {
            contextInfo.remoteJid = quoted.key.remoteJid
        }

        if (contextInfo.quotedMessage) {
            contextInfo.quotedType = WAProto_1.proto.ContextInfo.QuotedType.EXPLICIT
        }

        if (contextInfo.quotedMessage && WABinary_1.isJidGroup(jid)) {
            threadId.push({
                threadType: WAProto_1.proto.ThreadID.ThreadType.VIEW_REPLIES,
                threadKey: {
                    remoteJid: jid,
                    fromMe: quoted?.key?.fromMe,
                    id: quoted?.key?.id,
                    ...(quoted?.key?.fromMe ? {} : { participant: quoted?.participant || quoted?.key?.participant || quoted?.key?.remoteJid })
                }
            })
        }

        if (key === 'requestPaymentMessage' && requestPayment) {
            requestPayment.contextInfo = contextInfo
        } else if (typeof innerMessage[key] === 'object') {
            innerMessage[key].contextInfo = contextInfo
        }
        }
    }

    // Addons encrypted with the parent secret carry no messageContextInfo of
    // their own (original eventEdit/pollEdit stanza shape).
    if (key !== 'protocolMessage' &&
        key !== 'ephemeralMessage' &&
        key !== 'secretEncryptedMessage' &&
        key !== 'encEventResponseMessage' &&
        key !== 'pollUpdateMessage' &&
        !WABinary_1.isJidNewsletter(jid)) {
        message.messageContextInfo = {
            threadId: threadId.length > 0 ? threadId : [],
            messageSecret: crypto_1.randomBytes(32),
            ...message.messageContextInfo
        }
        if (innerMessage[key] && typeof innerMessage[key] === 'object') {
            innerMessage[key].contextInfo = {
                ...(innerMessage[key].contextInfo || {}),
                expiration: ephemeralExpiration > 0
                    ? ephemeralExpiration
                    : (innerMessage[key].contextInfo?.expiration ?? 0)
            }
        }
    }

    // an already wrapped post (e.g. a stored one being regenerated) is still a post, not an addon
    const isGroupStatusPost = !!options.groupStatus && (group_status_1.hasGroupStatusWrapper(message) || !group_status_1.isGroupStatusAddon(message))
    if (options.groupStatus) {
        if (!WABinary_1.isJidGroup(jid)) {
            throw new boom_1.Boom('Group statuses can only be sent to a group', { statusCode: 400 })
        }
        message = group_status_1.wrapGroupStatusMessage(message)
    }

    message = Types_1.WAProto.Message.fromObject(message)

    const messageJSON = {
        key: {
            remoteJid: jid,
            fromMe: true,
            id: options?.messageId || generics_1.generateMessageID()
        },
        message: message,
        messageTimestamp: timestamp,
        messageStubParameters: [],
        participant: WABinary_1.isJidGroup(jid) || WABinary_1.isJidStatusBroadcast(jid) ? userJid : undefined,
        status: Types_1.WAMessageStatus.PENDING
    }

    const fullMessage = Types_1.WAProto.WebMessageInfo.fromObject(messageJSON)
    // Sender device like the original (#3615): key.device + our key.deviceId,
    // this device for sent messages; channels/bots undefined. Not in the
    // protobuf, so it is set after fromObject and never goes on the wire.
    const sentDevice = isNewsletter || WABinary_1.isJidBot(jid)
        ? undefined
        : WABinary_1.jidDecode(userJid)?.device ?? 0
    fullMessage.key.device = sentDevice
    fullMessage.key.deviceId = sentDevice
    fullMessage.key.fromThis = true
    if (isGroupStatusPost) {
        fullMessage.isGroupStatus = true
    }
    return fullMessage
}

const generateWAMessage = async (jid, content, options) => {
    options.logger = options?.logger?.child({ msgId: options.messageId })

    // Pass jid in the options to generateWAMessageContent (upstream 7.1.1 does
    // the same; the newsletter ptv guard above reads options.jid).
    return generateWAMessageFromContent(jid, await generateWAMessageContent(content, { ...options, newsletter: WABinary_1.isJidNewsletter(jid), jid }), options)
}

const getContentType = (content) => {
    if (content) {
        const keys = Object.keys(content)
        const key = keys.find(k => MESSAGE_PROTO_KEYS.has(k) && k !== 'senderKeyDistributionMessage' && k !== 'fastRatchetKeySenderKeyDistributionMessage' && k !== 'messageContextInfo' && content[k] != null)

        return key
    }
}

// Normalizes ephemeral, view once messages to regular message content Eg. image messages in ephemeral messages, in view
// once messages etc.
const normalizeMessageContent = (content) => {
    if (!content) {
        return undefined
    }

    for (let i = 0; i < 10; i++) {
        const inner = getFutureProofMessage(content)
        if (!inner) {
            break
        }

        if (!inner.message) {
            // an empty wrapper holds no content: undefined, so it does not count as a new/unread message (#3309). A wrapper with its
            // own payload but no `message` field (conditionalRevealMessage) is real content and stays wrapped.
            return Object.keys(inner).some(k => k !== 'message') ? content : undefined
        }
        content = inner.message
    }

    return content

    function getFutureProofMessage(message) {
        return (
            (message?.editedMessage)
            || (message?.statusAddYours)
            || (message?.botTaskMessage)
            || (message?.eventCoverImage)
            || (message?.questionMessage)
            || (message?.viewOnceMessage)
            || (message?.botInvokeMessage)
            || (message?.ephemeralMessage)
            || (message?.limitSharingMessage)
            || (message?.viewOnceMessageV2)
            || (message?.lottieStickerMessage)
            || (message?.audioStickerMessage?.message ? message.audioStickerMessage : undefined)
            || (message?.groupStatusMessage)
            || (message?.questionReplyMessage)
            || (message?.botForwardedMessage)
            || (message?.statusMentionMessage)
            || (message?.groupStatusMessageV2)
            || (message?.pollCreationMessageV4)
            || (message?.associatedChildMessage)
            || (message?.groupMentionedMessage)
            || (message?.groupStatusMentionMessage)
            || (message?.viewOnceMessageV2Extension)
            || (message?.documentWithCaptionMessage)
            || (message?.pollCreationOptionImageMessage)
            || (message?.spoilerMessage)
            || (message?.audioStickerPackMessage)
            || (message?.newsletterScheduledMessage)
            || (message?.conditionalRevealMessage)
            || (message?.statusQuestionAnswerMessage)
            || (message?.statusQuotedMessage)
            || (message?.newsletterAdminProfileMessage)
            || (message?.newsletterAdminProfileStatusMessage)
            || (message?.botPlatformRegistrationSuccessMessage)
            || (message?.acp2SettingMessage)
            || (message?.botGroupParticipantMessage))
    }
}

const decryptEditMessageContent = async (editMessage, originalMessage) => {
    const secretEdit = editMessage?.message?.secretEncryptedMessage;
    const target = secretEdit?.targetMessageKey
    if (!secretEdit || !target?.id ||
        (secretEdit.secretEncType !== 2 && secretEdit.secretEncType !== 'MESSAGE_EDIT')) {
        return false
    }

    const originalMessageContent = originalMessage?.message ?? originalMessage
    const originalContent = normalizeMessageContent(originalMessageContent)
    const rawSecret = originalMessage?.messageContextInfo?.messageSecret ||
        originalMessageContent?.messageContextInfo?.messageSecret ||
        originalContent?.messageContextInfo?.messageSecret
    if (!rawSecret) {
        return false
    }

    const toBytes = (value) => {
        if (Buffer.isBuffer(value)) {
            return value
        }
        if (value instanceof Uint8Array) {
            return Buffer.from(value)
        }
        if (typeof value === 'string') {
            return Buffer.from(value, 'base64')
        }
        return undefined
    }
    const nonAD = jid => jid?.replace(/:\d+(?=@)/, '')
    // LID addressing: WhatsApp derives the edit key from the sender's LID, not the PN. The original message's key carries it
    // (remoteJidAlt in DMs, participantAlt in groups); the target key carries it too (participantAlt).
    const originalKey = originalMessage?.key
    const senderLid = originalKey?.fromMe === false ? nonAD(
        originalKey?.participantAlt ||
        (!originalKey?.participant && originalKey?.remoteJidAlt) ||
        target?.participantAlt ||
        undefined
    ) : nonAD(target?.participantAlt || undefined)
    const editorJid = nonAD(
        senderLid ||
        editMessage.key?.participantAlt ||
        editMessage.key?.participant ||
        editMessage.attrs?.from ||
        (!editMessage.key?.fromMe ? editMessage.key?.remoteJid : undefined)
    )
    const originalSenderJid = nonAD(
        target.fromMe
            ? editorJid
            : WABinary_1.isJidGroup(target.remoteJid)
                ? (target.participantAlt || target.participant)
                : (target.remoteJidAlt || target.remoteJid)
    )
    const messageSecret = toBytes(rawSecret)
    const encPayload = toBytes(secretEdit.encPayload)
    const encIv = toBytes(secretEdit.encIv)
    if (!editorJid || !originalSenderJid || !messageSecret || !encPayload || !encIv) {
        return false
    }

    const { hkdf, aesDecryptGCM } = crypto_2
    // Candidate HKDF infos: the LID pair first (what WhatsApp uses under LID addressing), then the plain-PN pair (pre-LID
    // behaviour). The first one whose GCM tag verifies wins.
    const pnEditorJid = nonAD(
        editMessage.key?.participant ||
        editMessage.attrs?.from ||
        (!editMessage.key?.fromMe ? editMessage.key?.remoteJid : undefined)
    )
    const pnOriginalSenderJid = nonAD(
        target.fromMe
            ? pnEditorJid
            : WABinary_1.isJidGroup(target.remoteJid)
                ? target.participant
                : target.remoteJid
    )
    const infoCandidates = []
    const pushInfo = (sender, editor) => {
        if (!sender || !editor) return
        const info = Buffer.concat([
            Buffer.from(target.id),
            Buffer.from(sender),
            Buffer.from(editor),
            Buffer.from('Message Edit')
        ]).toString('latin1')
        if (!infoCandidates.includes(info)) infoCandidates.push(info)
    }
    pushInfo(originalSenderJid, editorJid)
    pushInfo(pnOriginalSenderJid, pnEditorJid)
    let plaintext
    let lastErr
    for (const info of infoCandidates) {
        try {
            const key = await hkdf(messageSecret, 32, { info })
            plaintext = aesDecryptGCM(encPayload, key, encIv, Buffer.alloc(0))
            break
        } catch (err) {
            lastErr = err
        }
    }
    if (!plaintext) {
        return false
    }
    const decoded = WAProto_1.proto.Message.decode(plaintext)
    const editedContent = normalizeMessageContent(decoded.protocolMessage?.editedMessage ?? decoded)

    return editedContent || false
}

const decryptEditMessage = async (editMessage, originalMessage) => {
    const editedContent = await decryptEditMessageContent(editMessage, originalMessage)
    if (!editedContent) {
        return false
    }

    return editedContent.conversation ??
        editedContent?.extendedTextMessage?.text ??
        editedContent?.imageMessage?.caption ??
        editedContent?.videoMessage?.caption ??
        false
}

// Extract the true message content from a message Eg. extracts the inner message from a disappearing message/view once
// message
const extractMessageContent = (content) => {
    const extractFromButtonsMessage = (msg) => {
        if (!msg || typeof msg !== 'object') {
             return { conversation: '' }
         }
         const header = typeof msg.header === 'object' && msg.header !== null

        if (header ? msg.header?.imageMessage : msg.imageMessage) {
            return { imageMessage: header ? msg.header.imageMessage : msg.imageMessage }
        }

        else if (header ? msg.header?.documentMessage : msg.documentMessage) {
            return { documentMessage: header ? msg.header.documentMessage : msg.documentMessage }
        }

        else if (header ? msg.header?.videoMessage : msg.videoMessage) {
            return { videoMessage: header ? msg.header.videoMessage : msg.videoMessage }
        }

        else if (header ? msg.header?.locationMessage : msg.locationMessage) {
            return { locationMessage: header ? msg.header.locationMessage : msg.locationMessage }
        }

        else if (header ? msg.header?.productMessage : msg.productMessage) {
            return { productMessage: header ? msg.header.productMessage : msg.productMessage }
        }

        else {
            return {
               conversation: msg.contentText != null  ? msg.contentText   : (msg.hydratedContentText != null ? msg.hydratedContentText : msg.body && typeof msg.body === 'object' && msg.body.text != null ? msg.body.text : '')
              }
        }
    }

    content = normalizeMessageContent(content)

    if (content?.buttonsMessage) {
        return extractFromButtonsMessage(content.buttonsMessage)
    }

    if (content?.interactiveMessage) {
       const interactive = content.interactiveMessage
       return extractFromButtonsMessage(typeof interactive === 'object' && interactive !== null ? interactive : content)
    }

    if (content?.templateMessage?.interactiveMessageTemplate) {
        return extractFromButtonsMessage(content?.templateMessage?.interactiveMessageTemplate)
    }

    if (content?.templateMessage?.hydratedFourRowTemplate) {
        return extractFromButtonsMessage(content?.templateMessage?.hydratedFourRowTemplate)
    }

    if (content?.templateMessage?.hydratedTemplate) {
        return extractFromButtonsMessage(content?.templateMessage?.hydratedTemplate)
    }

    if (content?.templateMessage?.fourRowTemplate) {
        return extractFromButtonsMessage(content?.templateMessage?.fourRowTemplate)
    }

    return content
}

// الستيكر الصوتي: كيرجع الشكل المسطح { stickerMessage, audioMessage } من أي شكل يوصل بيه: - wrapper: {
// audioStickerMessage: { message: { stickerMessage: {..., audioMessage} } } } - direct:  { audioStickerMessage: { stickerMessage,…
const extractAudioStickerMessage = (content) => {
    if (!content) return undefined
    // Check the raw wrapper BEFORE normalize: normalize unwraps audioStickerMessage
    // and would drop a sibling audioMessage sitting next to asm.message.
    const rawAsm = content.audioStickerMessage
    const normalized = normalizeMessageContent(content) || content
    const asm = rawAsm || normalized.audioStickerMessage
    if (asm) {
        const inner = normalizeMessageContent(asm.message) || {}
        const stickerMessage = inner.stickerMessage || asm.stickerMessage || normalized.stickerMessage || content.stickerMessage
        const audioMessage = asm.audioMessage || inner.audioMessage || stickerMessage?.audioMessage
        if (!stickerMessage && !audioMessage) return undefined
        return { stickerMessage, audioMessage }
    }
    if (normalized.stickerMessage?.audioMessage) {
        return { stickerMessage: normalized.stickerMessage, audioMessage: normalized.stickerMessage.audioMessage }
    }
    return undefined
}

// Returns the device predicted by message ID
const getDevice = (id) => !id ? 'Unknown' :
    /^3A.{18}$/.test(id) || /^2A.{18}$/.test(id) ? 'iPhone' :
        /^3E.{20}$/.test(id) || /^3F.{18}$/.test(id)  ? 'PC' :
            /^(.{21}|.{32})$/.test(id) ? 'Android' :
               id.endsWith("ME2")  ?   'Baileys' :  'Unknown'

// Upserts a receipt in the message
const updateMessageWithReceipt = (msg, receipt) => {
    msg.userReceipt = msg.userReceipt || []
    const recp = msg.userReceipt.find(m => m.userJid === receipt.userJid)

    if (recp) {
        Object.assign(recp, receipt)
    }

    else {
        msg.userReceipt.push(receipt)
    }
}

// Update the message with a new reaction
const updateMessageWithReaction = (msg, reaction) => {
    const authorID = generics_1.getKeyAuthor(reaction.key)
    const reactions = (msg.reactions || [])
        .filter(r => generics_1.getKeyAuthor(r.key) !== authorID)

    reaction.text = reaction.text || ''
    reactions.push(reaction)
    msg.reactions = reactions
}

// Update the message with a new poll update
const updateMessageWithPollUpdate = (msg, update) => {
    const authorID = generics_1.getKeyAuthor(update.pollUpdateMessageKey)
    const votes = (msg.pollUpdates || [])
        .filter(r => generics_1.getKeyAuthor(r.pollUpdateMessageKey) !== authorID)

    if (update.vote?.selectedOptions?.length) {
        votes.push(update)
    }

    msg.pollUpdates = votes
}

// Update the message with a new event response
const updateMessageWithEventResponse = (msg, update) => {
    const authorID = generics_1.getKeyAuthor(update.eventResponseMessageKey)
    const responses = (msg.eventResponses || [])
        .filter(r => generics_1.getKeyAuthor(r.eventResponseMessageKey) !== authorID)

    responses.push(update)
    msg.eventResponses = responses
}

// Aggregates all poll updates in a poll.
function getAggregateVotesInPollMessage({ message, pollUpdates }, meId) {
    message = normalizeMessageContent(message)

    const opts = message?.pollCreationMessage?.options ||
        message?.pollCreationMessageV2?.options ||
        message?.pollCreationMessageV3?.options ||
        message?.pollCreationMessageV4?.options ||
        message?.pollCreationMessageV5?.options ||
        message?.pollCreationMessageV6?.options ||
        []

    const voteHashMap = opts.reduce((acc, opt) => {
        const stored = opt.optionHash
        const hash = (stored && /^[0-9a-f]{64}$/i.test(String(stored))
            ? Buffer.from(String(stored), 'hex')
            : stored instanceof Uint8Array && stored.length === 32
                ? Buffer.from(stored)
                : crypto_2.sha256(Buffer.from(opt.optionName || ''))).toString('hex')
        acc[hash] = {
            name: opt.optionName || '',
            voters: []
        }

        return acc
    }, {})

    const latestByAuthor = new Map()
    for (const u of pollUpdates || []) latestByAuthor.set(generics_1.getKeyAuthor(u.pollUpdateMessageKey, meId), u)
    for (const update of latestByAuthor.values()) {
        const { vote } = update

        if (!vote) {
            continue
        }

        for (const option of vote.selectedOptions || []) {
            const hash = (typeof option === 'string' ? Buffer.from(option, 'base64') : Buffer.from(option)).toString('hex')
            let data = voteHashMap[hash]

            if (!data) {
                voteHashMap[hash] = {
                    name: 'Unknown',
                    voters: []
                }

                data = voteHashMap[hash]
            }

            const voter = generics_1.getKeyAuthor(update.pollUpdateMessageKey, meId)
            const voterNorm = voter ? WABinary_1.jidNormalizedUser(voter) : voter
            if (!voteHashMap[hash].voters.some(v => (v ? WABinary_1.jidNormalizedUser(v) : v) === voterNorm)) {
                voteHashMap[hash].voters.push(voter)
            }
        }
    }

    return Object.values(voteHashMap)
}

// Aggregates all event responses in an event message.
function getAggregateResponsesInEventMessage({ eventResponses } = {}, meLid) {
    const responseTypes = ['GOING', 'NOT_GOING', 'MAYBE']
    const responseMap = {}

    for (const type of responseTypes) {
        responseMap[type] = {
            response: type,
            responders: []
        }
    }

    const latestEventByAuthor = new Map()
    for (const u of eventResponses || []) latestEventByAuthor.set(generics_1.getKeyAuthor(u.eventResponseMessageKey, meLid), u)
    for (const update of latestEventByAuthor.values()) {
        const { response } = update.response || 0
        const responseType = typeof response === 'string' ? response : WAProto_1.proto.Message.EventResponseMessage.EventResponseType[response]
        if (responseType !== 'UNKNOWN' && responseMap[responseType]) {
            responseMap[responseType].responders.push(generics_1.getKeyAuthor(update.eventResponseMessageKey, meLid))
        }
    }

    return Object.values(responseMap)
}

// Given a list of message keys, aggregates them by chat & sender. Useful for sending read receipts in bulk
const aggregateMessageKeysNotFromMe = (keys) => {
    const keyMap = {}

    for (const { remoteJid, id, participant, fromMe } of keys) {
        if (!fromMe) {
            const uqKey = `${remoteJid}:${participant || ''}`

            if (!keyMap[uqKey]) {
                keyMap[uqKey] = {
                    jid: remoteJid,
                    participant: participant,
                    messageIds: []
                }
            }

            keyMap[uqKey].messageIds.push(id)
        }
    }

    return Object.values(keyMap)
}

const REUPLOAD_REQUIRED_STATUS = [410, 404]

// Downloads the given message. Throws an error if it's not a media message
const downloadMediaMessage = async (message, type, options, ctx) => {
    // reupload (410/404) wiring: explicit ctx wins, then a reuploadRequest / updateMediaMessage passed in download options
    // (message.download({ reuploadRequest: sock.updateMediaMessage })), so callers that never built a ctx still get the retry…
    const reuploadRequest = ctx?.reuploadRequest ?? options?.reuploadRequest ?? options?.updateMediaMessage ?? ctx?.updateMediaMessage
    // channel media has no mediaKey, and a re-upload request is encrypted
    // with it, so an expired channel file cannot be re-uploaded (#3293)
    const isChannel = !!WABinary_1.isJidNewsletter(message.key?.remoteJid ?? undefined)
    const result = await downloadMsg().catch(async (error) => {
        // the media fetch throws a Boom, which carries the HTTP status on output.statusCode
        const status = error?.output?.statusCode ?? error?.status ?? error?.response?.status
        if (!isChannel && typeof reuploadRequest === 'function' &&
            (typeof status === 'number' && REUPLOAD_REQUIRED_STATUS.includes(status))) {
            ;(ctx?.logger ?? options?.logger)?.info?.({ key: message.key }, 'sending reupload media request...')

            // request reupload (once; a second 410 surfaces to the caller)
            const updated = await reuploadRequest(message)
            if (updated && typeof updated === 'object' && updated.message) {
                message = updated
            }

            const result = await downloadMsg()

            return result
        }

        throw error
    })

    return result

    async function downloadMsg() {
        const mContent = extractMessageContent(message.message)

        if (!mContent) {
            throw new boom_1.Boom('No message present', { statusCode: 400, data: message })
        }

        const audioSticker = extractAudioStickerMessage(mContent)
        const isUsableMedia = (media) => media && typeof media === 'object' &&
            ('url' in media || 'directPath' in media || 'thumbnailDirectPath' in media)
        const audioStickerMedia = isUsableMedia(audioSticker?.stickerMessage)
            ? audioSticker.stickerMessage
            : isUsableMedia(audioSticker?.audioMessage) ? audioSticker.audioMessage : null
        const contentType = audioStickerMedia
            ? audioStickerMedia === audioSticker.stickerMessage ? 'stickerMessage' : 'audioMessage'
            : getContentType(mContent)
        let mediaType = contentType?.replace('Message', '')
        let media = audioStickerMedia || (
            contentType === 'productMessage' ? mContent[contentType]?.product?.productImage : mContent[contentType]
        )
        if (contentType === 'invoiceMessage' && media?.attachmentDirectPath) {
            media = { directPath: media.attachmentDirectPath, mediaKey: media.attachmentMediaKey }
            mediaType = media.attachmentType === 1 ? 'document' : 'image'
        }
        if (contentType === 'musicMessage' && media?.embeddedMusic?.artworkDirectPath) {
            media = { directPath: media.embeddedMusic.artworkDirectPath, mediaKey: media.embeddedMusic.artworkMediaKey }
            mediaType = 'image'
        }
        if (contentType === 'sendPaymentMessage' && media?.background?.mediaData?.directPath) {
            media = media.background.mediaData
            mediaType = 'payment-bg-image'
        }

        if (!media || typeof media !== 'object' || (!('url' in media) && !('directPath' in media) && !('thumbnailDirectPath' in media))) {
            throw new boom_1.Boom(`"${contentType}" message is not a media message`)
        }

        let download

        if (contentType === 'stickerPackMessage') mediaType = 'sticker-pack'
        if (contentType === 'ptvMessage') mediaType = 'video'
        if (contentType === 'instantImageMessage') mediaType = 'image'
        if (contentType === 'instantVideoMessage') mediaType = 'video'
        if ('thumbnailDirectPath' in media && !('url' in media) && !(media.directPath)) {
            download = {
                directPath: media.thumbnailDirectPath,
                mediaKey: media.mediaKey,
                fileSha256: media.thumbnailSha256
            }
            mediaType = 'thumbnail-link'
        }

        else {
            download = media
        }

        const stream = await messages_media_1.downloadContentFromMessage(download, mediaType, {
            ...options,
            // channel media has no key; anywhere else keep the caller's choice
            allowUnencrypted: isChannel ? true : options?.allowUnencrypted
        })

        if (type === 'buffer') {
            const bufferArray = []

            for await (const chunk of stream) {
                bufferArray.push(chunk)
            }

            return Buffer.concat(bufferArray)
        }

        return stream
    }
}

// Checks whether the given message is a media message if it is returns the inner content
const assertMediaContent = (content) => {
    content = extractMessageContent(content)

    const mediaContent = content?.documentMessage
        || content?.imageMessage
        || content?.videoMessage
        || content?.ptvMessage
        || content?.audioMessage
        || content?.stickerMessage
        || content?.stickerPackMessage
        || content?.instantImageMessage
        || content?.instantVideoMessage
        || content?.productMessage?.product?.productImage
        || extractAudioStickerMessage(content)?.audioMessage
        || extractAudioStickerMessage(content)?.stickerMessage

    if (!mediaContent) {
        throw new boom_1.Boom('given message is not a media message', { statusCode: 400, data: content })
    }
    return mediaContent
}

// this is an experimental patch to make buttons work Don't know how it works, but it does for now
const patchMessageForMdIfRequired = (message) => {
    if (message?.buttonsMessage ||
        message?.templateMessage ||
        message?.listMessage ||
        message?.interactiveMessage?.nativeFlowMessage
    ) {
        message = {
            viewOnceMessageV2Extension: {
                message: {
                    messageContextInfo: {
                        deviceListMetadataVersion: 2,
                        deviceListMetadata: {}
                    },
                    ...message
                }
            }
        }
    }
    return message
}

const shouldIncludeBizBinaryNode = (message) => !!(message.buttonsMessage ||
    message.listMessage ||
    message.templateMessage ||
    (message.interactiveMessage &&
        (message.interactiveMessage.nativeFlowMessage || message.interactiveMessage.carouselMessage)));

module.exports = {
    extractUrlFromText,
    generateLinkPreviewIfRequired,
    prepareWAMessageMedia,
    generateWAMessageFromImagePoll,
    prepareAlbumMessageContent,
    prepareDisappearingMessageSettingContent,
    generateForwardMessageContent,
    generateWAMessageContent,
    generatePollUpdateMessage,
    generateEventResponseMessage,
    buildEventEditMessage,
    generateWAMessageFromContent,
    generateWAMessage,
    getContentType,
    normalizeMessageContent,
    decryptEditMessage,
    decryptEditMessageContent,
    extractMessageContent,
    extractAudioStickerMessage,
    getStickerReaction,
    getDevice,
    updateMessageWithReceipt,
    updateMessageWithReaction,
    updateMessageWithPollUpdate,
    updateMessageWithEventResponse,
    getAggregateVotesInPollMessage,
    getAggregateResponsesInEventMessage,
    aggregateMessageKeysNotFromMe,
    downloadMediaMessage,
    assertMediaContent,
    patchMessageForMdIfRequired,
    shouldIncludeBizBinaryNode,
    normalizeCopyCode,
    hasNonNullishProperty
}
