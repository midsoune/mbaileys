// .
"use strict"

const fs = require('fs').promises
const { Boom } = require('@hapi/boom')
const WAProto = require('../../WAProto')
const messagesMedia = require('./messages-media')
const generics = require('./generics')

const proto = WAProto.proto

// A theme stamped more than this far in the future is ignored on receive:
// a forged/skewed clock must not pin a chat theme ahead of real changes.
const CHAT_THEME_FUTURE_TOLERANCE_MS = 5 * 60 * 1000

const badRequest = message => new Boom(message, { statusCode: 400 })

const assertThemeScope = scope => {
    if (scope === 'me') {
        throw new Error('Client-only chat theme changes are not supported by this API. No message was sent.')
    }
    if (scope !== undefined && scope !== 'everyone') {
        throw badRequest("Chat theme scope must be 'everyone' or 'me'.")
    }
}

// Chat themes exist only for 1:1 and group chats. Newsletters, status and
// broadcast lists have no shared theme surface, so sending one there is a
// caller error (400) and receiving one is ignored.
const isChatThemeEligibleJid = jid =>
    typeof jid === 'string' && !!jid.trim() &&
    !jid.endsWith('@newsletter') &&
    !jid.endsWith('@broadcast')

const assertChatThemeEligible = jid => {
    if (typeof jid !== 'string' || !jid.trim()) {
        throw badRequest('Chat theme changes require a destination JID.')
    }
    if (jid === 'status@broadcast' || jid.endsWith('@broadcast')) {
        throw badRequest('Chat themes cannot be set on status or broadcast chats.')
    }
    if (jid.endsWith('@newsletter')) {
        throw badRequest('Chat themes cannot be set on newsletters.')
    }
    return jid
}

const assertDimLevel = (dimLevel, label = 'dimLevel') => {
    if (typeof dimLevel !== 'number' || !Number.isFinite(dimLevel) || dimLevel < 0 || dimLevel > 1) {
        throw badRequest(`${label} must be a finite number between 0 and 1.`)
    }
    return dimLevel
}

const resolveDimLevel = (wallpaper, theme) => {
    if (wallpaper.dimLevel != null) {
        return assertDimLevel(wallpaper.dimLevel)
    }
    if (wallpaper.opacity != null) {
        if (typeof wallpaper.opacity !== 'number' || !Number.isFinite(wallpaper.opacity) ||
            wallpaper.opacity < 0 || wallpaper.opacity > 100) {
            throw badRequest('opacity must be a finite number between 0 and 100.')
        }
        return wallpaper.opacity / 100
    }
    if (theme?.dimLevel != null) {
        return assertDimLevel(theme.dimLevel)
    }
    return 0
}

const assertNonEmptyId = (value, label) => {
    if (typeof value !== 'string' || !value.trim()) {
        throw badRequest(`${label} must be a non-empty string.`)
    }
    return value.trim()
}

const makeThemeMessage = setting => ({
    protocolMessage: {
        type: proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING,
        chatThemeSetting: proto.Message.ChatThemeSetting.fromObject(setting)
    }
})

const relayThemeSetting = async (sock, jid, setting, options = {}) => {
    if (!sock || typeof sock.relayMessage !== 'function') {
        throw new TypeError('Chat theme changes require a connected socket.')
    }
    assertChatThemeEligible(jid)

    const message = makeThemeMessage({
        settingTimestampMs: options.settingTimestampMs ?? Date.now(),
        ...setting
    })
    const messageId = options.messageId || generics.generateMessageID(sock.user?.id)
    await sock.relayMessage(jid, message, {
        messageId,
        additionalAttributes: { type: 'media' }
    })

    return {
        key: { remoteJid: jid, fromMe: true, id: messageId },
        message,
        submissionStatus: 'written',
        serverOutcome: 'unconfirmed'
    }
}

const cleanEncryptedMedia = async (upload, primaryError) => {
    if (!upload?.encFilePath) {
        return
    }
    try {
        await fs.unlink(upload.encFilePath)
    }
    catch (cleanupError) {
        if (cleanupError.code === 'ENOENT') {
            return
        }
        if (primaryError) {
            throw new AggregateError([primaryError, cleanupError], 'Wallpaper upload failed and its temporary file could not be removed.')
        }
        throw cleanupError
    }
}

