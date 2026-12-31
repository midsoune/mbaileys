"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
}

Object.defineProperty(exports, "__esModule", { value: true })

exports.DEFAULT_CACHE_TTLS = exports.UPLOAD_TIMEOUT = exports.MIN_UPLOAD_INTERVAL = exports.INITIAL_PREKEY_COUNT = exports.MIN_PREKEY_COUNT = exports.MEDIA_KEYS = exports.MEDIA_HKDF_KEY_MAPPING = exports.MEDIA_PATH_MAP = exports.DEFAULT_CONNECTION_CONFIG = exports.PROCESSABLE_HISTORY_TYPES = exports.WA_CERT_DETAILS = exports.URL_REGEX = exports.NOISE_WA_HEADER = exports.KEY_BUNDLE_TYPE = exports.DICT_VERSION = exports.NOISE_MODE = exports.WA_DEFAULT_EPHEMERAL = exports.PHONE_CONNECTION_CB = exports.DEF_TAG_PREFIX = exports.DEF_CALLBACK_PREFIX = exports.CALL_AUDIO_PREFIX = exports.CALL_VIDEO_PREFIX = exports.DEFAULT_ORIGIN = exports.UNAUTHORIZED_CODES = null

const WAProto_1 = require("../../WAProto");
const libsignal_1 = require("../Signal/libsignal");
const logger_1 = __importDefault(require("../Utils/logger"));
const baileys_version_json_1 = require("./baileys-version.json");
const phonenumber_mcc_json_1 = __importDefault(require("./phonenumber-mcc.json"))
const { Browsers } = require('../Utils/generics');

exports.UNAUTHORIZED_CODES = [401, 403, 419]

exports.PHONENUMBER_MCC = phonenumber_mcc_json_1.default

exports.DEFAULT_ORIGIN = 'https://web.whatsapp.com'

exports.CALL_VIDEO_PREFIX = 'https://call.whatsapp.com/video/'

exports.CALL_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/'

exports.DEF_CALLBACK_PREFIX = 'CB:'

exports.DEF_TAG_PREFIX = 'TAG:'

exports.PHONE_CONNECTION_CB = 'CB:Pong'

exports.WA_DEFAULT_EPHEMERAL = 7 * 24 * 60 * 60
exports.STATUS_EXPIRY_SECONDS = 24 * 60 * 60

exports.NOISE_MODE = 'Noise_XX_25519_AESGCM_SHA256\0\0\0\0'

exports.DICT_VERSION = 3

exports.KEY_BUNDLE_TYPE = Buffer.from([5])

exports.NOISE_WA_HEADER = Buffer.from([87, 65, 6, exports.DICT_VERSION]) // last is "DICT_VERSION"

