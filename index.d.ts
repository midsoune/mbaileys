// Type declarations for mbaileys (F20).
//
// The core surface (makeWASocket, socket config, auth-state helpers, JID
// helpers, DisconnectReason, Browsers) is typed. The remaining named
// exports are declared so TypeScript imports resolve; they are typed as
// `any` for now and will be tightened incrementally — do not rely on
// `any` exports being stable beyond the documented README surface.
// Deep imports (mbaileys/lib/...) still work via the exports map but are
// deprecated: import from 'mbaileys' or 'mbaileys/WAProto'.

export interface Logger {
    trace(...args: any[]): void
    debug(...args: any[]): void
    info(...args: any[]): void
    warn(...args: any[]): void
    error(...args: any[]): void
    fatal(...args: any[]): void
    child(bindings?: Record<string, any>): Logger
    level?: string
}

export declare const assertNotStopped: any
export declare const buildUnifiedResponse: any
export declare const describeError: any
export declare const destroyedEmitters: any
export declare const inboundDecryptions: any
export declare const MAX_KEPT_NOTIFICATION_BYTES: any
export declare const PendingHistory: any
export declare const messageIdentityWithoutAuthor: any
export declare const parseAccountDisclosures: any
export declare const stopWhenDestroyed: any
export declare const WADeviceId: { readonly PRIMARY: 0; readonly COEXISTENCE: 99 }

export interface StickerPackSticker {
    /** Original shape; the fork's older `sticker` field is still accepted. */
    data?: any
    sticker?: any
    emojis?: string[]
    audio?: any
    accessibilityLabel?: string
    isAnimated?: boolean
    isLottie?: boolean
}

export interface StickerPackContent {
    name: string
    publisher: string
    cover: any
    stickers: StickerPackSticker[]
    packId?: string
    description?: string
}

export interface AuthState {
    creds: Record<string, any> & {
        me?: { id: string; lid?: string; name?: string }
        registered?: boolean
        platform?: string
        /** Set while an upload of one-time pre-keys isn't confirmed (#3450); save it with the creds. */
        pendingPreKeyUpload?: false | { since?: number; sentAt?: number }
    }
    keys: {
        get(type: string, ids: string[]): Promise<Record<string, any>> | Record<string, any>
        set(data: Record<string, Record<string, any>>): Promise<void> | void
        [key: string]: any
    }
    [key: string]: any
}

export interface SocketConfig {
    auth?: AuthState
    /** 'chrome' | 'android' | 'iphone' or a Browsers.* tuple */
    browser?: string | [string, string, string]
    /** Android identity: true = SMBA (Business), false = personal */
    isBusiness?: boolean
    /** Message-ID shape: 'baileys' | 'android' | 'iphone' | 'web' */
    sendAs?: 'baileys' | 'android' | 'iphone' | 'web'
    waWebSocketUrl?: string
    /** Allow ws:// (local test server only); wss:// is required otherwise */
    allowInsecureWebSocket?: boolean
    /** Allowlisted ws options; unknown keys throw, rejectUnauthorized is never accepted */
    webSocketOptions?: {
        headers?: Record<string, string>
        agent?: any
        origin?: string
        perMessageDeflate?: boolean | Record<string, any>
        maxPayload?: number
        handshakeTimeout?: number
        protocol?: string | string[]
    }
    connectTimeoutMs?: number
    keepAliveIntervalMs?: number
    /** Optional send throttle (token bucket); undefined = no limit */
    sendRateLimit?: { ratePerSecond?: number; burst?: number; perChatRatePerSecond?: number; perChatBurst?: number; maxQueue?: number }
    maxGroupParticipants?: number
    defaultQueryTimeoutMs?: number
    logger?: Logger
    printQRInTerminal?: boolean
    /** Canonical spelling; legacy showSecendTick is still accepted */
    showSecondTick?: boolean
    showSecendTick?: boolean
    emitOwnEvents?: boolean
    markOnlineOnConnect?: boolean
    syncFullHistory?: boolean
    maxMsgRetryCount?: number
    getMessage?: (key: any) => Promise<any>
    cachedGroupMetadata?: (jid: string) => Promise<any>
    shouldIgnoreJid?: (jid: string) => boolean
    /** Drop non-admin messages in admin-only groups; setting/admins from cachedGroupMetadata only. Default false. */
    dropNonAdminMessages?: boolean
    [key: string]: any
}

export interface NewsletterChannelStatuses {
    jid: string
    attrs: Record<string, string>
    statuses: Array<{ tag: string; attrs: Record<string, string>; server_id?: string; id?: string; timestamp?: number; node: any }>
    raw: any
}

export interface VoiceChatOptions {
    callId?: string
    id?: string
    creator?: string
    callCreator?: string
    groupJid?: string
    group?: string
    /** Wave only these JIDs; omitted/empty = wave the whole group */
    users?: string[]
    reason?: string
    durationMs?: number
    audioDurationMs?: number
    /** Override stanza attrs (null removes one); match a capture without a code change */
    extraAttrs?: Record<string, string | number | null | undefined>
    /** Replace the stanza content children */
    children?: any[]
    /** Stanza destination; default '@call' */
    to?: string
    [key: string]: any
}

export interface VoiceChatResult {
    callId: string
    creator: string
    groupJid?: string
    users?: string[]
    result: any
}

export interface PollContent {
    name?: string
    /** Alias of name */
    question?: string
    /** Alias of name */
    text?: string
    /** Option names, at least 2 unique */
    values?: string[]
    /** Alias of values; entries may be option names or { optionName } */
    options?: Array<string | { optionName: string }>
    /** 1 = single choice, 0 = all (default). A quiz always forces 1. */
    selectableCount?: number
    hideParticipantName?: boolean
    allowAdd?: boolean
    /** Epoch seconds */
    endTime?: number
    toAnnouncementGroup?: boolean
    /** 32 bytes; random when omitted */
    messageSecret?: Buffer | Uint8Array
    contextInfo?: Record<string, any>
}

export interface QuizContent extends Omit<PollContent, 'values' | 'options'> {
    /** Option names, or { name|optionName, image } for an image quiz (one image per option) */
    values?: Array<string | { name?: string; optionName?: string; image: any }>
    /** Alias of values */
    options?: Array<string | { name?: string; optionName?: string; image?: any }>
    /** 1 (or 'QUIZ'); set automatically by newsletterSendQuiz */
    pollType?: 1 | 'QUIZ'
    /** Must be one of the option names */
    correctAnswer?: string | { optionName: string }
    /** Alias of correctAnswer */
    answer?: string | { optionName: string }
}