// Baileys media convention, same as { image: Buffer } / { image: { url } }:
// a wallpaper is a Buffer, { url: 'https://...' } / { url: './file.jpg' },
// a plain URL/path string, or a previously uploaded object to reuse.
// { wallpaper: <any of those> } is accepted everywhere too.
const unwrapWallpaper = wallpaper =>
    (wallpaper && typeof wallpaper === 'object' && !Buffer.isBuffer(wallpaper) &&
        'wallpaper' in wallpaper && wallpaper.wallpaper != null)
        ? wallpaper.wallpaper
        : wallpaper

const uploadWallpaper = async (sock, image, options = {}) => {
    image = unwrapWallpaper(image)
    if (!sock || typeof sock.waUploadToServer !== 'function') {
        throw badRequest('Wallpaper changes require a connected socket with media upload support.')
    }
    if (!Buffer.isBuffer(image) && typeof image !== 'string' && !(image && typeof image.url === 'string' && image.url.trim())) {
        throw badRequest('wallpaper must be a Buffer or { url } (URL or local file path), like Baileys image media.')
    }
    if (typeof image === 'string' && !image.trim()) {
        throw badRequest('wallpaper must be a Buffer or { url } (URL or local file path), like Baileys image media.')
    }
    if (options.mediaUploadTimeoutMs !== undefined &&
        (!Number.isFinite(options.mediaUploadTimeoutMs) || options.mediaUploadTimeoutMs <= 0)) {
        throw badRequest('mediaUploadTimeoutMs must be a positive finite number.')
    }
    const dimLevel = assertDimLevel(options.dimLevel ?? 0)

    const media = Buffer.isBuffer(image) ? image : typeof image === 'string' ? { url: image } : image
    const upload = await messagesMedia.encryptedStream(media, 'chat-wallpaper-image', {
        logger: options.logger || sock.logger,
        opts: options.mediaOptions || sock.options
    })
    let primaryError
    try {
        const uploaded = await sock.waUploadToServer(upload.encFilePath, {
            mediaType: 'chat-wallpaper-image',
            fileEncSha256B64: upload.fileEncSha256.toString('base64'),
            timeoutMs: options.mediaUploadTimeoutMs
        })
        if (!uploaded?.directPath) {
            throw new Error('Wallpaper upload returned no directPath.')
        }
        return {
            directPath: uploaded.directPath,
            mediaKey: upload.mediaKey,
            fileEncSha256: upload.fileEncSha256,
            fileSha256: upload.fileSha256,
            dimLevel
        }
    }
    catch (error) {
        primaryError = error
        throw error
    }
    finally {
        await cleanEncryptedMedia(upload, primaryError)
    }
}

// --- shared theme parsing (sendMessage chatTheme + setChatTheme*) ---

// Strict ARGB: a 0xAARRGGBB / 0xRRGGBB integer, or '#RRGGBB' / '#AARRGGBB'
// (the '#' / '0x' prefix is optional). Anything else is a caller error
// instead of silently falling back to white/black.
const hexToArgb = (value, label = 'color') => {
    if (typeof value === 'number') {
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
            throw badRequest(`${label} must be an ARGB integer between 0 and 0xffffffff, or a '#RRGGBB'/'#AARRGGBB' string.`)
        }
        return (value <= 0xffffff ? (0xff000000 | value) : value) >>> 0
    }
    if (typeof value === 'string') {
        const hex = value.trim().replace(/^#/, '').replace(/^0x/i, '')
        if (/^[0-9a-f]{6}$/i.test(hex)) {
            return (0xff000000 | parseInt(hex, 16)) >>> 0
        }
        if (/^[0-9a-f]{8}$/i.test(hex)) {
            return parseInt(hex, 16) >>> 0
        }
    }
    throw badRequest(`${label} must be an ARGB integer between 0 and 0xffffffff, or a '#RRGGBB'/'#AARRGGBB' string.`)
}

const isUploadableImage = image =>
    Buffer.isBuffer(image) ||
    (typeof image === 'string' && !!image.trim()) ||
    !!(image && typeof image.url === 'string' && image.url.trim())

