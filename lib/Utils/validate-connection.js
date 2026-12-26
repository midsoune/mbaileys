"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const WABinary_1 = require("../WABinary")
const crypto_2 = require("./crypto")
const generics_1 = require("./generics")
const signal_1 = require("./signal")

/**
 * Browser tuple [os, browser, version], coerced to strings. A malformed
 * tuple fails loudly here instead of producing a malformed payload
 * (previously any Android release other than 13/14, or an API level such
 * as 34, produced platform WEB with device 'Android' and no webInfo).
 */
const normalizeBrowser = (config) => {
    const browser = generics_1.resolveBrowser(config?.browser, config?.auth?.creds?.platform, config?.isBusiness)
    if (!Array.isArray(browser) || browser.length < 2
        || browser[0] == null || browser[1] == null
        || String(browser[0]) === '' || String(browser[1]) === '') {
        throw new boom_1.Boom("Invalid browser config: expected 'chrome', 'android', 'iphone' or a [os, browser, version] tuple")
    }
    return [String(browser[0]), String(browser[1]), browser[2] == null ? '' : String(browser[2])]
}

const normalizeVersion = (config) => {
    const version = config?.version
    if (!Array.isArray(version) || version.length < 3
        || version.slice(0, 3).some(part => (typeof part !== 'number' && typeof part !== 'string')
            || String(part).trim() === '' || !Number.isFinite(Number(part)))) {
        throw new boom_1.Boom('Invalid version config: expected a [primary, secondary, tertiary] tuple')
    }
    return version.slice(0, 3).map(Number)
}

const getUserAgent = (config, browser = normalizeBrowser(config)) => {
    const version = normalizeVersion(config)
    // Android 13 = personal WhatsApp, Android 14 = SMB (preserved); other
    // Android releases/API levels map through getAndroidBrowserInfo and
    // never fall through to WEB with an Android device.
    const android = generics_1.getAndroidBrowserInfo(browser)
    const ios = generics_1.getIosBrowserInfo(browser)
    const Platform = WAProto_1.proto.ClientPayload.UserAgent.Platform
    return {
        appVersion: {
            primary: version[0],
            secondary: version[1],
            tertiary: version[2],
        },
        platform: android
            ? (android.isBusiness ? Platform.SMB_ANDROID : Platform.ANDROID)
            : ios
                ? (ios.isBusiness ? Platform.SMB_IOS : Platform.IOS)
                : Platform.WEB,
        releaseChannel: WAProto_1.proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,
        osVersion: ios ? ios.version : '0.1',
        device: android ? 'Android' : ios ? 'iPhone' : 'Desktop',
        osBuildNumber: '0.1',
        localeLanguageIso6391: 'en',
        mnc: '000',
        mcc: '000',
        localeCountryIso31661Alpha2: config.countryCode
    }
}

const PLATFORM_MAP = {
    // No 'Mac OS': DARWIN — WhatsApp closes a WEB client claiming DARWIN
    // with 428 before QR (#3128); macOS Desktop stays on WEB_BROWSER.
    // Windows Desktop is WIN_HYBRID now; WIN32 is the old identity
    'Windows': WAProto_1.proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID,
    'Android': WAProto_1.proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER
}

const getWebInfo = (config, browser = normalizeBrowser(config)) => {
    let webSubPlatform = WAProto_1.proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER
    if (config.syncFullHistory && PLATFORM_MAP[browser[0]] && browser[1] === 'Desktop') {
        webSubPlatform = PLATFORM_MAP[browser[0]]
    }
    return { webSubPlatform }
}

const getClientPayload = (config) => {
    const browser = normalizeBrowser(config)
    const payload = {
        connectType: WAProto_1.proto.ClientPayload.ConnectType.WIFI_UNKNOWN,
        connectReason: WAProto_1.proto.ClientPayload.ConnectReason.USER_ACTIVATED,
        userAgent: getUserAgent(config, browser),
    }
    if (!generics_1.getAndroidBrowserInfo(browser) && !generics_1.getIosBrowserInfo(browser)) {
        payload.webInfo = getWebInfo(config, browser)
    }
    if (config.pushName) {
        payload.pushName = config.pushName
    }
    return payload
}

