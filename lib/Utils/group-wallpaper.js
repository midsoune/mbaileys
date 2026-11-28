
// .
"use strict"

const fs = require('fs').promises
const WAProto = require('../../WAProto')
const WABinary = require('../WABinary')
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

const setGroupWallpaper = async (sock, jid, image, options = {}) => {
    assertThemeScope(options.scope)
    if (!WABinary.isJidGroup(jid)) {
        throw new TypeError('setGroupWallpaper requires a group JID.')
    }
    if (image === null) {
        return resetGroupWallpaper(sock, jid, options)
    }
    const customImage = await uploadWallpaper(sock, image, options)
    return relayThemeSetting(sock, jid, { customImage }, options)
}

const resetGroupWallpaper = async (sock, jid, options = {}) => {
    assertThemeScope(options.scope)
    if (!WABinary.isJidGroup(jid)) {
        throw new TypeError('resetGroupWallpaper requires a group JID.')
    }
    return relayThemeSetting(sock, jid, {
        defaultWallpaper: { isDoodleEnabled: options.isDoodleEnabled ?? true }
    }, options)
}

const setGroupColorScheme = async (sock, jid, colorSchemeId, options = {}) => {
    assertThemeScope(options.scope)
    if (!WABinary.isJidGroup(jid)) {
        throw new TypeError('setGroupColorScheme requires a group JID.')
    }
    if (options.scope !== 'everyone') {
        throw new TypeError("setGroupColorScheme requires an explicit scope of 'everyone'.")
    }
    if (options.allowUnverifiedPartialUpdate !== true) {
        throw new Error('Color-scheme-only updates have unverified wallpaper-preservation behavior. Set allowUnverifiedPartialUpdate: true to send one.')
    }
    if (typeof colorSchemeId !== 'string' || !colorSchemeId.trim()) {
        throw new TypeError('colorSchemeId must be a non-empty string.')
    }
    return relayThemeSetting(sock, jid, { colorSchemeId: colorSchemeId.trim() }, options)
}

const assertDirectChatJid = jid => {
    if (typeof jid !== 'string' || !jid.trim()) {
        throw new TypeError('Direct-chat theme changes require a user JID.')
    }
    const normalized = WABinary.jidNormalizedUser(jid)
    if (!WABinary.isJidUser(normalized) && !WABinary.isLidUser(normalized)) {
        throw new TypeError('Direct-chat theme changes require a PN or LID user JID.')
    }
    return normalized
}

const setDirectChatWallpaper = async (sock, jid, image, options = {}) => {
    const destination = assertDirectChatJid(jid)
    assertThemeScope(options.scope)
    if (image === null) {
        return resetDirectChatWallpaper(sock, destination, options)
    }
    const customImage = await uploadWallpaper(sock, image, options)
    return relayThemeSetting(sock, destination, { customImage }, options)
}

const resetDirectChatWallpaper = async (sock, jid, options = {}) => {
    const destination = assertDirectChatJid(jid)
    assertThemeScope(options.scope)
    return relayThemeSetting(sock, destination, {
        defaultWallpaper: { isDoodleEnabled: options.isDoodleEnabled ?? true }
    }, options)
}

const setDirectChatColorScheme = async (sock, jid, colorSchemeId, options = {}) => {
    const destination = assertDirectChatJid(jid)
    assertThemeScope(options.scope)
    if (options.scope !== 'everyone') {
        throw new TypeError("setDirectChatColorScheme requires an explicit scope of 'everyone'.")
    }
    if (options.allowUnverifiedPartialUpdate !== true) {
        throw new Error('Color-scheme-only updates have unverified wallpaper-preservation behavior. Set allowUnverifiedPartialUpdate: true to send one.')
    }
    if (typeof colorSchemeId !== 'string' || !colorSchemeId.trim()) {
        throw new TypeError('colorSchemeId must be a non-empty string.')
    }
    return relayThemeSetting(sock, destination, { colorSchemeId: colorSchemeId.trim() }, options)
}

module.exports = {
    setGroupWallpaper,
    resetGroupWallpaper,
    setGroupColorScheme,
    setDirectChatWallpaper,
    resetDirectChatWallpaper,
    setDirectChatColorScheme
}