// A previously uploaded wallpaper can be reused in any chat without
// re-uploading: pass the object uploadChatWallpaper returned (or the
// customImage from a received chat-theme.update) as-is. mediaKey and the
// hashes accept Buffer/Uint8Array or base64, so a JSON-persisted upload
// (base64 strings) works too. Verified strictly: a missing/short mediaKey
// would send a wallpaper nobody can decrypt.
const toKeyBytes = (value, label, required) => {
    if (value == null) {
        if (required) {
            throw badRequest(`${label} is required to reuse an uploaded wallpaper.`)
        }
        return undefined
    }
    let bytes
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
        bytes = Buffer.from(value)
    }
    else if (typeof value === 'string' && value.trim()) {
        bytes = Buffer.from(value.trim(), 'base64')
        // Buffer.from ignores invalid base64 chars; round-trip to catch them
        if (bytes.toString('base64').replace(/=+$/, '') !== value.trim().replace(/=+$/, '')) {
            throw badRequest(`${label} must be 32 bytes (Buffer, Uint8Array, or base64).`)
        }
    }
    else {
        throw badRequest(`${label} must be 32 bytes (Buffer, Uint8Array, or base64).`)
    }
    if (bytes.length !== 32) {
        throw badRequest(`${label} must be 32 bytes (Buffer, Uint8Array, or base64).`)
    }
    return bytes
}

const normalizeUploadedWallpaper = (customImage, options = {}) => {
    if (!customImage || typeof customImage !== 'object' || Buffer.isBuffer(customImage) ||
        typeof customImage.directPath !== 'string' || !customImage.directPath.trim()) {
        throw badRequest('wallpaper must be a Buffer, { url }, or a previously uploaded wallpaper object { directPath, mediaKey, fileEncSha256?, fileSha256?, dimLevel? }.')
    }
    const dimLevel = options.dimLevel ?? customImage.dimLevel ?? 0
    return {
        directPath: customImage.directPath.trim(),
        mediaKey: toKeyBytes(customImage.mediaKey, 'wallpaper.mediaKey', true),
        fileEncSha256: toKeyBytes(customImage.fileEncSha256, 'wallpaper.fileEncSha256'),
        fileSha256: toKeyBytes(customImage.fileSha256, 'wallpaper.fileSha256'),
        dimLevel: assertDimLevel(dimLevel, 'wallpaper.dimLevel')
    }
}

const isUploadedWallpaper = image =>
    !!(image && typeof image === 'object' && !Buffer.isBuffer(image) &&
        typeof image.directPath === 'string' && image.directPath.trim())

const resolveCustomImage = async (sock, customImage, options) => {
    customImage = unwrapWallpaper(customImage)
    // { type: 'custom', image: Buffer|{url}|uploaded } (original PR shape)
    if (customImage && typeof customImage === 'object' && !Buffer.isBuffer(customImage) &&
        customImage.type === 'custom') {
        customImage = customImage.image ?? customImage.wallpaper ??
            (customImage.url != null ? { url: customImage.url } : customImage.uploaded)
    }
    if (isUploadedWallpaper(customImage)) {
        return normalizeUploadedWallpaper(customImage, options)
    }
    if (isUploadableImage(customImage)) {
        return uploadWallpaper(sock, customImage, {
            ...options,
            dimLevel: options.dimLevel ?? customImage.dimLevel
        })
    }
    throw badRequest('wallpaper must be a Buffer, { url }, or a previously uploaded wallpaper object { directPath, mediaKey, fileEncSha256?, fileSha256?, dimLevel? }.')
}