export interface PhotoPollContent {
    name: string
    /** One image per option; names unique */
    values: Array<{ name?: string; optionName?: string; image: any }>
    /** Alias of values */
    options?: Array<{ name?: string; optionName?: string; image: any }>
    selectableCount?: number
    /** 1 (or 'QUIZ') makes it an image quiz; forces one choice */
    pollType?: 1 | 'QUIZ'
    /** Required for a quiz; must be one of the option names */
    correctAnswer?: string | { optionName: string }
    answer?: string | { optionName: string }
    hideParticipantName?: boolean
    allowAdd?: boolean
    endTime?: number
    messageSecret?: Buffer | Uint8Array
    contextInfo?: Record<string, any>
}

export interface AccountDisclosure { id: string; type?: string; stage?: number; version?: string; timestamp?: number }
export interface ChatNoteInput { content: string; id?: string; createdAt?: number }
export interface ReportChatOptions { messages: any[]; subject?: string }
export interface ReportChatResult { reportId?: string }

export interface WASocket {
    ev: {
        on(event: string, listener: (...args: any[]) => void): void
        off(event: string, listener: (...args: any[]) => void): void
        emit(event: string, ...args: any[]): boolean
        [key: string]: any
    }
    ws: any
    user?: { id: string; lid?: string; name?: string }
    logger: Logger
    authState: AuthState
    sendMessage(jid: string, content: Record<string, any>, options?: Record<string, any>): Promise<any>
    /**
     * Post a quiz to a @newsletter channel (pollCreationMessageV5, type="poll",
     * meta polltype="creation"). Resolves after the channel ACK; the returned
     * message key carries server_id. Same as sendMessage(jid, { poll: { ...quiz, pollType: 1 } }, options).
     */
    newsletterSendQuiz(jid: string, quiz: QuizContent, options?: Record<string, any>): Promise<any>
    /** Alias of newsletterSendQuiz */
    sendNewsletterQuiz(jid: string, quiz: QuizContent, options?: Record<string, any>): Promise<any>
    /** Vote in a chat/group poll; [] withdraws. @newsletter polls are not supported yet. */
    votePoll(pollMsg: any, options: string | string[], sendOptions?: Record<string, any>): Promise<any>
    /** Alias of votePoll */
    sendPollVote(pollMsg: any, options: string | string[], sendOptions?: Record<string, any>): Promise<any>
    /** Answer a chat/group quiz with exactly one option; cannot withdraw. @newsletter quizzes are not supported yet. */
    voteQuiz(quizMsg: any, answer: string, sendOptions?: Record<string, any>): Promise<any>
    /** Alias of voteQuiz */
    sendQuizVote(quizMsg: any, answer: string, sendOptions?: Record<string, any>): Promise<any>
    newsletterFetchStatuses(jid: string, options?: { count?: number; viewRole?: string }): Promise<NewsletterChannelStatuses>
    newsletterFetchStatusUpdates(jid: string, options?: { after?: string | number; count?: number }): Promise<NewsletterChannelStatuses>
    /** Label a channel post as AI-generated content (owner/admin). serverId = key.server_id of the post. */
    newsletterLabelAiContent(jid: string, serverId: string | number, messageType?: string): Promise<any>
    /** Label a channel post as paid partnership (owner/admin). serverId = key.server_id of the post. */
    newsletterLabelPaidPartnership(jid: string, serverId: string | number, messageType?: string): Promise<any>
    newsletterStarIncrement(jid: string, serverId: string | number, extra?: Record<string, any>): Promise<any>
    newsletterStarDecrement(jid: string, serverId: string | number, extra?: Record<string, any>): Promise<any>
    newsletterDomainPreviewability(domains: string | string[]): Promise<any>
    relayMessage(jid: string, message: any, options?: Record<string, any>): Promise<string>
    /** Full call link (prefix + token); event = { startTime } in Unix seconds for a planned call */
    createCallLink(type: 'audio' | 'video', event?: { startTime: number } | number, timeoutMs?: number, options?: { waitingRoom?: boolean }): Promise<string>
    toggleCallLinkWaitingRoom(linkOrToken: string, enabled: boolean, media?: 'audio' | 'video'): Promise<any>
    rejectCall(callId: string, from: string): Promise<void>
    /** Signaling only: does not carry VoIP audio */
    acceptCall(callId: string, to: string, creator?: string | Record<string, any>, options?: Record<string, any>): Promise<any>
    muteCall(callId: string, to: string, creator?: string | boolean, muted?: boolean): Promise<any>
    endCall(callId: string, from: string, reason?: string | Record<string, any>, options?: Record<string, any>): Promise<any>
    raiseHand(callId: string, to: string, creator: string, raised?: boolean): Promise<any>
    screenShare(callId: string, to: string, creator: string, started?: boolean, screenShareId?: string | number): Promise<any>
    setCallStanzaHandler(handler: ((node: any) => any) | undefined | null): void
    /**
     * Group voice chats (experimental, signaling only, no VoIP audio).
     * startVoiceChat opens a drop-in audio room in a group; join/wave/leave act on
     * an existing one by callId + creator. waveVoiceChat with no users waves the
     * whole group, with users waves only those JIDs.
     */
    startVoiceChat(groupJid: string | VoiceChatOptions, options?: VoiceChatOptions): Promise<VoiceChatResult>
    joinVoiceChat(callId: string | VoiceChatOptions, creator?: string, groupJid?: string | VoiceChatOptions, options?: VoiceChatOptions): Promise<VoiceChatResult>
    waveVoiceChat(callId: string | VoiceChatOptions, creator?: string, groupJid?: string | string[] | VoiceChatOptions, options?: VoiceChatOptions): Promise<VoiceChatResult>
    waveAllVoiceChat(callId: string | VoiceChatOptions, creator?: string, groupJid?: string | VoiceChatOptions, options?: VoiceChatOptions): Promise<VoiceChatResult>
    leaveVoiceChat(callId: string | VoiceChatOptions, creator?: string, groupJid?: string | VoiceChatOptions, options?: VoiceChatOptions): Promise<VoiceChatResult>
    reorderLabels(orderedIds: readonly number[]): Promise<void>
    upsertChatNote(jid: string, note: ChatNoteInput): Promise<string>
    reportChat(jid: string, options: ReportChatOptions): Promise<ReportChatResult>
    fetchAccountDisclosures(): Promise<AccountDisclosure[]>
    fetchNewChatThreadCap(): Promise<Record<string, any>>
    resolveUsers(jids: string[]): Promise<Set<string>>
    getOwnJids(): string[]
    end(error?: Error): void
    logout(message?: string): Promise<void>
    [key: string]: any
}