const generateLoginNode = (userJid, config) => {
    const { user, device } = WABinary_1.jidDecode(userJid) || {}
    if (!user || !Number.isFinite(+user)) {
        throw new boom_1.Boom('Invalid user JID for login node')
    }
    const payload = {
        ...getClientPayload(config),
        passive: false,
        pull: true,
        username: +user,
        device: device,
    }
    return WAProto_1.proto.ClientPayload.fromObject(payload)
}

const getPlatformType = (platform) => {
    const platformType = String(platform ?? '').toUpperCase()
    // 'ANDROID' is not in PlatformType enum — map to ANDROID_PHONE
    if (platformType.includes('ANDROID')) {
        return WAProto_1.proto.DeviceProps.PlatformType.ANDROID_PHONE
    }
    return (
        WAProto_1.proto.DeviceProps.PlatformType[platformType] ||
        WAProto_1.proto.DeviceProps.PlatformType.CHROME
    )
}

const generateRegistrationNode = ({ registrationId, signedPreKey, signedIdentityKey }, config) => {
    if (!Number.isInteger(registrationId) || registrationId <= 0 || registrationId > 0xffffffff) throw new boom_1.Boom('Invalid registrationId', { statusCode: 400 })
    if (!signedPreKey?.keyPair?.public || !signedIdentityKey?.public) throw new boom_1.Boom('Missing identity keys', { statusCode: 400 })
    // the app version needs to be md5 hashed
    // and passed in
    const browser = normalizeBrowser(config)
    const appVersionBuf = crypto_1.createHash('md5')
        .update(normalizeVersion(config).join('.')) // join as string
        .digest()

    const companion = {
        os: generics_1.getIosBrowserInfo(browser) ? 'iOS' : browser[0],
        // Android/iPhone identities register as phone companions
        platformType: generics_1.getAndroidBrowserInfo(browser)
            ? WAProto_1.proto.DeviceProps.PlatformType.ANDROID_PHONE
            : generics_1.getIosBrowserInfo(browser)
                ? WAProto_1.proto.DeviceProps.PlatformType.IOS_PHONE
                : getPlatformType(browser[1]),
        requireFullSync: config.syncFullHistory,
        historySyncConfig: {
            storageQuotaMb: 10240,
            inlineInitialPayloadInE2EeMsg: true,
            recentSyncDaysLimit: undefined,
            supportCallLogHistory: false,
            supportBotUserAgentChatHistory: true,
            supportCagReactionsAndPolls: true,
            supportBizHostedMsg: true,
            supportRecentSyncChunkMessageCountTuning: true,
            supportHostedGroupMsg: true,
            supportFbidBotChatHistory: true,
            supportAddOnHistorySyncMigration: undefined,
            supportMessageAssociation: true,
            supportGroupHistory: false,
            onDemandReady: undefined,
            supportGuestChat: undefined
        },
        version: {
            primary: config.version?.[0] ?? 10,
            secondary: config.version?.[1] ?? 15,
            tertiary: config.version?.[2] ?? 7
        }
    }

    const companionProto = WAProto_1.proto.DeviceProps.encode(companion).finish()

    const registerPayload = {
        ...getClientPayload(config),
        passive: false,
        pull: false,
        devicePairingData: {
            buildHash: appVersionBuf,
            deviceProps: companionProto,
            eRegid: generics_1.encodeBigEndian(registrationId),
            eKeytype: Defaults_1.KEY_BUNDLE_TYPE,
            eIdent: signedIdentityKey.public,
            eSkeyId: generics_1.encodeBigEndian(signedPreKey.keyId, 3),
            eSkeyVal: signedPreKey.keyPair.public,
            eSkeySig: signedPreKey.signature,
        }
    }

    return WAProto_1.proto.ClientPayload.fromObject(registerPayload)
}

// --- pair-success validation helpers ---
// Everything is validated before any creds update is produced, so an
// incomplete or malformed pair-success can never be stored as a
// registered account.

/** Byte-like value (Buffer/Uint8Array/byte array/serialized Buffer) as a Buffer, else null. */
const asBytes = (value) => {
    if (Buffer.isBuffer(value)) {
        return value
    }
    if (value instanceof Uint8Array) {
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    }
    if (Array.isArray(value) && value.every(v => Number.isInteger(v) && v >= 0 && v <= 255)) {
        return Buffer.from(value)
    }
    if (value && typeof value === 'object') {
        const revived = generics_1.BufferJSON.reviver('', value)
        if (Buffer.isBuffer(revived)) {
            return revived
        }
    }
    return null
}