// theme.wallpaper is the primary field (Baileys style); the older
// customImage/solidColor/stockImage/animatedWallpaper/defaultWallpaper
// fields stay as aliases. wallpaper forms:
//   Buffer | { url } | 'url-or-path' | uploaded object  -> custom image
//   { type: 'custom', image: Buffer|{url}|uploaded }
//   { type: 'solid', color|colorLight/colorDark, isDoodleEnabled? }
//   { type: 'stock', id, dimLevel? } / { type: 'animated', id, dimLevel? }
//   { type: 'default', isDoodleEnabled? }
const normalizeWallpaperField = theme => {
    if (theme.wallpaper == null) {
        return theme
    }
    const wallpaper = theme.wallpaper
    const rest = { ...theme }
    delete rest.wallpaper
    if (Buffer.isBuffer(wallpaper) || typeof wallpaper === 'string' ||
        isUploadedWallpaper(wallpaper) || isUploadableImage(wallpaper)) {
        if (rest.customImage != null) {
            throw badRequest('Use either wallpaper or customImage, not both.')
        }
        return { ...rest, customImage: wallpaper }
    }
    if (!wallpaper || typeof wallpaper !== 'object' || Array.isArray(wallpaper)) {
        throw badRequest('wallpaper must be a Buffer, { url }, an uploaded object, or { type: "custom"|"solid"|"stock"|"animated"|"default", ... }.')
    }
    switch (wallpaper.type) {
        case 'custom':
            if (rest.customImage != null) {
                throw badRequest('Use either wallpaper or customImage, not both.')
            }
            return { ...rest, customImage: wallpaper }
        case 'solid':
            return { ...rest, solidColor: wallpaper }
        case 'stock':
            return { ...rest, stockImage: { stockImageId: wallpaper.id ?? wallpaper.stockImageId, dimLevel: wallpaper.dimLevel, opacity: wallpaper.opacity } }
        case 'animated':
            return { ...rest, animatedWallpaper: { animatedWallpaperId: wallpaper.id ?? wallpaper.animatedWallpaperId, dimLevel: wallpaper.dimLevel, opacity: wallpaper.opacity } }
        case 'default':
            return { ...rest, defaultWallpaper: { isDoodleEnabled: wallpaper.isDoodleEnabled ?? wallpaper.doodle ?? true } }
        case undefined:
            if (wallpaper.stockImageId != null || wallpaper.animatedWallpaperId != null) {
                return { ...rest, ...(wallpaper.stockImageId != null
                    ? { stockImage: wallpaper } : { animatedWallpaper: wallpaper }) }
            }
            if (wallpaper.color != null || wallpaper.colorLight != null || wallpaper.colorDark != null ||
                wallpaper.backgroundLightArgb != null || wallpaper.backgroundDarkArgb != null) {
                return { ...rest, solidColor: wallpaper }
            }
            throw badRequest('wallpaper object requires type: "custom"|"solid"|"stock"|"animated"|"default", or Buffer/{ url }/uploaded form.')
        default:
            throw badRequest('wallpaper.type must be "custom", "solid", "stock", "animated", or "default".')
    }
}