export declare function makeWASocket(config?: SocketConfig): WASocket
export default makeWASocket

export declare const proto: any

export declare const Browsers: {
    ubuntu(browser: string): [string, string, string]
    macOS(browser: string): [string, string, string]
    windows(browser: string): [string, string, string]
    linux(browser: string): [string, string, string]
    chrome(): [string, string, string]
    /** isBusiness boolean (NOT an Android version); legacy '14'/14 = Business, '13'/13 = personal */
    android(isBusiness?: boolean | 'smba' | '13' | '14' | 13 | 14): [string, string, string]
    iphone(version?: string): [string, string, string]
    appropriate(browser: string): [string, string, string]
    custom(platform: string, browser: string, version?: string): [string, string, string]
    [key: string]: any
}

export declare const DisconnectReason: {
    connectionClosed: 428
    connectionLost: 408
    connectionReplaced: 440
    timedOut: 408
    loggedOut: 401
    badSession: 500
    restartRequired: 515
    multideviceMismatch: 411
    forbidden: 403
    unavailableService: 503
}

export interface AuthEncryptionOptions { /** 32-byte AES-256 key (Buffer/hex/base64); or set MBAILEYS_AUTH_ENCRYPTION_KEY. false disables. */ encryptionKey?: Buffer | Uint8Array | string | boolean }
export declare function useMultiFileAuthState(folder: string, options?: AuthEncryptionOptions): Promise<{ state: AuthState; saveCreds: () => Promise<void> }>
export declare function useSingleFileAuthState(filename: string, logger?: Logger | AuthEncryptionOptions, options?: AuthEncryptionOptions): { state: AuthState; saveState: () => void; saveCreds: () => void }
export declare function useSqliteAuthState(dbPath: string, options?: AuthEncryptionOptions & { driver?: string; namespace?: string; busyWaitMs?: number }): { state: AuthState; saveCreds: () => void | Promise<void>; saveState: () => void | Promise<void>; deleteState: () => void | Promise<void>; close?: () => void | Promise<void> }
export declare function openSqliteAuthStore(dbPath: string, options?: AuthEncryptionOptions & { driver?: string; busyWaitMs?: number }): { account: (id: string) => { state: AuthState; saveCreds: () => void | Promise<void>; saveState: () => void | Promise<void>; deleteState: () => void | Promise<void>; close: () => void | Promise<void> }; listAccounts: () => string[] | Promise<string[]>; deleteAccount: (id: string) => void | Promise<void>; close: () => void | Promise<void> }
export declare function useMongoFileAuthState(collection: any, options?: string | (AuthEncryptionOptions & { namespace?: string })): Promise<{ state: AuthState; saveCreds: () => Promise<void> }>
export interface PostgresAuthStoreOptions extends AuthEncryptionOptions { /** pg Pool; stays caller-owned, close() does not end it, and the optional pg package is then not needed */ pool?: any; connectionString?: string; /** default 'auth_state', may be schema-qualified */ tableName?: string; namespace?: string; /** extra pg Pool config (connectionString path only) */ poolOptions?: Record<string, any>; /** pg Pool constructor override */ Pool?: any; /** per-query/connect timeout ms, default 60000, 0 disables */ queryTimeoutMs?: number }
export declare function openPostgresAuthStore(input: string | PostgresAuthStoreOptions | any, options?: PostgresAuthStoreOptions): Promise<{ state: AuthState; saveCreds: () => Promise<void>; saveState: () => Promise<void>; close: () => Promise<void> }>

export interface DecodedJid { server: string; user: string; agent?: number; domainType: number; device?: number }
export declare function jidDecode(jid: string): DecodedJid | undefined
export declare function jidEncode(user: string, server: string, device?: number, agent?: number): string
export declare function jidNormalizedUser(jid: string): string
export declare function isPnUser(jid: string | undefined | null): boolean
export declare function isLidUser(jid: string | undefined | null): boolean
export declare function isHostedPnUser(jid: string | undefined | null): boolean
export declare function isHostedLidUser(jid: string | undefined | null): boolean
export declare function isJidUser(jid: string | undefined | null): boolean
export declare function isUserJid(jid: string | undefined | null): boolean
export declare function isValidJid(jid: string | undefined | null): boolean
export declare function isJidGroup(jid: string | undefined | null): boolean
export declare function isJidNewsletter(jid: string | undefined | null): boolean
export declare function isJidBroadcast(jid: string | undefined | null): boolean
export declare function isJidStatusBroadcast(jid: string | undefined | null): boolean
export declare function isJidBot(jid: string | undefined | null): boolean
export declare function isJidMetaAI(jid: string | undefined | null): boolean
export declare function areJidsSameUser(jid1: string, jid2: string): boolean
export declare function areJidsSameAccount(jid1: string, jid2: string): boolean

export declare function extractAudioStickerMessage(content: any): { stickerMessage?: any; audioMessage?: any } | undefined
export declare const LabelAssociationType: { Chat: 'label_jid'; Message: 'label_message' }
export declare const RichSubMessageType: Record<string, number> & Record<number, string>
export declare const CodeHighlightType: Record<string, number> & Record<number, string>

/** Builder classes: see README "Builders" section. */
export declare const CFC: any
export declare const CFCBuilder: any
export declare const AIRich: any
export declare const A2UI: any
export declare const scheduledMessageRetentionSeconds: any
export declare const sendA2UIWidget: (client: WASocket, jid: string, options: Record<string, any>) => Promise<any>
export declare const Button: any
export declare const Carousel: any