const requireBytes = (value, length, label) => {
    const bytes = asBytes(value)
    if (!bytes || (length ? bytes.length !== length : bytes.length === 0)) {
        throw new boom_1.Boom(`Invalid ${label} in pair success node`)
    }
    return bytes
}

/** advSecretKey is generated as 32 random bytes, stored base64. */
const requireAdvSecretKey = (value) => {
    const bytes = typeof value === 'string'
        ? generics_1.BufferJSON.reviver('', { type: 'Buffer', data: value })
        : asBytes(value)
    if (!Buffer.isBuffer(bytes) || bytes.length !== 32) {
        throw new boom_1.Boom('Invalid advSecretKey in pair success node')
    }
    return bytes
}

const requireJid = (value, label) => {
    const decoded = typeof value === 'string' && value ? WABinary_1.jidDecode(value) : null
    if (!decoded?.user || !decoded?.server) {
        throw new boom_1.Boom(`Invalid ${label} in pair success node`)
    }
    return value
}

const decodePairProto = (decode, bytes, label) => {
    try {
        return decode(bytes)
    }
    catch {
        throw new boom_1.Boom(`Invalid ${label} in pair success node`)
    }
}

const configureSuccessfulPairing = (stanza, creds = {}) => {
    const { advSecretKey, signedIdentityKey, signalIdentities } = creds || {}
    const msgId = stanza?.attrs?.id
    if (!msgId || typeof msgId !== 'string') {
        throw new boom_1.Boom('Missing id in pair success stanza', { data: stanza })
    }
    const advSecret = requireAdvSecretKey(advSecretKey)
    const identityPublic = requireBytes(signedIdentityKey?.public, 32, 'signedIdentityKey.public')
    const identityPrivate = requireBytes(signedIdentityKey?.private, 32, 'signedIdentityKey.private')
    if (signalIdentities !== undefined && !Array.isArray(signalIdentities)) {
        throw new boom_1.Boom('Invalid signalIdentities in pair success node')
    }
    const pairSuccessNode = WABinary_1.getBinaryNodeChild(stanza, 'pair-success')
    const deviceIdentityNode = WABinary_1.getBinaryNodeChild(pairSuccessNode, 'device-identity')
    const platformNode = WABinary_1.getBinaryNodeChild(pairSuccessNode, 'platform')
    const deviceNode = WABinary_1.getBinaryNodeChild(pairSuccessNode, 'device')
    const businessNode = WABinary_1.getBinaryNodeChild(pairSuccessNode, 'biz')
    if (!pairSuccessNode || !deviceIdentityNode || !deviceNode) {
        throw new boom_1.Boom('Missing device-identity or device in pair success node', { data: stanza })
    }
    const bizName = businessNode?.attrs?.name
    const jid = requireJid(deviceNode.attrs?.jid, 'device jid')
    const lid = deviceNode.attrs?.lid === undefined
        ? undefined
        : requireJid(deviceNode.attrs.lid, 'device lid')
    const deviceIdentityContent = requireBytes(deviceIdentityNode.content, 0, 'device-identity content')
    const { details, hmac, accountType } = decodePairProto(
        WAProto_1.proto.ADVSignedDeviceIdentityHMAC.decode, deviceIdentityContent, 'device-identity')
    const detailsBytes = requireBytes(details, 0, 'device-identity details')
    const hmacBytes = requireBytes(hmac, 32, 'device-identity hmac')
    if (accountType !== undefined
        && !Object.values(WAProto_1.proto.ADVEncryptionType).includes(accountType)) {
        throw new boom_1.Boom('Invalid account type in pair success node')
    }

    let hmacPrefix = Buffer.from([])
    if (accountType !== undefined && accountType === WAProto_1.proto.ADVEncryptionType.HOSTED) {
        hmacPrefix = Buffer.from([6, 5])
    }

    const advSign = crypto_2.hmacSign(Buffer.concat([hmacPrefix, detailsBytes]), advSecret)
    if (advSign.length !== hmacBytes.length || !crypto_1.timingSafeEqual(hmacBytes, advSign)) {
        throw new boom_1.Boom('Invalid account signature')
    }

    const account = decodePairProto(
        WAProto_1.proto.ADVSignedDeviceIdentity.decode, detailsBytes, 'signed device identity')
    const accountSignatureKey = requireBytes(account.accountSignatureKey, 32, 'accountSignatureKey')
    const accountSignature = requireBytes(account.accountSignature, 64, 'accountSignature')
    const deviceDetails = requireBytes(account.details, 0, 'account details')
    account.accountSignatureKey = accountSignatureKey
    account.accountSignature = accountSignature
    account.details = deviceDetails

    const decodedDeviceIdentity = decodePairProto(
        WAProto_1.proto.ADVDeviceIdentity.decode, deviceDetails, 'device identity')
    if (!Number.isInteger(decodedDeviceIdentity.keyIndex) || decodedDeviceIdentity.keyIndex < 0) {
        throw new boom_1.Boom('Invalid key index in pair success node')
    }
    if (decodedDeviceIdentity.deviceType !== undefined
        && !Object.values(WAProto_1.proto.ADVEncryptionType).includes(decodedDeviceIdentity.deviceType)) {
        throw new boom_1.Boom('Invalid device type in pair success node')
    }

    const accountSignaturePrefix =
        decodedDeviceIdentity.deviceType === WAProto_1.proto.ADVEncryptionType.HOSTED
            ? Buffer.from([6, 5])
            : Buffer.from([6, 0])
    const accountMsg = Buffer.concat([accountSignaturePrefix, deviceDetails, identityPublic])
    if (!crypto_2.Curve.verify(accountSignatureKey, accountMsg, accountSignature)) {
        throw new boom_1.Boom('Failed to verify account signature')
    }

    const deviceMsg = Buffer.concat([
        Buffer.from([6, 1]),
        deviceDetails,
        identityPublic,
        accountSignatureKey
    ])
    account.deviceSignature = requireBytes(
        crypto_2.Curve.sign(identityPrivate, deviceMsg), 64, 'deviceSignature')
    // identity falls back to the jid when the server sends no lid, so a
    // stored identity never carries an undefined name
    const identity = signal_1.createSignalIdentity(lid || jid, accountSignatureKey)
    const accountEnc = encodeSignedDeviceIdentity(account, false)
    const reply = {
        tag: 'iq',
        attrs: {
            to: WABinary_1.S_WHATSAPP_NET,
            type: 'result',
            id: msgId,
        },
        content: [
            {
                tag: 'pair-device-sign',
                attrs: {},
                content: [
                    {
                        tag: 'device-identity',
                        attrs: { 'key-index': decodedDeviceIdentity.keyIndex.toString() },
                        content: accountEnc
                    }
                ]
            }
        ]
    }
    // dedupe by identifier (name + deviceId), newest wins, and drop
    // malformed stored entries instead of carrying them forward
    const identitiesByIdentifier = new Map()
    for (const entry of [...(signalIdentities || []), identity]) {
        const name = entry?.identifier?.name
        const deviceId = entry?.identifier?.deviceId ?? 0
        const identifierKey = asBytes(entry?.identifierKey)
        if (typeof name !== 'string' || !name
            || !identifierKey || (identifierKey.length !== 32 && identifierKey.length !== 33)) {
            continue
        }
        identitiesByIdentifier.set(`${name}:${deviceId}`, entry)
    }
    const authUpdate = {
        account,
        me: { id: jid, name: bizName, lid },
        signalIdentities: [...identitiesByIdentifier.values()],
        platform: platformNode?.attrs?.name,
        registered: true
    }
    return {
        creds: authUpdate,
        reply
    }
}

const encodeSignedDeviceIdentity = (account, includeSignatureKey) => {
    account = { ...account }
    // set to null if we are not to include the signature key
    // or if we are including the signature key but it is empty
    if (!includeSignatureKey || !account.accountSignatureKey?.length) {
        account.accountSignatureKey = null
    }
    return WAProto_1.proto.ADVSignedDeviceIdentity.encode(account).finish()
}

module.exports = {
  generateLoginNode, 
  generateRegistrationNode, 
  configureSuccessfulPairing, 
  encodeSignedDeviceIdentity,
  getWebInfo
}