const buildThemeSetting = async (sock, theme, options = {}) => {
    // chatTheme: false (and setChatTheme(jid, false)) clears the theme
    if (theme === false) {
        return { clearTheme: true }
    }
    if (typeof theme === 'string') {
        theme = { colorSchemeId: theme }
    }
    if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
        throw badRequest('chatTheme requires a theme object, a colorSchemeId string, or false to clear.')
    }
    if (theme.dimLevel != null) {
        assertDimLevel(theme.dimLevel)
    }
    theme = normalizeWallpaperField(theme)

    const setting = {}
    if (theme.clearTheme != null) {
        if (typeof theme.clearTheme !== 'boolean') {
            throw badRequest('clearTheme must be a boolean.')
        }
        if (theme.clearTheme) {
            setting.clearTheme = true
        }
    }
    if (theme.colorSchemeId != null || theme.chatThemeId != null) {
        const raw = theme.colorSchemeId != null
            ? assertNonEmptyId(theme.colorSchemeId, 'colorSchemeId')
            : assertNonEmptyId(theme.chatThemeId, 'chatThemeId')
        setting.colorSchemeId = theme.colorSchemeId != null || raw.includes('@') ? raw : `${raw}@Tonal`
    }
    if (theme.defaultWallpaper != null) {
        const defaultWallpaper = typeof theme.defaultWallpaper === 'boolean'
            ? { isDoodleEnabled: theme.defaultWallpaper }
            : theme.defaultWallpaper
        if (!defaultWallpaper || typeof defaultWallpaper !== 'object' ||
            (defaultWallpaper.isDoodleEnabled != null && typeof defaultWallpaper.isDoodleEnabled !== 'boolean')) {
            throw badRequest('defaultWallpaper must be a boolean or { isDoodleEnabled: boolean }.')
        }
        setting.defaultWallpaper = proto.Message.ChatDefaultWallpaper.fromObject({
            isDoodleEnabled: defaultWallpaper.isDoodleEnabled ?? true
        })
    }
    if (theme.solidColor != null) {
        const solidColor = typeof theme.solidColor === 'object' && !Array.isArray(theme.solidColor)
            ? theme.solidColor
            : { color: theme.solidColor }
        const light = solidColor.backgroundLightArgb ?? solidColor.colorLight ?? solidColor.color
        const dark = solidColor.backgroundDarkArgb ?? solidColor.colorDark ?? solidColor.color
        if (light == null && dark == null) {
            throw badRequest('solidColor requires a color (color, colorLight/colorDark, or backgroundLightArgb/backgroundDarkArgb).')
        }
        if (solidColor.isDoodleEnabled != null && typeof solidColor.isDoodleEnabled !== 'boolean') {
            throw badRequest('solidColor.isDoodleEnabled must be a boolean.')
        }
        const solid = {
            backgroundLightArgb: hexToArgb(light ?? dark, 'solidColor.backgroundLightArgb'),
            backgroundDarkArgb: hexToArgb(dark ?? light, 'solidColor.backgroundDarkArgb'),
            isDoodleEnabled: solidColor.isDoodleEnabled ?? false
        }
        const doodleLight = solidColor.doodleLightArgb ?? solidColor.doodleColorLight
        const doodleDark = solidColor.doodleDarkArgb ?? solidColor.doodleColorDark
        if (doodleLight != null) {
            solid.doodleLightArgb = hexToArgb(doodleLight, 'solidColor.doodleLightArgb')
        }
        if (doodleDark != null) {
            solid.doodleDarkArgb = hexToArgb(doodleDark, 'solidColor.doodleDarkArgb')
        }
        setting.solidColor = proto.Message.ChatSolidColorWallpaper.fromObject(solid)
    }
    if (theme.stockImage != null) {
        const wallpaper = typeof theme.stockImage === 'string' ? { stockImageId: theme.stockImage } : theme.stockImage
        if (!wallpaper || typeof wallpaper !== 'object') {
            throw badRequest('stockImage must be an id string or { stockImageId, dimLevel }.')
        }
        setting.stockImage = proto.Message.ChatStockImageWallpaper.fromObject({
            stockImageId: assertNonEmptyId(wallpaper.stockImageId ?? wallpaper.id, 'stockImage.stockImageId'),
            dimLevel: resolveDimLevel(wallpaper, theme)
        })
    }
    if (theme.animatedWallpaper != null) {
        const wallpaper = typeof theme.animatedWallpaper === 'string'
            ? { animatedWallpaperId: theme.animatedWallpaper }
            : theme.animatedWallpaper
        if (!wallpaper || typeof wallpaper !== 'object') {
            throw badRequest('animatedWallpaper must be an id string or { animatedWallpaperId, dimLevel }.')
        }
        setting.animatedWallpaper = proto.Message.ChatAnimatedWallpaper.fromObject({
            animatedWallpaperId: assertNonEmptyId(wallpaper.animatedWallpaperId ?? wallpaper.id, 'animatedWallpaper.animatedWallpaperId'),
            dimLevel: resolveDimLevel(wallpaper, theme)
        })
    }
    if (theme.customImage != null) {
        const customOptions = { ...options }
        if (customOptions.dimLevel == null && theme.dimLevel != null) {
            customOptions.dimLevel = theme.dimLevel
        }
        if (customOptions.dimLevel == null && theme.customImage && typeof theme.customImage === 'object' &&
            !Buffer.isBuffer(theme.customImage) && theme.customImage.dimLevel != null) {
            customOptions.dimLevel = assertDimLevel(theme.customImage.dimLevel, 'wallpaper.dimLevel')
        }
        setting.customImage = await resolveCustomImage(sock, theme.customImage, customOptions)
    }
    if (Object.keys(setting).length === 0) {
        throw badRequest('chatTheme requires a color scheme, wallpaper, or clearTheme setting')
    }
    return setting
}

const setChatTheme = async (sock, jid, theme, options = {}) => {
    assertThemeScope(options.scope)
    assertChatThemeEligible(jid)
    const setting = await buildThemeSetting(sock, theme, options)
    return relayThemeSetting(sock, jid, setting, options)
}

const setChatBubbles = async (sock, jid, colorSchemeId, options = {}) => {
    assertThemeScope(options.scope)
    assertChatThemeEligible(jid)
    return relayThemeSetting(sock, jid, {
        colorSchemeId: assertNonEmptyId(colorSchemeId, 'colorSchemeId')
    }, options)
}

const setChatWallpaper = async (sock, jid, image, options = {}) => {
    assertThemeScope(options.scope)
    assertChatThemeEligible(jid)
    image = unwrapWallpaper(image)
    if (image === null || image === false) {
        return relayThemeSetting(sock, jid, {
            defaultWallpaper: { isDoodleEnabled: options.isDoodleEnabled ?? true }
        }, options)
    }
    if (isUploadedWallpaper(image)) {
        return relayThemeSetting(sock, jid, { customImage: normalizeUploadedWallpaper(image, options) }, options)
    }
    if (isUploadableImage(image)) {
        const customImage = await uploadWallpaper(sock, image, options)
        return relayThemeSetting(sock, jid, { customImage }, options)
    }
    if (image && typeof image === 'object') {
        const setting = await buildThemeSetting(sock, { wallpaper: image }, options)
        return relayThemeSetting(sock, jid, setting, options)
    }
    throw badRequest('wallpaper must be a Buffer, { url }, a wallpaper object, or null to reset.')
}