// Remaining public exports (typed as any for now, see header).
export declare const logger: Logger
export declare const ALL_WA_PATCH_NAMES: any
export declare const AssociationType: any
export declare const BUSINESS_CATEGORIES: any
export declare const BinaryInfo: any
export declare const BufferJSON: any
export declare const ButtonHeaderType: any
export declare const ButtonType: any
export declare const CALL_AUDIO_PREFIX: any
export declare const CALL_VIDEO_PREFIX: any
export declare const CAPTIONED_MEDIA: any
export declare const CHAT_THEME_FUTURE_TOLERANCE_MS: any
export declare const CarouselCardType: any
export declare const Curve: any
export declare const DECRYPTION_RETRY_CONFIG: any
export declare const DEFAULT_CACHE_TTLS: any
export declare const DEFAULT_CONNECTION_CONFIG: any
export declare const DEFAULT_DOWNLOAD_MAX_BYTES: any
export declare const DEFAULT_ORIGIN: any
export declare const DEFAULT_RECENT_MESSAGE_CACHE_SIZE: any
export declare const DEF_CALLBACK_PREFIX: any
export declare const DEF_TAG_PREFIX: any
export declare const DICT_VERSION: any
export declare const FLAG_BYTE: any
export declare const FLAG_EVENT: any
export declare const FLAG_EXTENDED: any
export declare const FLAG_FIELD: any
export declare const FLAG_GLOBAL: any
export declare const FORM_NATIVE_FLOW: any
export declare const GROUP_HISTORY_BUNDLE_TIME_LIMIT_SECONDS: any
export declare const GROUP_HISTORY_MAX_DOWNLOAD_BYTES: any
export declare const GROUP_HISTORY_MAX_INFLATED_BYTES: any
export declare const GROUP_HISTORY_MAX_RECORDS: any
export declare const GROUP_HISTORY_MESSAGE_COUNT_LIMIT: any
export declare const GROUP_HISTORY_MIMETYPE: any
export declare const GROUP_HISTORY_PIN_LIMIT: any
export declare const GROUP_HISTORY_RECEIVER_TIME_LIMIT_SECONDS: any
export declare const GROUP_HISTORY_TIME_LIMIT_SECONDS: any
export declare const GROUP_HISTORY_TOGGLE_ACTION: any
export declare const GroupHistoryToggleMode: any
export declare const INITIAL_PREKEY_COUNT: any
export declare const JS_KEYWORDS: any
export declare const KEY_BUNDLE_TYPE: any
export declare const KEY_FIELDS: any
export declare const KNOWN_USERNAMES_MAX: any
export declare const LANGUAGE_KEYWORDS: any
export declare const LEXER_REGEX: any
export declare const LT_HASH_ANTI_TAMPERING: any
export declare const ListType: any
export declare const LiveMap: any
export declare const MAX_IMAGE_PIXELS: any
export declare const MAX_LATEX_DENSITY: any
export declare const MAX_LATEX_INPUT_CHARS: any
export declare const MAX_LATEX_SCALE: any
export declare const MAX_STATUS_MENTIONS: any
export declare const MEDIA_HKDF_INFO_OVERRIDES: any
export declare const MEDIA_HKDF_KEY_MAPPING: any
export declare const MEDIA_KEYS: any
export declare const MEDIA_PATH_MAP: any
export declare const MEDIA_RETRY_STATUS_MAP: any
export declare const META_AI_JID: any
export declare const MIN_PREKEY_COUNT: any
export declare const MIN_PREKEY_UPLOAD_PAUSE_SECONDS: any
export declare const MIN_UPLOAD_INTERVAL: any
export declare const MISSING_KEYS_ERROR_TEXT: any
export declare const MessageRetryManager: any
export declare const MessageSearchManager: any
export declare const MessageSecretStore: any
export declare const MessageSecurityStore: any
export declare const MexOperations: any
export declare const MexUpdatesOperations: any
export declare const NACK_REASONS: any
export declare const NOISE_MODE: any
export declare const NOISE_WA_HEADER: any
export declare const NO_MESSAGE_FOUND_ERROR_TEXT: any
export declare const OFFICIAL_BIZ_JID: any
export declare const OFFLINE_BATCH_DEBOUNCE_MS: any
export declare const OFFLINE_BATCH_SIZE: any
export declare const ObjectRepository: any
export declare const OnDemandLRU: any
export declare const PHONENUMBER_MCC: any
export declare const PHONE_CONNECTION_CB: any
export declare const PRESET_TEMPLATES: any
export declare const PROCESSABLE_HISTORY_TYPES: any
export declare const PSA_WID: any
export declare const PYTHON_KEYWORDS: any
export declare const ProtocolType: any
export declare const QueryIds: any
export declare const ReachoutTimelockEnforcementType: any
export declare const RetryReason: any
export declare const SCHEDULED_MESSAGE_MAX_SECONDS: any
export declare const SCHEDULED_MESSAGE_MIN_SECONDS: any
export declare const SCHEDULED_MESSAGE_RETENTION_SECONDS: any
export declare const SERVER_JID: any
export declare const STATUS_AUDIENCE_DEFAULT_EMOJI: any
export declare const STATUS_AUDIENCE_DEFAULT_LIST_NAME: any
export declare const STATUS_AUDIENCE_MODES: any
export declare const STATUS_BACKGROUNDS: any
export declare const STATUS_BROADCAST_JID: any
export declare const STATUS_EXPIRY_SECONDS: any
export declare const STATUS_FONTS: any
export declare const STATUS_NOTIFICATION_TYPES: any
export declare const STORIES_JID: any
export declare const S_WHATSAPP_NET: any
export declare const StatusHelper: any
export declare const SyncState: any
export declare const TC_TOKEN_INDEX_KEY: any
export declare const TemplateManager: any
export declare const UNAUTHORIZED_CODES: any
export declare const UNSUPPORTED_STATUS_SESSION_ERROR_TEXT: any
export declare const UPLOAD_TIMEOUT: any
export declare const URL_REGEX: any
export declare const USyncBotProfileProtocol: any
export declare const USyncBusinessProtocol: any
export declare const USyncContactProtocol: any
export declare const USyncDeviceProtocol: any
export declare const USyncDisappearingModeProtocol: any
export declare const USyncLIDProtocol: any
export declare const USyncQuery: any
export declare const USyncStatusProtocol: any
export declare const USyncTextStatusProtocol: any
export declare const USyncFeaturesProtocol: any
export declare const USyncUser: any
export declare const USyncUsernameProtocol: any
export declare const UsernameError: any
export declare const UsernameInvalidError: any
export declare const UsernameNotFoundError: any
export declare const UsernameProtocolError: any
export declare const UsernameResolutionError: any
export declare const UsernameResolutionTimeoutError: any
export declare const WAJIDDomains: any
export declare const WAMessageAddressingMode: any
export declare const WAMessageStatus: any
export declare const WAMessageStubType: any
export declare const WAProto: any
export declare const WA_CERT_DETAILS: any
export declare const WA_DEFAULT_EPHEMERAL: any
export declare const WEB_EVENTS: any
export declare const WEB_GLOBALS: any
export declare const stringifyMessageIdentity: any
export declare const isSameMessageIdentity: any
export declare const messageIdentityById: any
export declare const whenEventSent: any
export declare const XWAPaths: any
export declare const XWAPathsMexUpdates: any
export declare const addTransactionCapability: any
export declare const aesDecrypt: any
export declare const aesDecryptCTR: any
export declare const aesDecryptGCM: any
export declare const aesDecryptWithIV: any
export declare const aesEncrypWithIV: any
export declare const aesEncrypt: any
export declare const aesEncryptCTR: any
export declare const aesEncryptGCM: any
export declare const aggregateMessageKeysNotFromMe: any
export declare const applyCopyButtonFormat: any
export declare const applyPrivacyExceptionChanges: any
export declare const asciiDecode: any
export declare const asciiEncode: any
export declare const assertChatThemeEligible: any
export declare const assertCompleteBundle: any
export declare const assertMeId: any
export declare const assertMediaContent: any
export declare const assertNodeErrorFree: any
export declare const assertPublicHttpUrl: any
export declare const assertValidCreds: any
export declare const binaryNodeToString: any
export declare const bindWaitForConnectionUpdate: any
export declare const bindWaitForEvent: any
export declare const botMetadataCertificate: any
export declare const botMetadataSignature: any
export declare const bufferSource: any
export declare const buildAcceptCallNode: any
export declare const buildBookingConfirmationButton: any
export declare const buildBotForwardedMessage: any
export declare const buildButtonsMessage: any
export declare const buildCallDurationNode: any
export declare const buildFormNativeFlow: any
export declare const buildGroupHistoryReportingNode: any
export declare const buildInteractiveContent: any
export declare const buildInteractiveMessage: any
export declare const buildListMessage: any
export declare const buildListSections: any
export declare const buildMenuSelection: any
export declare const buildMuteCallNode: any
export declare const buildNativeFlowButton: any
export declare const buildNativeFlowResponse: any
export declare const buildPaymentButton: any
export declare const buildPollAddOptionLists: any
export declare const buildPollAddOptionMessage: any
export declare const buildEventEditMessage: any
export declare const buildPrivacyExceptionsQuery: any
export declare const buildPrivacyExceptionsUpdate: any
export declare const buildReplyButtons: any
export declare const buildRequestContactInfoButton: any
export declare const buildRichContextInfo: any
export declare const buildScheduledMessageMetaNode: any
export declare const buildStickerReuploadRequest: any
export declare const buildTerminateCallNode: any
export declare const buildThemeSetting: any
export declare const computeVoiceChatPhash: (memberLids: string[]) => string
export declare const buildVoiceChatJoinNode: any
export declare const buildVoiceChatStartNode: any
export declare const buildVoiceChatWaveNode: any
export declare const buildWhatsAppFlowButton: any
export declare const bytesField: any
export declare const bytesToCrockford: any
export declare const captureEventStream: any
export declare const captureUnifiedResponse: any
export declare const chatModificationToAppPatch: any
export declare const checkForWaWebUpdate: any
export declare const classifyMediaUploadError: any
export declare const cleanMessage: any
export declare const cloneAuthValue: any
export declare const compressGroupHistory: any
export declare const computeCsToken: any
export declare const computeSecurityCode: any
export declare const configureSuccessfulPairing: any
export declare const constructJidWithDevice: any
export declare const convertLatexToPng: any
export declare const convertLatexToSvg: any
export declare const convertToVoiceNote: any
export declare const createAudioStatus: any
export declare const createContactCard: any
export declare const createContactCards: any
export declare const createHash: any
export declare const createImageStatus: any
export declare const createJidPlotter: any
export declare const createKnownUsernames: any
export declare const createMessageSearch: any
export declare const createScheduledMessageEnvelope: any
export declare const createSignalIdentity: any
export declare const createTemplateManager: any
export declare const createTextStatus: any
export declare const createVideoStatus: any
export declare const debouncedTimeout: any
export declare const decodeBinaryNode: any
export declare const decodeDecompressedBinaryNode: any
export declare const decodeGroupHistory: any
export declare const decodeGroupHistoryBundle: any
export declare const decodeMediaRetryNode: any
export declare const decodeMessageNode: any
export declare const decodePatches: any
export declare const decodePollAddOptionMessage: any
export declare const decodeScheduledMessageRevealKey: any
export declare const decodeSyncActionData: any
export declare const decodeSyncdMutations: any
export declare const decodeSyncdPatch: any
export declare const decodeSyncdSnapshot: any
export declare const decompressGroupHistory: any
export declare const decompressingIfRequired: any
export declare const decryptAuthValue: any
export declare const decryptComment: any
export declare const decryptConditionalRevealMessage: any
export declare const decryptEditMessage: any
export declare const decryptEditMessageContent: any
export declare const decryptEventEdit: any
export declare const decryptEventResponse: any
export declare const decryptMediaRetryData: any
export declare const decryptMessageNode: any
export declare const decryptPollAddOption: any
export declare const decryptPollEdit: any
export declare const decryptPollVote: any
export declare const decryptPollVoteMessage: any
export declare const decryptReaction: any
export declare const decryptSecretAddon: any
export declare const defaultReconnectPolicy: any
export declare const delay: any
export declare const delayCancellable: any
export declare const derivePairingCodeKey: any
export declare const downloadAndProcessHistorySyncNotification: any
export declare const downloadContentFromMessage: any
export declare const downloadEncryptedContent: any
export declare const downloadExternalBlob: any
export declare const downloadExternalPatch: any
export declare const downloadGroupHistoryBundle: any
export declare const downloadHistory: any
export declare const downloadMediaMessage: any
export declare const downloadPlainContent: any
export declare const emitNewsletterLiveUpdate: any
export declare const encodeBase64EncodedStringForUpload: any
export declare const encodeBigEndian: any
export declare const encodeBinaryNode: any
export declare const encodeGroupHistory: any
export declare const encodeNewsletterMessage: any
export declare const encodePollAddOptionMessage: any
export declare const encodeSecurityCodeQr: any
export declare const encodeSignedDeviceIdentity: any
export declare const encodeSyncActionData: any
export declare const encodeSyncdPatch: any
export declare const encodeVarint: any
export declare const encodeWAM: any
export declare const encodeWAMessage: any
export declare const encryptAuthValue: any
export declare const encryptMediaRetryRequest: any
export declare const encryptedStream: any
export declare const extensionForMediaMessage: any
export declare const extractAddressingContext: any
export declare const extractDeviceJids: any
export declare const extractE2ESessionFromRetryReceipt: any
export declare const extractIE: any
export declare const extractImageThumb: any
export declare const extractMessageContent: any
export declare const extractMessageText: any
export declare const extractNewsletterMessageMeta: any
export declare const extractPhoneNumber: any
export declare const extractSyncdPatches: any
export declare const extractUrlFromText: any
export declare const extractVideoThumb: any
export declare const fetchLatestBaileysVersion: any
export declare const fetchLatestWaWebVersion: any
export declare const fileSource: any
export declare const findUnknownReceiptIds: any
export declare const flushEvents: any
export declare const MAX_USED_MESSAGE_WAIT_MS: any
export declare const registerReceiver: any
export declare const waitForDelivery: any
export declare const notifyDelivered: any
export declare const formatJidDisplay: any
export declare const fromUnicodeEscape: any
export declare const generateCodeBlockContent: any
export declare const generateEventResponseMessage: any
export declare const generateForwardMessageContent: any
export declare const generateGroupHistoryReportingTokens: any
export declare const generateLatexContent: any
export declare const generateLatexImageContent: any
export declare const generateLatexInlineImageContent: any
export declare const generateLinkPreviewIfRequired: any
export declare const generateListContent: any
export declare const generateLoginNode: any
export declare const generateMarkdownContent: any
export declare const generateMdTagPrefix: any
export declare const generateMessageID: any
export declare const generateOrGetPreKeys: any
export declare const generateParticipantHashV2: any
export declare const generatePollUpdateMessage: any
export declare const generateProfilePicture: any
export declare const generateRegistrationId: any
export declare const generateRegistrationNode: any
export declare const generateRichAIResponseContent: any
export declare const generateRichHtmlContent: any
export declare const generateRichMessageContent: any
export declare const generateSignalPubKey: any
export declare const generateStatusMentionMessage: any
export declare const generateStatusMessageId: any
export declare const generateTableContent: any
export declare const generateThumbnail: any
export declare const generateUnifiedResponseContent: any
export declare const generateVCard: any
export declare const generateVCards: any
export declare const generateWAMessage: any
export declare const generateWAMessageContent: any
export declare const generateWAMessageFromContent: any
export declare const generateWAMessageFromImagePoll: any
export declare const getAggregateResponsesInEventMessage: any
export declare const getAggregateVotesInPollMessage: any
export declare const getAllBinaryNodeChildren: any
export declare const getAndroidBrowserInfo: any
export declare const getAppStateKeyVersions: any
export declare const getAudioDuration: any
export declare const getAudioWaveform: any
export declare const getBinaryFilteredBizBot: any
export declare const getBinaryFilteredButtons: any
export declare const getBinaryNodeChild: any
export declare const getBinaryNodeChildBuffer: any
export declare const getBinaryNodeChildString: any
export declare const getBinaryNodeChildUInt: any
export declare const getBinaryNodeChildren: any
export declare const getBinaryNodeMessages: any
export declare const getBizBinaryNode: any
export declare const getBizNodeForMessage: any
export declare const getBusinessCategoryName: any
export declare const getCallStatusFromNode: any
export declare const getChatId: any
export declare const getChatThemeChange: any
export declare const getCodeFromWSError: any
export declare const getContentType: any
export declare const getCurrentSenderInfo: any
export declare const getDevice: any
export declare const getEphemeralExpiration: any
export declare const getErrorCodeFromStreamError: any
export declare const getFile: any
export declare const getFileType: any
export declare const getFirstSync: any
export declare const getHistoryMsg: any
export declare const getHttpStream: any
export declare const getInteractiveOptions: any
export interface FlowResponseField {
    /** ID of the screen holding this field. */
    screenId: string
    /** Component type reported by WhatsApp. */
    type: string
    /** Field name. */
    name: string
    /** Field label as text or localized object. */
    label: string | Record<string, unknown>
    /** Value submitted by the user, if any. */
    value?: unknown
    /** Whether the client marked this field as sensitive (`sensitive` or `isSensitive`). */
    isSensitive: boolean
}

