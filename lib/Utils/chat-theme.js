// .
"use strict"

const fs = require('fs').promises
const WAProto = require('../../WAProto')
const messagesMedia = require('./messages-media')
const generics = require('./generics')

const proto = WAProto.proto

const assertThemeScope = scope => {
    if (scope === 'me') {
        throw new Error('Client-only chat theme changes are not supported by this API. No message was sent.')
    }
    if (scope !== undefined && scope !== 'everyone') {
        throw new TypeError("Chat theme scope must be 'everyone' or 'me'.")
    }
}

const assertDimLevel = dimLevel => {
    if (typeof dimLevel !== 'number' || !Number.isFinite(dimLevel) || dimLevel < 0 || dimLevel > 1) {
        throw new TypeError('dimLevel must be a finite number between 0 and 1.')
    }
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
    if (typeof jid !== 'string' || !jid.trim()) {
        throw new TypeError('Chat theme changes require a destination JID.')
    }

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

const uploadWallpaper = async (sock, image, options) => {
    if (!sock || typeof sock.waUploadToServer !== 'function') {
        throw new TypeError('Wallpaper changes require a connected socket with media upload support.')
    }
    if (!Buffer.isBuffer(image) && typeof image !== 'string' && !(image && typeof image.url === 'string')) {
        throw new TypeError('Wallpaper image must be a Buffer, URL, or local file path.')
    }
    if (options.mediaUploadTimeoutMs !== undefined &&
        (!Number.isFinite(options.mediaUploadTimeoutMs) || options.mediaUploadTimeoutMs <= 0)) {
        throw new TypeError('mediaUploadTimeoutMs must be a positive finite number.')
    }
    const dimLevel = options.dimLevel ?? 0
    assertDimLevel(dimLevel)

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

// --- shared theme parsing (mirrors the generateWAMessageContent chatTheme handling) ---

const hexToArgb = (value, fallback) => {
    if (typeof value === 'number') {
        return value >= 0 && value <= 0xffffff ? (0xff000000 | value) >>> 0 : value >>> 0
    }
    if (typeof value !== 'string') {
        return fallback
    }
    const hex = value.trim().replace(/^#/, '').replace(/^0x/i, '')
    if (/^[0-9a-f]{6}$/i.test(hex)) {
        return (0xff000000 | parseInt(hex, 16)) >>> 0
    }
    if (/^[0-9a-f]{8}$/i.test(hex)) {
        return parseInt(hex, 16) >>> 0
    }
    return fallback
}

const isUploadableImage = image =>
    Buffer.isBuffer(image) || typeof image === 'string' || !!(image && typeof image.url === 'string')

const resolveCustomImage = async (sock, customImage, options) => {
    if (isUploadableImage(customImage)) {
        return uploadWallpaper(sock, customImage, options)
    }
    if (customImage && typeof customImage === 'object' && typeof customImage.directPath === 'string') {
        return customImage
    }
    throw new TypeError('customImage must be a Buffer, URL, local file path, or a previously uploaded wallpaper object.')
}

const buildThemeSetting = async (sock, theme, options) => {
    const setting = {}
    if (theme.clearTheme === true) {
        setting.clearTheme = true
    }
    if (theme.colorSchemeId || theme.chatThemeId) {
        const colorSchemeId = theme.colorSchemeId ||
            (String(theme.chatThemeId).includes('@') ? theme.chatThemeId : `${theme.chatThemeId}@Tonal`)
        setting.colorSchemeId = String(colorSchemeId)
    }
    if (theme.defaultWallpaper != null) {
        const defaultWallpaper = typeof theme.defaultWallpaper === 'boolean'
            ? { isDoodleEnabled: theme.defaultWallpaper }
            : theme.defaultWallpaper
        setting.defaultWallpaper = proto.Message.ChatDefaultWallpaper.fromObject(defaultWallpaper)
    }
    if (theme.solidColor != null) {
        const solidColor = typeof theme.solidColor === 'object' ? theme.solidColor : { color: theme.solidColor }
        const solid = {
            backgroundLightArgb: hexToArgb(solidColor.backgroundLightArgb ?? solidColor.colorLight ?? solidColor.color, 0xffffffff),
            backgroundDarkArgb: hexToArgb(solidColor.backgroundDarkArgb ?? solidColor.colorDark ?? solidColor.color, 0xff000000),
            isDoodleEnabled: solidColor.isDoodleEnabled ?? false
        }
        const doodleLight = solidColor.doodleLightArgb ?? solidColor.doodleColorLight
        const doodleDark = solidColor.doodleDarkArgb ?? solidColor.doodleColorDark
        if (doodleLight != null) {
            solid.doodleLightArgb = hexToArgb(doodleLight)
        }
        if (doodleDark != null) {
            solid.doodleDarkArgb = hexToArgb(doodleDark)
        }
        setting.solidColor = proto.Message.ChatSolidColorWallpaper.fromObject(solid)
    }
    if (theme.stockImage) {
        const wallpaper = theme.stockImage
        setting.stockImage = proto.Message.ChatStockImageWallpaper.fromObject({
            stockImageId: wallpaper.stockImageId || wallpaper.id,
            dimLevel: wallpaper.dimLevel ?? (wallpaper.opacity != null ? wallpaper.opacity / 100 : theme.dimLevel ?? 0)
        })
    }
    if (theme.animatedWallpaper) {
        const wallpaper = theme.animatedWallpaper
        setting.animatedWallpaper = proto.Message.ChatAnimatedWallpaper.fromObject({
            animatedWallpaperId: wallpaper.id || wallpaper.animatedWallpaperId,
            dimLevel: wallpaper.dimLevel ?? (wallpaper.opacity != null ? wallpaper.opacity / 100 : theme.dimLevel ?? 0)
        })
    }
    if (theme.customImage != null) {
        setting.customImage = await resolveCustomImage(sock, theme.customImage, options)
    }
    if (Object.keys(setting).length === 0) {
        throw new TypeError('chatTheme requires a color scheme, wallpaper, or clearTheme setting')
    }
    return setting
}

const setChatTheme = async (sock, jid, theme, options = {}) => {
    assertThemeScope(options.scope)
    if (!theme || typeof theme !== 'object') {
        throw new TypeError('setChatTheme requires a theme object.')
    }
    const setting = await buildThemeSetting(sock, theme, options)
    return relayThemeSetting(sock, jid, setting, options)
}

const setChatBubbles = async (sock, jid, colorSchemeId, options = {}) => {
    assertThemeScope(options.scope)
    if (typeof colorSchemeId !== 'string' || !colorSchemeId.trim()) {
        throw new TypeError('colorSchemeId must be a non-empty string.')
    }
    return relayThemeSetting(sock, jid, { colorSchemeId: colorSchemeId.trim() }, options)
}

const setChatWallpaper = async (sock, jid, image, options = {}) => {
    assertThemeScope(options.scope)
    if (image === null) {
        return relayThemeSetting(sock, jid, {
            defaultWallpaper: { isDoodleEnabled: options.isDoodleEnabled ?? true }
        }, options)
    }
    if (isUploadableImage(image)) {
        const customImage = await uploadWallpaper(sock, image, options)
        return relayThemeSetting(sock, jid, { customImage }, options)
    }
    if (image && typeof image === 'object') {
        const setting = await buildThemeSetting(sock, image, options)
        return relayThemeSetting(sock, jid, setting, options)
    }
    throw new TypeError('Wallpaper must be a Buffer, URL, local file path, a wallpaper object, or null to reset.')
}

module.exports = {
    setChatTheme,
    setChatBubbles,
    setChatWallpaper
}