// from: https://stackoverflow.com/questions/3809401/what-is-a-good-regular-expression-to-match-a-url
exports.URL_REGEX = /https?:\/\/(?![^:@\/\s]+:[^:@\/\s]+@)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(:\d+)?(\/[^\s]*)?/gi
exports.LEXER_REGEX = /(\/\/.*|\/\*[\s\S]*?\*\/|#.*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[\s\S]*?`)|(\b[a-zA-Z_]\w*\b)(?=\s*\()|(\b[a-zA-Z_]\w*\b)|(\b\d+(?:\.\d+)?\b)|(\s+|[^\w\s]+)/g

exports.WA_CERT_DETAILS = {
    SERIAL: 0,
    ISSUER: 'WhatsAppLongTerm1',
    PUBLIC_KEY: Buffer.from('142375574d0a587166aae71ebe516437c4a28b73e3695c6ce1f7f9545da8ee6b', 'hex')
}

exports.PROCESSABLE_HISTORY_TYPES = [
    WAProto_1.proto.Message.HistorySyncType.INITIAL_BOOTSTRAP,
    WAProto_1.proto.Message.HistorySyncType.PUSH_NAME,
    WAProto_1.proto.Message.HistorySyncType.RECENT,
    
    WAProto_1.proto.Message.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND,
    WAProto_1.proto.Message.HistorySyncType.FULL,
    WAProto_1.proto.Message.HistorySyncType.ON_DEMAND,
    WAProto_1.proto.Message.HistorySyncType.NON_BLOCKING_DATA,
    WAProto_1.proto.Message.HistorySyncType.INITIAL_STATUS_V3
]

exports.DEFAULT_CONNECTION_CONFIG = {
    version: baileys_version_json_1.version,
    // Default identity is Android, following creds.platform when creds exist
    // (smba = Business, otherwise personal). Linking stays Chrome (socket).
    browser: 'android',
    // Message ID shape: 'baileys' | 'android' | 'iphone' | 'web'
    sendAs: 'baileys',
    // true = SMBA (Business), false = personal, undefined = from creds.platform
    isBusiness: undefined,
    waWebSocketUrl: 'wss://web.whatsapp.com/ws/chat',
    // ws:// is refused unless this is explicitly true (local test server only)
    allowInsecureWebSocket: false,
    // Allowlisted ws client options: headers, agent, origin, perMessageDeflate, maxPayload, handshakeTimeout, protocol.
    webSocketOptions: {},
    connectTimeoutMs: 20000,
    keepAliveIntervalMs: 30000,
    // F25: optional send throttle, e.g. { ratePerSecond: 5, burst: 10,
    // perChatRatePerSecond: 1, maxQueue: 100 }. Undefined = no limit.
    sendRateLimit: undefined,
    // F25: cap on participants per group operation (WhatsApp groups
    // hold at most 1024 members)
    maxGroupParticipants: 1024,
    logger: logger_1.default.child({ class: 'baileys' }),
    printQRInTerminal: false,
    showSecondTick: false,
    // Legacy misspelling, kept so existing configs keep working; canonical name is showSecondTick.
    showSecendTick: false,
    emitOwnEvents: true,
    defaultQueryTimeoutMs: 60000,
    customUploadHosts: [],
    retryRequestDelayMs: 250,
    maxMsgRetryCount: 5,
    fireInitQueries: true,
    auth: undefined,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    patchMessageBeforeSending: msg => msg,
    shouldSyncHistoryMessage: () => true,
    shouldIgnoreJid: () => false,
    // #3259: drop non-admin messages in admin-only groups (invisible in the official app, still
    // delivered to bots). Off by default; admins/setting come from cachedGroupMetadata only.
    dropNonAdminMessages: false,
    linkPreviewImageThumbnailWidth: 192,
    transactionOpts: { maxCommitRetries: 10, delayBetweenTriesMs: 3000 },
    generateHighQualityLinkPreview: false,
    enableAutoSessionRecreation: true,
    enableRecentMessageCache: true,
    options: {},
    // F11: app-state MACs are verified by default. Record/patch MAC failures reject the sync; an LTHash (snapshotMac)
    // mismatch is logged instead of wedging resync, because legacy/skipped-REMOVE states are known to produce false mismatches.
    appStateMacVerification: {
        patch: true,
        snapshot: true,
    },
    // F12: identity keys are pinned TOFU; a change is logged and emitted as 'identity.changed'. strictIdentity rejects the
    // session instead of accepting the new key (legit reinstalls then need a manual pin reset, so it is opt-in).
    strictIdentity: false,
    countryCode: 'EN',
    getMessage: async () => undefined,
    cachedGroupMetadata: async () => undefined,
    // #3484: upload a file once and point later messages with the same file at that upload (up to two days)
    reuseUploads: true,
    // #3481: also compare the device hash on group sends with a fresh member list, and emit
    // 'messages.distribution-mismatch' when WhatsApp's hash differs
    detectGroupDistributionMismatch: false,
    LidToJid: undefined,
    makeSignalRepository: libsignal_1.makeLibSignalRepository
}

exports.MEDIA_PATH_MAP = {
    image: '/mms/image',
    'chat-wallpaper-image': '/mms/chat-wallpaper-image',
    video: '/mms/video',
    document: '/mms/document',
    audio: '/mms/audio',
    sticker: '/mms/image',
    'sticker-pack': '/mms/sticker-pack',
    'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack',
    'thumbnail-document': '/mms/thumbnail-document',
    'thumbnail-link': '/mms/image',
    'product-catalog-image': '/product/image',
    'md-app-state': '',
    'md-msg-hist': '/mms/md-app-state',
    'biz-cover-photo': '/pps/biz-cover-photo',
    'group-history': '/mms/group-history',
    'music-artwork': '/mms/music-artwork',
    'newsletter-music-artwork': '/mms/newsletter-music-artwork',
    newsletter: '/mms/newsletter',
    product: '/mms/product',
    profile: '/mms/profile',
    'thumbnail-image': '/mms/thumbnail-image',
    'thumbnail-video': '/mms/thumbnail-video',
    'thumbnail-gif': '/mms/thumbnail-gif',
    'thumbnail-profile': '/mms/thumbnail-profile',
    gif: '/mms/gif',
    ptt: '/mms/ptt'
}

exports.MEDIA_HKDF_KEY_MAPPING = {
    'audio': 'Audio',
    'chat-wallpaper-image': 'Chat Wallpaper',
    'document': 'Document',
    'gif': 'Video',
    'image': 'Image',
    'ppic': '',
    'product': 'Image',
    'ptt': 'Audio',
    'video': 'Video',
    'sticker': 'Image',
    'sticker-pack': 'Sticker Pack',
    'thumbnail-sticker-pack': 'Sticker Pack Thumbnail',
    'thumbnail-document': 'Document Thumbnail',
    'thumbnail-image': 'Image Thumbnail',
    'thumbnail-video': 'Video Thumbnail',
    'thumbnail-link': 'Link Thumbnail',
    'md-msg-hist': 'History',
    'md-app-state': 'App State',
    'product-catalog-image': '',
    'payment-bg-image': 'Payment Background',
    'ptv': 'Video',
    'biz-cover-photo': 'Image',
    // instant media encrypts as plain image/video; these used to be missing
    // here and derived "WhatsApp undefined Keys"
    'instant_image': 'Image',
    'instant_video': 'Video',
    // group message history bundle; its HKDF info is this exact string, see MEDIA_HKDF_INFO_OVERRIDES
    'group-history': 'Group History',
    'music-artwork': 'Music Artwork',
    'newsletter-music-artwork': 'Newsletter Music Artwork'
}

// Media types whose HKDF info is not of the form `WhatsApp <name> Keys`.
exports.MEDIA_HKDF_INFO_OVERRIDES = {
    'group-history': 'Group History'
}

exports.MEDIA_KEYS = Object.keys(exports.MEDIA_PATH_MAP).filter(mediaType => mediaType !== 'chat-wallpaper-image')

exports.MIN_PREKEY_COUNT = 5

// stanzas asked for in each offline_batch request during the offline catch-up
exports.OFFLINE_BATCH_SIZE = 100

// quiet time after the last offline stanza before the next batch is requested, same as WA Web's WAWebOfflineHandler (E =
// 100)
exports.OFFLINE_BATCH_DEBOUNCE_MS = 100

exports.INITIAL_PREKEY_COUNT = 30

exports.UPLOAD_TIMEOUT = 30000 // 30 seconds

exports.MIN_UPLOAD_INTERVAL = 5000 // seconds minimum between uploads

exports.DEFAULT_CACHE_TTLS = {
    SIGNAL_STORE: 5 * 60,
    MSG_RETRY: 60 * 60,
    CALL_OFFER: 5 * 60,
    USER_DEVICES: 5 * 60, // 5 minutes
    USERNAME: 24 * 60 * 60, // 24 hours
    USERNAME_NEGATIVE: 5 * 60, // 5 minutes
}