// --- receiving ---

const toMillis = value => {
    if (value == null) {
        return undefined
    }
    const num = typeof value === 'object' && typeof value.toNumber === 'function'
        ? value.toNumber()
        : Number(value)
    return Number.isFinite(num) && num > 0 ? num : undefined
}

const unwrapContent = content => {
    let current = content
    for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
        const inner = current.ephemeralMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message ||
            current.viewOnceMessageV2Extension?.message ||
            current.deviceSentMessage?.message ||
            current.documentWithCaptionMessage?.message
        if (!inner) {
            break
        }
        current = inner
    }
    return current
}

const isValidReceivedSetting = setting => {
    if (setting.colorSchemeId != null &&
        (typeof setting.colorSchemeId !== 'string' || !setting.colorSchemeId.trim())) {
        return false
    }
    for (const field of ['stockImage', 'animatedWallpaper', 'customImage']) {
        const dimLevel = setting[field]?.dimLevel
        if (dimLevel != null &&
            (typeof dimLevel !== 'number' || !Number.isFinite(dimLevel) || dimLevel < 0 || dimLevel > 1)) {
            return false
        }
    }
    if (setting.stockImage && !String(setting.stockImage.stockImageId || '').trim()) {
        return false
    }
    if (setting.animatedWallpaper && !String(setting.animatedWallpaper.animatedWallpaperId || '').trim()) {
        return false
    }
    return !!(
        setting.clearTheme ||
        setting.colorSchemeId ||
        setting.defaultWallpaper ||
        setting.solidColor ||
        setting.stockImage ||
        setting.animatedWallpaper ||
        setting.customImage
    )
}

/**
 * Parse a received CHAT_THEME_SETTING protocol message.
 * Returns null for anything that is not an applicable theme change:
 * other message types, newsletter/status/broadcast chats, malformed
 * settings, and settings stamped more than 5 minutes in the future.
 * Accepts a WebMessageInfo, a message content object, or a protocolMessage.
 */
const getChatThemeChange = (message, options = {}) => {
    if (!message || typeof message !== 'object') {
        return null
    }
    const key = message.key || {}
    const content = unwrapContent(message.message || message)
    const protocolMessage = content?.protocolMessage ||
        (content?.type === proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING ? content : undefined)
    if (!protocolMessage ||
        protocolMessage.type !== proto.Message.ProtocolMessage.Type.CHAT_THEME_SETTING) {
        return null
    }
    const setting = protocolMessage.chatThemeSetting
    if (!setting || typeof setting !== 'object' || !isValidReceivedSetting(setting)) {
        return null
    }
    const jid = key.remoteJid
    if (jid != null && !isChatThemeEligibleJid(jid)) {
        return null
    }
    const settingTimestampMs = toMillis(setting.settingTimestampMs) ??
        (toMillis(message.messageTimestamp) != null ? toMillis(message.messageTimestamp) * 1000 : undefined)
    const now = options.now ?? Date.now()
    if (settingTimestampMs != null && settingTimestampMs > now + CHAT_THEME_FUTURE_TOLERANCE_MS) {
        return null
    }
    const author = key.fromMe
        ? (options.meId || key.participant || jid)
        : (key.participant || jid)
    return {
        id: jid,
        jid,
        author,
        authorPn: key.participantAlt,
        fromMe: !!key.fromMe,
        key,
        settingTimestampMs,
        clearTheme: !!setting.clearTheme,
        colorSchemeId: setting.colorSchemeId || undefined,
        defaultWallpaper: setting.defaultWallpaper || undefined,
        solidColor: setting.solidColor || undefined,
        stockImage: setting.stockImage || undefined,
        animatedWallpaper: setting.animatedWallpaper || undefined,
        customImage: setting.customImage || undefined,
        wallpaper: setting.customImage || setting.stockImage ||
            setting.animatedWallpaper || setting.solidColor ||
            setting.defaultWallpaper || undefined,
        chatThemeSetting: setting,
        message
    }
}

module.exports = {
    CHAT_THEME_FUTURE_TOLERANCE_MS,
    isChatThemeEligibleJid,
    assertChatThemeEligible,
    buildThemeSetting,
    uploadChatWallpaper: uploadWallpaper,
    normalizeUploadedWallpaper,
    getChatThemeChange,
    setChatTheme,
    setChatBubbles,
    setChatWallpaper
}