export interface FlowResponse {
    /** Flow ID (`wa_flow_response_params.flow_id`). */
    flowId: string
    /** Flow name (`wa_flow_response_params.flow_name`). */
    flowName: string
    /** Flow response bubble title (`wa_flow_response_params.title`). */
    title: string
    /** Every answered component across screens, in order. */
    fields: FlowResponseField[]
    /** Flattened answers keyed by field `name` (duplicate names keep the last value). */
    answers: Record<string, unknown>
}

/** Media upload accepted inside a raw proto message: Buffer, { url }, { path } or { stream }. */
export type RawMediaUpload = Buffer | Uint8Array | { url: string | URL } | { path: string } | { stream: any }

/**
 * Raw protobuf content for sendMessage (original #3579): any proto.IMessage,
 * with `upload: RawMediaUpload` allowed on image/video/ptv/audio/document/
 * sticker messages at any depth and `jpegThumbnail: { upload }` for a
 * thumbnail made from an image. The older { raw: true, ...proto } form works too.
 */
export type RawMessageContent = { raw: Record<string, any> } | ({ raw: true } & Record<string, any>)

export declare function getInteractiveResponse(message: any): {
    type: string
    id?: string
    text?: string
    name?: string
    version?: number
    paramsJson?: string
    params?: any
    /** The answers, if this is the reply to a form. */
    answers?: Record<string, any>
    /** Flattened Flow response, if this is a `galaxy_message` reply with `wa_flow_response_params`. */
    flowResponse?: FlowResponse
    quotedId?: string
    quotedParticipant?: string
    [key: string]: any
} | undefined
export declare const getIosBrowserInfo: any
export declare const getJidVariants: any
export declare const getKeyAuthor: any
export declare const getMathJax: any
export declare const getMediaKeys: any
export declare const getMediaRetryKey: any
export declare const getMenuOptions: any
export declare const getMessageKeyUsernames: any
export declare const getMessageReportingToken: any
export declare const getMessageSecret: any
export declare const getMessageSecretKeyId: any
export declare const getNativeFlowName: any
export declare const getNextPreKeys: any
export declare const getNextPreKeysNode: any
export declare const getPlatformId: any
export declare const getPreKeyUploadWait: any
export declare const getPreKeys: any
export declare const getRawMediaUploadData: any
export declare const getRemoteJidFromMessage: any
export declare const getReportingTokenContent: any
export declare const getReportingTokenKey: any
export declare const getSenderPn: any
export declare const getSentUploads: any
export declare const getServerFromDomainType: any
export declare const getStatusCodeForMediaRetry: any
export declare const getStatusFromReceiptType: any
export declare const getStatusJid: any
export declare const getStatusMention: any
export declare const getStatusMentionMetaAttrs: any
export declare const getStatusSessionScope: any
export declare const getStickerReaction: any
export declare const getStream: any
export declare const getUrlFromDirectPath: any
export declare const getUrlInfo: any
export declare const getVideoMetadata: any
export declare const getVoiceNoteIssues: any
export declare const getWAUploadToServer: any
export declare const getWebInfo: any
export declare const handleIdentityChange: any
export declare const hasContent: any
export declare const hasConversation: any
export declare const hasGroupStatusWrapper: any
export declare const hasNonNullishProperty: any
export declare const hkdf: any
export declare const hkdfInfoKey: any
export declare const hmacSign: any
export declare const initAuthCreds: any
export declare const inspectMedia: any
export declare const isAndroidBrowser: any
export declare const isAnimatedWebp: any
export declare const isAnimatedWebpFile: any
export declare const isChatThemeEligibleJid: any
export declare const isEncryptedAuthValue: any
export declare const isExpiredDisappearingMessage: any
export declare const isFromThisDevice: any
export declare const isGroupHistoryReceiver: any
export declare const isGroupHistoryShareableMessage: any
export declare const isGroupStatusAddon: any
export declare const isGroupStatusMessage: any
export declare const isGroupStatusStanza: any
export declare const isHistoryNetworkError: any
export declare const isIosBrowser: any
export declare const isJidTarget: any
export declare const isNoHybridInteractivePatch: any
export declare const isPlainAuthObject: any
export declare const isPublicAddress: any
export declare const isRealMessage: any
export declare const isRegularUser: any
export declare const isSameNewsletterUpload: any
export declare const isSameUser: any
export declare const isSelf: any
export declare const isStickerUrlExpired: any
export declare const isStringNullOrEmpty: any
export declare const DEFAULT_TC_TOKEN_LIFETIME: any
export declare const canDeleteTcToken: any
export declare const parseTcTokenLifetime: any
export declare const isTcTokenExpired: any
export declare const shouldSendNewTcToken: any
export declare const isUsernameTarget: any
export declare const isValidUsername: any
export declare const isWABusinessPlatform: any
export declare const isWhatsAppMediaHost: any
export declare const issueTcTokenIfNeeded: any
export declare const jidAddressKind: any
export declare const joinOpusFrames: any
export declare const loadMusicMetadata: any
export declare const makeAddressChangeFilter: any
export declare const makeBoundedLRU: any
export declare const makeCacheManagerAuthState: any
export declare const makeCacheableSignalKeyStore: any
export declare const makeCommentMessage: any
export declare const makeEventBuffer: any
export declare const makeEventInviteMessage: any
export declare const makeGroupStatusAttribution: any
export declare const makeGroupStatusReactionMessage: any
export declare const makeInMemoryStore: any
export declare const makeKeyedMutex: any
export declare const makeMessageAssociation: any
export declare const makeMutex: any
export declare const makeNewsletterAdminInviteMessage: any
export declare const makeNewsletterFollowerInviteMessage: any
export declare const makeNewsletterStatusAttribution: any
export declare const makeNewsletterStatusSender: any
export declare const makeNoiseHandler: any
export declare const makeNonAdminMessageCheck: any
export declare const makeOfflineNodeProcessor: any
export declare const makeOrderedDictionary: any
export declare const makePixCode: any
export declare const makePollAddOptionMessage: any
export declare const makePreKeyDigestCheck: any
export declare const makeQuestionMessage: any
export declare const makeQuestionReplyMessage: any
export declare const makeQuestionResponseMessage: any
export declare const makeScheduledCallCreationMessage: any
export declare const makeScheduledCallEditMessage: any
export declare const makeSendRateLimiter: any
export declare const makeStatusAddYoursAssociation: any
export declare const makeStatusAudienceMetadata: any
export declare const makeStatusCloseSharingAttribution: any
export declare const makeStatusMentionMessage: any
export declare const makeStatusNotificationMessage: any
export declare const makeStatusQuestionAnswerMessage: any
export declare const makeStatusQuotedMessage: any
export declare const makeStatusStickerInteractionMessage: any
export declare const makeWhatsAppFlowButton: any
export declare const mapYielding: any
export declare const markFromThis: any
export declare const markNoHybridInteractivePatch: any
export declare const md5: any
export declare const mediaMessageSHA256B64: any
export declare const mediaUploadBackoffMs: any
export declare const memberInsert: any
export declare const mergeEditedContent: any
export declare const mergeLimitedTimeOfferParams: any
export declare const mergeReuploadedStickers: any
export declare const mutationKeys: any
export declare const newLTHashState: any
export declare const newMp4BoxBudget: any
export declare const newestAppStateSyncKeyId: any
export declare const newsletterAckKey: any
export declare const newsletterMediaHandles: any
export declare const nextTurn: any
export declare const normalizeCopyCode: any
export declare const normalizeMediaType: any
export declare const normalizeMessageContent: any
export declare const normalizePhoneToJid: any
export declare const normalizeScheduledTime: any
export declare const normalizeSticker: any
export declare const normalizeStickerList: any
export declare const normalizeUploadedWallpaper: any
export declare const normalizeUsername: any
export declare const orphanRevealKeyCacheKey: any
export declare const parseAndInjectE2ESessions: any
export declare const parseAndroidVersion: any
export declare const parseBusinessFeaturesNode: any
export declare const parseCallSignalingDetails: any
export declare const parseCatalogGraphQL: any
export declare const parseCollectionsGraphQL: any
export declare const parseDisappearingMode: any
export declare const parseFavoriteStickers: any
export declare const parseFormAnswers: any
export declare const parseJid: any
export declare const parseLinkPreviewHtml: any
export declare const parseLoginFailure: any
export declare const parseMediaUploadResponse: any
export declare const parseNativeFlowResponse: any
export declare const parseNewsletterLiveUpdate: any
export declare const parseNumberChange: any
export declare const parseOptOutListNode: any
export declare const parseOrderDetailsGraphQL: any
export declare const parseOrderDetailsNode: any
export declare const parsePreKeyDigest: any
export declare const parsePrivacyExceptions: any
export declare const parseProductGraphQL: any
export declare const parseQuickReplies: any
export declare const parseRemovedRecentStickers: any
export declare const parseScheduledMessageMeta: any
export declare const parseStickerReuploadResults: any
export declare const parseVCard: any
export declare const parseWhatsAppFeedbackResponse: any
export declare const parseWhatsAppFlowResponse: any
export declare const patchInteractiveMessageForDevice: any
export declare const patchMessageForMdIfRequired: any
export declare const pendingScheduledMessageCacheKey: any
export declare const personalStatuses: any
export declare const plotJid: any
export declare const prepareAlbumMessageContent: any
export declare const prepareDisappearingMessageSettingContent: any
export declare const prepareModernMessageContent: any
export declare const prepareRichHtmlMessage: any
export declare const prepareRichResponseMessage: any
export declare const prepareStream: any
export declare const prepareWAMessageMedia: any
export declare const printQRIfNecessaryListener: any
export declare const probeImageDimensions: any
export declare const processGroupHistory: any
export declare const processGroupHistoryBundle: any
export declare const processHistoryMessage: any
export declare const processMessage: any
export declare const processSyncAction: any
export declare const promiseTimeout: any
export declare const publicHttpAgent: any
export declare const publicHttpsAgent: any
export declare const quickContact: any
export declare const readAndEmitEventStream: any
export declare const readAudioDuration: any
export declare const readFields: any
export declare const readHistoryChunk: any
export declare const readMp4BoxData: any
export declare const readMp4Boxes: any
export declare const readMp4TimedHeader: any
export declare const readPrivacyExceptionChanges: any
export declare const readResponseTextBounded: any
export declare const readStickerPack: any
export declare const readTcToken: any
export declare const readTcTokens: any
export declare const nativeX25519SharedKey: any
export declare const toX25519PrivateKey: any
export declare const toX25519PublicKey: any
export declare const participantNodesWithTcTokens: any
export declare const redactPaths: any
export declare const redactSecrets: any
export declare const reduceBinaryNodeToDictionary: any
export declare const refusalCode: any
export declare const registerAppStateKeyRequester: any
export declare const registerDueEvents: any
export declare const registerNewsletterMediaHandle: any
export declare const rememberUploads: any
export declare const renderLatexToPng: any
export declare const renderTemplate: any
export declare const requestAppStateKeys: any
export declare const reserveRepairPreKeyIds: any
export declare const resolveAuthEncryptionKey: any
export declare const resolveBrowser: any
export declare const resolveMessageTarget: any
export declare const resolveStatusAudience: any
export declare const resolveTcTokenJid: any
export declare const runDetached: any
export declare const runFfmpeg: any
export declare const sanitizeLogText: any
export declare const scaleMap: any
export declare const sealScheduledMessage: any
export declare const searchBusinessCategories: any
export declare const searchMessages: any
export declare const searchMessagesRegex: any
export declare const securityCodeFingerprint: any
export declare const selectGroupHistoryMessages: any
export declare const selectMenuOption: any
export declare const selectOutOfWindowPinnedMessages: any
export declare const sendDueEvents: any
export declare const sendRichHtml: any
export declare const sentScheduledMessageCacheKey: any
export declare const setChatBubbles: any
export declare const setChatTheme: any
export declare const setChatWallpaper: any
export declare const sha256: any
export declare const shareUploads: any
export declare const shouldIncludeBizBinaryNode: any
export declare const shouldIncludeReportingToken: any
export declare const shouldIncrementChatUnread: any
export declare const signedKeyPair: any
export declare const startFirstSync: any
export declare const stickerFileHash: any
export declare const storeAppStateSyncKey: any
export declare const stringField: any
export declare const toBuffer: any
export declare const toGroupHistoryWebMessageInfo: any
export declare const toMessageSecretBytes: any
export declare const toNumber: any
export declare const toOpusAudio: any
export declare const toProductGraphQLInput: any
export declare const toReadable: any
export declare const toUnicodeEscape: any
export declare const toUnified: any
export declare const tokenizeCode: any
export declare const transferDevice: any
export declare const trimUndefined: any
export declare const unixTimestampSeconds: any
export declare const unpadRandomMax16: any
export declare const unsupportedCommands: any
export declare const unwrapDeviceSentMessage: any
export declare const updateMessageWithEventResponse: any
export declare const updateMessageWithPollUpdate: any
export declare const updateMessageWithReaction: any
export declare const updateMessageWithReceipt: any
export declare const uploadChatWallpaper: any
export declare const uploadUnencryptedToWA: any
export declare const uploadingNecessaryImagesOfProduct: any
export declare const usernameOwner: any
export declare const validateMessageHistoryBundle: any
export declare const validateMessageHistoryMetadata: any
export declare const validateUsername: any
export declare const varintField: any
export declare const verifyNoiseCertificateChain: any
export declare const waChatKey: any
export declare const waLabelAssociationKey: any
export declare const waMessageID: any
export declare const watchSessions: any
export declare const withDisappearingMode: any
export declare const withMemberInsert: any
export declare const withRestartRetry: any
export declare const withSessionWatch: any
export declare const wrapGroupStatusMessage: any
export declare const wrapToBotForwardedMessage: any
export declare const writeRandomPadMax16: any
export declare const xmppPreKey: any
export declare const xmppSignedPreKey: any
export declare const diagnoseProtocol: any
export declare const makeSendQueue: any
export declare const anonymizeReplayFixture: any
