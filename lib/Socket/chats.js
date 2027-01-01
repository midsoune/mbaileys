"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const node_cache_1 = __importDefault(require("@cacheable/node-cache"))
const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const { parseQuickReplies } = require("../Utils/quick-replies")
const { parseFavoriteStickers } = require("../Utils/stickers")
const make_mutex_1 = require("../Utils/make-mutex")
const message_secret_store_1 = require("../Utils/message-secret-store")
const WABinary_1 = require("../WABinary")
const WAUSync_1 = require("../WAUSync")
const socket_1 = require("./socket")
const { executeWMexQuery } = require("./mex")
const { readTcToken, parseTcTokenLifetime } = require("../Utils/tc-token-utils")
const { startFirstSync } = require("../Utils/first-sync-settings")
const { makeNonAdminMessageCheck } = require("../Utils/admin-only-groups")
const { flushEvents } = require("../Utils/flush-events")
const { parseAccountDisclosures } = require("../Utils/account-notifications")
const { buildChatReport, readReportedJid } = require("../Utils/chat-report")
const { sha256 } = require("../Utils/crypto")
const { OnDemandLRU } = require("../Utils/bounded-lru")
const MAX_SYNC_ATTEMPTS = 2
const MESSAGE_URL_REGEX = /(https?:\/\/[^\s]+|www\.[^\s]+|[a-zA-Z0-9-]+\.[a-zA-Z]{2,}[^\s]*)/i
// The domain alternative backtracks quadratically on a long no-space token (65k chars blocked ~5.5s), and this
// runs on every incoming message: scan token by token with each token bounded, so long legitimate text still
// finds its link without the quadratic blowup.
const hasMessageUrl = (text) => {
    if (typeof text !== 'string') return false
    for (const token of text.split(/\s+/)) {
        if (token && MESSAGE_URL_REGEX.test(token.slice(0, 2048))) return true
    }
    return false
}

const decodeX = (jid) => {
    if (!jid || typeof jid !== 'string' || !jid.includes('@')) {
        return jid
    }

    const decoded = WABinary_1.jidDecode(jid)
    return decoded
        ? WABinary_1.jidEncode(decoded.user, decoded.server)
        : jid
}

const isLid = (jid) => WABinary_1.isLidUser(jid)

const formatTimestamp = (timestamp) => {
    const seconds = Number(Utils_1.toNumber(timestamp))
    if (!Number.isFinite(seconds) || seconds <= 0) {
        return null
    }

    return new Date(seconds * 1000).toLocaleString('fr-FR', {
        timeZone: 'Africa/Casablanca',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
    })
}

// Extract privacy category settings from a privacy IQ response, returning `undefined` when the query timed out or
// yielded no privacy node.
const extractPrivacySettings = (result) => {
    const privacyNode = WABinary_1.getBinaryNodeChild(result, 'privacy')
    if (!privacyNode) return undefined
    const settings = WABinary_1.reduceBinaryNodeToDictionary(privacyNode, 'category')
    // blacklist lists can ride in the same result as <list> nodes (separate iq results in WA Web);
    // surface which categories have one even when the category value alone would not say so
    const blacklists = WABinary_1.getBinaryNodeChildren(privacyNode, 'list')
        .filter(list => list.attrs?.value === 'contact_blacklist' && list.attrs?.name)
        .map(list => list.attrs.name)
    for (const name of blacklists) settings[name] = 'contact_blacklist'
    if (blacklists.length) settings.blacklists = [...new Set(blacklists)]
    return settings
}


const STATUS_AUDIENCE_MODES = ['ALLOW_LIST', 'DENY_LIST', 'CONTACTS', 'CLOSE_FRIENDS', 'CUSTOM_LIST']

// Normalize a WHOLE status-audience setting (#3365). WhatsApp stores status privacy as one block: updateStatusAudience
// replaces it entirely, so any list left out is deleted from the phone too.
const normalizeStatusAudienceSetting = (setting) => {
    if (!setting || typeof setting !== 'object' || Array.isArray(setting)) {
        throw new boom_1.Boom('updateStatusAudience requires the complete status audience setting object', { statusCode: 400 })
    }
    const modeName = (m) => typeof m === 'number' ? STATUS_AUDIENCE_MODES[m] : m
    const mode = modeName(setting.mode)
    if (!STATUS_AUDIENCE_MODES.includes(mode)) {
        throw new boom_1.Boom(`updateStatusAudience mode must be one of: ${STATUS_AUDIENCE_MODES.join(' - ')}`, { statusCode: 400 })
    }
    if (!Array.isArray(setting.customLists)) {
        throw new boom_1.Boom('updateStatusAudience replaces the whole setting: customLists is required (pass [] only to delete every list)', { statusCode: 400 })
    }
    const normJids = (list) => [...new Set((Array.isArray(list) ? list : [])
        .map(j => typeof j === 'string' ? WABinary_1.jidNormalizedUser(j) : '')
        .filter(Boolean))]
    return {
        mode,
        userJid: normJids(setting.userJid),
        modes: (Array.isArray(setting.modes) && setting.modes.length ? setting.modes : [mode]).map(modeName),
        customLists: setting.customLists.map((list, i) => {
            if (!list || typeof list !== 'object' || !list.listId) {
                throw new boom_1.Boom(`updateStatusAudience customLists[${i}].listId is required`, { statusCode: 400 })
            }
            return {
                listId: String(list.listId),
                name: list.name ?? list.listName ?? '',
                emoji: list.emoji ?? list.listEmoji ?? '',
                isSelected: !!list.isSelected,
                userJid: normJids(list.userJid)
            }
        })
    }
}

const makeChatsSocket = (config) => {
    const downloadOptions = config.fetchAgent ? { ...config.options, agent: config.fetchAgent } : config.options
    const { logger, markOnlineOnConnect, fireInitQueries, appStateMacVerification, shouldIgnoreJid, shouldSyncHistoryMessage, } = config
    const sock = socket_1.makeSocket(config)
    const { ev, ws, authState, generateMessageTag, sendNode, query, signalRepository, onUnexpectedError, learnLIDMappings } = sock
    const isBlockedNonAdminMessage = makeNonAdminMessageCheck(config, signalRepository.lidMapping, logger)

    // Secrets of messages we send, receive and sync, kept in the key store so addons to them decrypt without `getMessage`.
    const messageSecretStore = new message_secret_store_1.MessageSecretStore(authState.keys, () => authState.creds.me?.id, logger, signalRepository.lidMapping, () => ws.isOpen)
    
    let privacySettings
    // goes up when the settings change, so the answer to an older question isn't kept (#3397)
    let privacyGeneration = 0
    const forgetPrivacySettings = () => {
        privacySettings = undefined
        privacyGeneration++
    }
    // Server settings Baileys uses, by name and number (#3646). Some servers send names instead of codes.
    const SERVER_PROP_CODES = new Map([
        ['privacy_token_sending_on_all_1_on_1_messages', '10518'],
        ['profile_scraping_privacy_token_in_photo_iq', '9666'],
        ['lid_trusted_token_issue_to_lid', '14303'],
        ['placeholder_message_resend_maximum_days_limit', '3639'],
        ['username_contact_display', '4746'],
        ['tctoken_duration', '865'],
        ['tctoken_num_buckets', '909'],
        ['tctoken_duration_sender', '996'],
        ['tctoken_num_buckets_sender', '997'],
        ['privacy_token_sending_on_group_create', '11261'],
        ['privacy_token_sending_on_group_participant_add', '11262'],
        ['web_usync_privacy_hints', '40287']
    ])
    for (const code of [...SERVER_PROP_CODES.values()]) SERVER_PROP_CODES.set(code, code)
    // The saved settings, unless another version saved fewer of them or newer ones arrived without saving.
    const savedServerProps = (creds) => {
        const saved = creds?.serverProps
        return saved?.values && saved.hash === creds.lastPropHash &&
            [...new Set(SERVER_PROP_CODES.values())].every(code => code in saved.values) ? saved : undefined
    }
    const serverProps = {
        privacyTokenOn1to1: true,
        profilePicPrivacyToken: true,
        lidTrustedTokenIssueToLid: false,
        placeholderMessageResendMaxDays: 14,
        // AB prop 4746: gate username display and peer_recipient_username (WAWebUsernameGatingUtils). WA Web default: true.
        usernameContactDisplay: true,
        // Missing until the server sent its settings; expiry then uses WA Web defaults and deletion waits 26 weeks.
        tcTokenLifetime: undefined,
        tcTokenSentLifetime: undefined,
        privacyTokenOnGroupCreate: false,
        privacyTokenOnGroupAdd: false,
        privacyTokenOnLookup: false
    }
    const applyServerProps = (values) => {
        const flag = (code, current) => typeof values[code] === 'string' ? values[code] === 'true' || values[code] === '1' : current
        const lifetime = (durationCode, bucketsCode) =>
            parseTcTokenLifetime(values[durationCode], values[bucketsCode])
        serverProps.privacyTokenOn1to1 = flag('10518', serverProps.privacyTokenOn1to1)
        serverProps.profilePicPrivacyToken = flag('9666', serverProps.profilePicPrivacyToken)
        serverProps.lidTrustedTokenIssueToLid = flag('14303', serverProps.lidTrustedTokenIssueToLid)
        serverProps.usernameContactDisplay = flag('4746', serverProps.usernameContactDisplay)
        serverProps.tcTokenLifetime = lifetime('865', '909')
        serverProps.tcTokenSentLifetime = lifetime('996', '997')
        serverProps.privacyTokenOnGroupCreate = flag('11261', serverProps.privacyTokenOnGroupCreate)
        serverProps.privacyTokenOnGroupAdd = flag('11262', serverProps.privacyTokenOnGroupAdd)
        serverProps.privacyTokenOnLookup = flag('40287', serverProps.privacyTokenOnLookup)
        const days = values['3639'] ? Number(values['3639']) : NaN
        if (Number.isFinite(days) && days >= 0) serverProps.placeholderMessageResendMaxDays = days
    }
    // The server doesn't send them again while they are unchanged, so start from the saved ones.
    const serverPropsAtStart = savedServerProps(authState.creds)
    if (serverPropsAtStart) applyServerProps(serverPropsAtStart.values)
    let syncState = Types_1.SyncState.Connecting
    
    // this mutex ensures that the notifications (receipts, messages etc.) are processed in order
    const processingMutex = make_mutex_1.makeMutex()

    const getJidPair = async (jid, chatJid) => {
        if (WABinary_1.isLidUser(jid)) {
            const pn = await signalRepository.lidMapping.getPNForLID(jid)
            if (pn) {
                return { jid: WABinary_1.jidNormalizedUser(pn), lid: WABinary_1.jidNormalizedUser(jid) }
            }
            const mappedPn = lidToJid(jid, chatJid)
            return mappedPn !== jid && WABinary_1.isJidUser(mappedPn)
                ? { jid: WABinary_1.jidNormalizedUser(mappedPn), lid: WABinary_1.jidNormalizedUser(jid) }
                : { jid, lid: undefined }
        }
        if (WABinary_1.isJidUser(jid)) {
            const lid = await signalRepository.lidMapping.getLIDForPN(jid)
            return { jid: WABinary_1.jidNormalizedUser(jid), lid: lid ? WABinary_1.jidNormalizedUser(lid) : undefined }
        }
        return { jid, lid: undefined }
    }

    const normalizeMessageKey = async key => {

        let remoteJidPair = await getJidPair(key.remoteJid, key.remoteJid)
        if (key.remoteJid && key.remoteJidAlt) {
            if (WABinary_1.isLidUser(key.remoteJid) && WABinary_1.isJidUser(key.remoteJidAlt)) {
                remoteJidPair = { jid: WABinary_1.jidNormalizedUser(key.remoteJidAlt), lid: WABinary_1.jidNormalizedUser(key.remoteJid) }
            } else if (WABinary_1.isJidUser(key.remoteJid) && WABinary_1.isLidUser(key.remoteJidAlt)) {
                remoteJidPair = { jid: WABinary_1.jidNormalizedUser(key.remoteJid), lid: WABinary_1.jidNormalizedUser(key.remoteJidAlt) }
            }
        }
        let participantPair = key.participant
            ? await getJidPair(key.participant, key.remoteJid)
            : { jid: undefined, lid: undefined }
        if (key.participant && key.participantAlt) {
            if (WABinary_1.isLidUser(key.participant) && WABinary_1.isJidUser(key.participantAlt)) {
                participantPair = {
                    jid: WABinary_1.jidNormalizedUser(key.participantAlt),
                    lid: WABinary_1.jidNormalizedUser(key.participant)
                }
            } else if (WABinary_1.isJidUser(key.participant) && WABinary_1.isLidUser(key.participantAlt)) {
                participantPair = {
                    jid: WABinary_1.jidNormalizedUser(key.participant),
                    lid: WABinary_1.jidNormalizedUser(key.participantAlt)
                }
            }
        }

        return {
            ...key,
            remoteJid: remoteJidPair.jid,
            remoteJidAlt: remoteJidPair.lid || (key.remoteJidAlt !== remoteJidPair.jid ? key.remoteJidAlt : undefined),
            ...(key.participant ? { participant: participantPair.jid } : {}),
            ...(key.participant
                ? { participantAlt: participantPair.lid || (key.participantAlt !== participantPair.jid ? key.participantAlt : undefined) }
                : {})
        }
    }

    const lidToJid = (jid, chatJid) => {
        const normalizedJid = decodeX(jid)
        if (!isLid(normalizedJid) || typeof config.LidToJid !== 'function') {
            return normalizedJid
        }

        const resolvedJid = config.LidToJid(normalizedJid, chatJid)
        if (resolvedJid && typeof resolvedJid.then === 'function') {
            throw new TypeError('LidToJid must be synchronous')
        }

        return typeof resolvedJid === 'string' && resolvedJid
            ? decodeX(resolvedJid)
            : normalizedJid
    }
    
    // Timeout for AwaitingInitialSync State
    let awaitingSyncTimeout
    
    const placeholderResendCache = config.placeholderResendCache || new node_cache_1.default({
        stdTTL: Defaults_1.DEFAULT_CACHE_TTLS.MSG_RETRY,
        useClones: false
    })
    
    if (!config.placeholderResendCache) {
        config.placeholderResendCache = placeholderResendCache
    }
    
    // helper function to fetch the given app state sync key
    const getAppStateSyncKey = async (keyId) => {
        const { [keyId]: key } = await authState.keys.get('app-state-sync-key', [keyId])
        return key
    }
    
    const fetchPrivacySettings = async (force = false) => {
        if (!privacySettings || force) {
            const generation = privacyGeneration
            const result = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'privacy',
                    to: WABinary_1.S_WHATSAPP_NET,
                    type: 'get'
                },
                content: [
                    { tag: 'privacy', attrs: {} }
                ]
            })
            const extracted = extractPrivacySettings(result)
            if (extracted) {
                // changed during the read: answer, but don't keep it
                if (generation !== privacyGeneration) return extracted
                privacySettings = extracted
            }
        }
        return privacySettings ?? {}
    }
    
    // helper function to run a privacy IQ query
    const privacyQuery = async (name, value) => {
        if (!name || value === undefined) throw new boom_1.Boom('privacyQuery requires name and value', { statusCode: 400 })
        await query({
            tag: 'iq',
            attrs: {
                xmlns: 'privacy',
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set'
            },
            content: [{
                    tag: 'privacy',
                    attrs: {},
                    content: [
                        {
                            tag: 'category',
                            attrs: { name, value }
                        }
                    ]
                }]
        })
        privacyGeneration++
        if (privacySettings) privacySettings = { ...privacySettings, [name]: value }
    }
    
    const updateMessagesPrivacy = async (value) => {
        await privacyQuery('messages', value)
    }
    
    const updateCallPrivacy = async (value) => {
        await privacyQuery('calladd', value)
    }
    
    const updateLastSeenPrivacy = async (value) => {
        await privacyQuery('last', value)
    }
    
    const updateOnlinePrivacy = async (value) => {
        await privacyQuery('online', value)
    }
    
    const updateProfilePicturePrivacy = async (value) => {
        await privacyQuery('profile', value)
    }
    
    const updateStatusPrivacy = async (value) => {
        await privacyQuery('status', value)
    }
    const updateStatusText = async (text, emoji, exp) => {
        const input = {
            text: text === '' ? null : text ?? null,
            ephemeral_duration_sec: exp ?? (text ? 86400 : 0)
        };
        if (emoji) {
            input.emoji = { content: emoji };
        }
        return executeWMexQuery({ input }, 9152604461510864, "xwa2_update_text_status", query, generateMessageTag);
    };
    const updateReadReceiptsPrivacy = async (value) => {
        await privacyQuery('readreceipts', value)
    }
    
    const updateGroupsAddPrivacy = async (value) => {
        await privacyQuery('groupadd', value)
    }
    const updateStickersPrivacy = async (value) => {
        await privacyQuery('stickers', value)
    }

    // The people excluded from one privacy category (#3397), e.g.
    const fetchPrivacyExceptions = async (category) => {
        const fetchList = (addressingMode) => query({
            tag: 'iq',
            attrs: { xmlns: 'privacy', to: WABinary_1.S_WHATSAPP_NET, type: 'get' },
            content: [Utils_1.buildPrivacyExceptionsQuery(category, addressingMode)]
        })

        // WA Web asks by phone number when the LID form is refused
        // (WAWebQueryPrivacyDisallowedListUtil)
        const reply = await fetchList('lid').catch(err => {
            const code = Utils_1.refusalCode(err)
            if (code === undefined || code === 429) throw err
            logger.debug({ err, category }, 'privacy exceptions refused by LID, asking by phone number')
            return fetchList('pn')
        })
        const { exceptions, pairs } = Utils_1.parsePrivacyExceptions(reply, category)
        await (learnLIDMappings ? learnLIDMappings(pairs) : signalRepository.lidMapping.storeLIDPNMappings(pairs)).catch(err =>
            logger.warn({ err, pairs: pairs.length }, 'failed to store the LID mappings of the privacy exceptions')
        )
        return exceptions
    }

    // Add/remove people on the excluded list read by fetchPrivacyExceptions. The dhash of that read guards against a change
    // from another device (409: read them again). Returns the new list state to pass to the next change.
    const updatePrivacyExceptions = async (current, { add = [], remove = [] } = {}) => {
        const { added, removed, lids, pns } = Utils_1.readPrivacyExceptionChanges(add, remove)
        const { lidMapping } = signalRepository
        // the list can be older than a number change, so what is stored now comes first
        const lidOf = new Map()
        const numberOf = new Map()
        for (const { lid, phoneNumber } of current.users || []) {
            if (!lid || !phoneNumber) continue
            lidOf.set(phoneNumber, lid)
            numberOf.set(lid, phoneNumber)
        }
        // local mappings only: an unknown pair falls back to the older phone-number form below, as WA Web does, instead of a
        // USync burst for every person in the change
        for (const pn of pns) {
            const lid = await lidMapping.getLIDForPN(pn, { usync: false }).catch(() => null)
            if (lid) lidOf.set(pn, WABinary_1.jidNormalizedUser(lid))
        }
        const allLids = [...new Set([...lids, ...pns.flatMap(pn => lidOf.get(pn) ?? [])])]
        for (const lid of allLids) {
            const pn = await lidMapping.getPNForLID(lid).catch(() => null)
            if (pn) numberOf.set(lid, WABinary_1.jidNormalizedUser(pn))
        }

        const describe = (jid, action) => {
            const lid = lids.includes(jid) ? jid : lidOf.get(jid)
            const phoneNumber = lid === jid ? numberOf.get(jid) : ((lid && numberOf.get(lid)) ?? jid)
            const id = lid ?? jid
            return [id, { action, id, ...(lid && { lid }), ...(phoneNumber && { phoneNumber }) }]
        }

        const additions = new Map([...added].map(jid => describe(jid, 'add')))
        const removals = new Map([...removed].map(jid => describe(jid, 'remove')))
        if ([...additions.keys()].some(id => removals.has(id))) {
            throw new boom_1.Boom('The same person is both added and removed', { statusCode: 400 })
        }

        const changes = [...additions.values(), ...removals.values()]
        const conflict = () =>
            new boom_1.Boom('The privacy exceptions changed on another device, read them again', { statusCode: 409, data: 409 })
        const reply = await query({
            tag: 'iq',
            attrs: { xmlns: 'privacy', to: WABinary_1.S_WHATSAPP_NET, type: 'set' },
            content: [Utils_1.buildPrivacyExceptionsUpdate(current, changes)]
        }).catch(err => {
            throw Utils_1.refusalCode(err) === 409 ? conflict() : err
        })

        // a refused category comes in a successful reply (WAWebSetPrivacyJob)
        const category = WABinary_1.getBinaryNodeChild(WABinary_1.getBinaryNodeChild(reply, 'privacy'), 'category')
        const error = WABinary_1.getBinaryNodeChild(category, 'error')
        if (error || category?.attrs.value === 'error') {
            const code = Number(error?.attrs.code) || 500
            throw code === 409
                ? conflict()
                : new boom_1.Boom(error?.attrs.text || 'WhatsApp refused the privacy exceptions', { statusCode: code, data: code })
        }

        const dhash = category?.attrs.dhash
        privacyGeneration++
        if (privacySettings) privacySettings = { ...privacySettings, [current.category]: 'contact_blacklist' }
        if (!dhash) {
            throw new boom_1.Boom('missing the new version of the privacy exceptions, read them again', { statusCode: 502 })
        }

        return { ...current, users: Utils_1.applyPrivacyExceptionChanges(current.users || [], changes), dhash }
    }

    // Generic privacy setter: one entry point for every category.
    const updatePrivacySetting = async (name, value) => {
        const categories = {
            messages: 'messages',
            call: 'calladd', calladd: 'calladd',
            last: 'last', lastSeen: 'last',
            online: 'online',
            profile: 'profile', profilePicture: 'profile',
            status: 'status',
            readReceipts: 'readreceipts', readreceipts: 'readreceipts',
            groupsAdd: 'groupadd', groupadd: 'groupadd',
            defense: 'defense',
            stickers: 'stickers',
            channelcreation: 'channelcreation', groupcreation: 'groupcreation',
            channelview: 'channelview', cover_photo: 'cover_photo',
            dependentaccountmessages: 'dependentaccountmessages',
            linked_profiles: 'linked_profiles', statusview: 'statusview'
        }
        await privacyQuery(categories[name] || name, value)
    }

    // Per-contact privacy features (sniffer MEX privacy_features): doc_id is
    // not in the capture, so caller supplies verified queryId.
    let fetchContactPrivacyFeatures = async (jid, { queryId, features } = {}) => {
        if (!jid) throw new boom_1.Boom('fetchContactPrivacyFeatures requires a JID', { statusCode: 400 })
        queryId = queryId ?? '29205276772462415' // WAWebMexGetPrivacySettingsQuery
        return executeWMexQuery({ input: { query_input: [{ jid, privacy_features: features ?? ['LAST','ONLINE','PROFILE','ABOUT','READRECEIPTS','GROUPADD','CALLADD','STICKERS','MESSAGES','DEFENSE'] }] } }, queryId, 'xwa2_fetch_wa_users', query, generateMessageTag)
    }
    // GDPR data report (captured from WhatsApp Web): iq xmlns="urn:xmpp:whatsapp:account" type="get" with a gdpr child.
    const gdprReport = async (action, reportType) => {
        const attrs = { action }
        if (reportType) attrs.report_type = reportType
        const result = await query({
            tag: 'iq',
            attrs: {
                xmlns: 'urn:xmpp:whatsapp:account',
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get'
            },
            content: [{ tag: 'gdpr', attrs }]
        })
        const node = WABinary_1.getBinaryNodeChild(result, 'gdpr')
        if (!node) return {}
        const children = Array.isArray(node.content)
            ? node.content.map(c => ({ tag: c.tag, ...(c.attrs || {}) }))
            : []
        return { ...(node.attrs || {}), ...(children.length ? { children } : {}) }
    }

    const requestAccountReport = () => gdprReport('request')
    const requestNewsletterReport = () => gdprReport('request', 'newsletters')
    // Live-verified 2026-12-23 on the bot: status with no report ever
    // requested answers 404 item-not-found, surfaced here as 'none'.
    const gdprStatus = async reportType => {
        try {
            return await gdprReport('status', reportType)
        } catch (err) {
            if (err?.data === 404 || /item-not-found/.test(err?.message || '')) {
                return { status: 'none', ...(reportType ? { report_type: reportType } : {}) }
            }
            throw err
        }
    }
    const getAccountReportStatus = () => gdprStatus()
    const getNewsletterReportStatus = () => gdprStatus('newsletters')

    // Resolve a phone JID, LID, or bare number to both identities.
    const resolveJid = async (jid) => {
        if (!jid || typeof jid !== 'string') {
            throw new boom_1.Boom('resolveJid requires a jid string', { statusCode: 400 })
        }
        const input = jid.includes('@') ? jid : `${jid.replace(/\D/g, '')}@s.whatsapp.net`
        return getJidPair(input, input)
    }

    const resolveJids = async (jids) => Promise.all((jids || []).map(jid => resolveJid(jid)))
    
    const updateDefaultDisappearingMode = async (duration) => {
        await query({
            tag: 'iq',
            attrs: {
                xmlns: 'disappearing_mode',
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set'
            },
            content: [{
                    tag: 'disappearing_mode',
                    attrs: {
                        duration: duration.toString()
                    }
                }]
        })
    }
    
    // reads the default disappearing timer and refreshes creds.accountSettings (#3397)
    const fetchDefaultDisappearingMode = async () => {
        const reply = await query({
            tag: 'iq',
            attrs: { xmlns: 'disappearing_mode', to: WABinary_1.S_WHATSAPP_NET, type: 'get' }
        })
        const mode = Utils_1.parseDisappearingMode(WABinary_1.getBinaryNodeChild(reply, 'disappearing_mode'))
        if (!mode) throw new boom_1.Boom('missing the disappearing mode in query response', { statusCode: 502 })

        const accountSettings = Utils_1.withDisappearingMode(authState.creds.accountSettings, mode)
        if (accountSettings) ev.emit('creds.update', { accountSettings })
        return mode
    }

    const getBotListV2 = async () => {
	  const resp = await query({
    		tag: 'iq',
    		attrs: {
     			xmlns: 'bot',
     			to: WABinary_1.S_WHATSAPP_NET,
     			type: 'get'
    		},
    		content: [{
     			tag: 'bot',
     			attrs: {
      				v: '2'
     			}
    		}]
   	})
   
		const botNode = WABinary_1.getBinaryNodeChild(resp, 'bot')
		
		const botList = []
		
		for(const section of WABinary_1.getBinaryNodeChildren(botNode, 'section')) {
		  if(section.attrs.type === 'all') {
				for(const bot of WABinary_1.getBinaryNodeChildren(section, 'bot')) {
				  botList.push({
						jid: bot.attrs.jid,
						personaId: bot.attrs['persona_id']
					})
				}
			}
		}
		return botList
	}
	
	const getLidUser = async (jid) => {
        if (!jid) {
            throw new boom_1.Boom('Please input a jid user')
        }
        
        if (!WABinary_1.isJidUser(jid)) {
        	throw new boom_1.Boom('Invalid JID: Not a user JID!')
        }
        
        const targetJid = WABinary_1.jidNormalizedUser(jid)
        
        const usyncQuery = new WAUSync_1.USyncQuery() 
        usyncQuery.protocols.push({
        	name: 'lid', 
            getQueryElement: () => ({
            	tag: 'lid', 
                attrs: {}, 
                content: undefined
            }), 
            getUserElement: () => null, 
            parser: (node) => node.attrs.val
        }) 
        usyncQuery.users.push({
        	id: targetJid
        })
        
        const result = await sock.executeUSyncQuery(usyncQuery)
        
        return result?.list ?? []
    }
    
    // WAWebMexFetchTextStatusListJob: the privacy token lets contacts who haven't saved us share their About
    const fetchTextStatuses = async (jids) => {
        const input = await Promise.all(jids.map(async (jid) => {
            // tokens come from chats, whose LID is known already, so don't look up the others one by one
            const token = await readTcToken(sock, jid, logger, { useUSync: false, lifetime: serverProps.tcTokenLifetime })
            return { jid, ...(token ? { privacy_token: { tctoken: Buffer.from(token).toString('base64') } } : {}) }
        }))
        const entries = await executeWMexQuery({ input }, Types_1.QueryIds.TEXT_STATUS_LIST, Types_1.XWAPaths.xwa2_text_status_list, query, generateMessageTag)
        const statuses = new Map()
        for (const entry of Array.isArray(entries) ? entries : []) {
            if (!entry?.jid) continue
            const duration = Number(entry.ephemeral_duration_sec)
            const updatedAt = Number(entry.last_update_time)
            statuses.set(WABinary_1.jidNormalizedUser(entry.jid), {
                status: entry.text || null,
                // the same date the older query gives when there is none; negative values mean there never was an About
                setAt: new Date(updatedAt > 0 ? updatedAt * 1000 : 0),
                ...(entry.emoji?.content ? { emoji: entry.emoji.content } : {}),
                ...(duration > 0 ? { duration } : {})
            })
        }
        return statuses
    }
    // get the About of one or more users
    const fetchStatus = async (...jids) => {
        const users = [...new Set(jids.map(jid => WABinary_1.jidNormalizedUser(jid) || jid))]
        const found = new Map()
        const mexUsers = users.filter(jid => WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid) || WABinary_1.isHostedPnUser(jid) || WABinary_1.isHostedLidUser(jid))
        if (mexUsers.length) {
            try {
                for (const [id, status] of await fetchTextStatuses(mexUsers)) {
                    found.set(id, { id, status })
                }
            } catch (err) {
                logger.debug({ err }, 'could not fetch text statuses, using the older query')
            }
        }
        const unanswered = users.filter(jid => {
            const about = found.get(jid)?.status
            return !about?.status && !about?.emoji
        })
        if (!unanswered.length) {
            return [...found.values()]
        }
        const usyncQuery = new WAUSync_1.USyncQuery().withStatusProtocol().withTextStatusProtocol()
        for (const jid of unanswered) {
            usyncQuery.withUser(new WAUSync_1.USyncUser().withId(jid))
        }
        try {
            const result = await sock.executeUSyncQuery(usyncQuery)
            for (const item of result?.list || []) {
                const id = WABinary_1.jidNormalizedUser(item.id)
                const textStatus = item.text_status
                const merged = textStatus?.status || textStatus?.emoji
                    ? { ...item, status: textStatus }
                    : item
                if (!found.has(id) || merged.status?.status || merged.status?.emoji) {
                    found.set(id, merged)
                }
            }
            return [...found.values()]
        } catch (err) {
            if (unanswered.some(jid => !found.has(jid))) {
                throw err
            }
            logger.debug({ err }, 'older status query failed, keeping the empty answers')
            return [...found.values()]
        }
    }
    const fetchDisappearingDuration = async (...jids) => {   	
        const usyncQuery = new WAUSync_1.USyncQuery().withDisappearingModeProtocol()
        
        for (const jid of jids) {
            usyncQuery.withUser(new WAUSync_1.USyncUser().withId(jid))
        }
        
        const result = await sock.executeUSyncQuery(usyncQuery)
        return result?.list ?? []
    }
    const fetchVerifiedName = async (...jids) => {
        const usyncQuery = new WAUSync_1.USyncQuery().withBusinessProtocol()
        for (const jid of jids) usyncQuery.withUser(new WAUSync_1.USyncUser().withId(WABinary_1.jidNormalizedUser(jid)))
        const result = await sock.executeUSyncQuery(usyncQuery)
        return (result?.list ?? []).map(item => ({ id: item.id, ...(item.business || {}) }))
    }
    const reportSpam = async (jid, options = {}) => {
        const target = WABinary_1.jidNormalizedUser(jid)
        if (!WABinary_1.isPnUser(target) && !WABinary_1.isLidUser(target)) throw new boom_1.Boom('reportSpam requires a user or LID JID', { statusCode: 400 })
        const flow = options.flow || 'overflow_menu_report'
        const traceId = options.traceId || require('crypto').randomBytes(16).toString('base64')
        return query({ tag: 'iq', attrs: { to: WABinary_1.S_WHATSAPP_NET, type: 'set', xmlns: 'spam' }, content: [{ tag: 'spam_list', attrs: { jid: target, spam_flow: flow, wi_trace_id: traceId } }] })
    }

    const fetchAccountDisclosures = async () => {
        const reply = await query({
            tag: 'iq',
            attrs: { xmlns: 'tos', to: WABinary_1.S_WHATSAPP_NET, type: 'get' },
            content: [{ tag: 'get_user_disclosures', attrs: { t: Utils_1.unixTimestampSeconds().toString() } }]
        })
        return parseAccountDisclosures(reply)
    }

    const fetchNewChatThreadCap = async () => {
        const cap = await executeWMexQuery(
            { input: { type: 'INDIVIDUAL_NEW_CHAT_THREAD' } },
            Types_1.QueryIds.THREAD_CAPPING_INFO,
            Types_1.XWAPaths.xwa2_message_capping_info,
            query,
            generateMessageTag
        )
        if (!cap) throw new boom_1.Boom('WhatsApp gave no limit of new chats', { statusCode: 502 })
        return Object.fromEntries(Object.entries(cap).filter(([, value]) => value !== null))
    }

    const reportChat = async (jid, { messages, subject } = {}) => {
        const reported = readReportedJid(jid)
        const report = buildChatReport({ jid: reported, messages, subject })
        if (WABinary_1.isJidGroup(reported) && report.attrs.subject === undefined && typeof sock.groupMetadata === 'function') {
            report.attrs.subject = (await sock.groupMetadata(reported)).subject
        }
        const reply = await query({
            tag: 'iq',
            attrs: { to: WABinary_1.S_WHATSAPP_NET, type: 'set', xmlns: 'spam' },
            content: [report]
        })
        const reportId = WABinary_1.getBinaryNodeChild(reply, 'report')?.attrs?.id
        return reportId ? { reportId } : {}
    }

    const getOwnJids = () => [authState.creds.me?.id, authState.creds.me?.lid]
        .filter(Boolean).map(jid => WABinary_1.jidNormalizedUser(jid)).filter(Boolean)

    const resolveUsers = async (jids) => {
        const users = new Set()
        const { lidMapping } = signalRepository
        for (const jid of jids || []) {
            const user = WABinary_1.jidNormalizedUser(jid)
            if (!user || users.has(user)) continue
            users.add(user)
            try {
                const alternate = WABinary_1.isLidUser(user) || WABinary_1.isHostedLidUser?.(user)
                    ? await lidMapping.getPNForLID(user)
                    : WABinary_1.isPnUser(user)
                        ? await lidMapping.getLIDForPN(user, { useUSync: false })
                        : null
                if (alternate) users.add(WABinary_1.jidNormalizedUser(alternate))
            } catch (err) {
                logger.warn({ err, jid: user }, 'failed to map a user')
            }
        }
        return users
    }

    // Did this user block us? Silent probe, no message is sent. WhatsApp has no explicit "blocked" code, so this combines
    // three signals verified live (2026-12-19): About setAt in 1970, profile picture rejected not-authorized/401, and an empty…
    const isBlocked = async (jid) => {
        const [statusR, pictureR, disappearingR] = await Promise.allSettled([
            fetchStatus(jid),
            query({
                tag: 'iq',
                attrs: {
                    target: WABinary_1.jidNormalizedUser(jid),
                    to: WABinary_1.S_WHATSAPP_NET,
                    type: 'get',
                    xmlns: 'w:profile:picture'
                },
                content: [{ tag: 'picture', attrs: { type: 'preview', query: 'url' } }]
            }),
            fetchDisappearingDuration(jid)
        ])
        const list = statusR.status === 'fulfilled' ? statusR.value : null
        const item = Array.isArray(list) ? (list.find(x => x.id === WABinary_1.jidNormalizedUser(jid)) || list[0]) : null
        const setAt = item?.status?.setAt == null ? NaN : new Date(item.status.setAt).getTime()
        const about = !item?.status || !Number.isFinite(setAt) ? 'unknown'
            : new Date(setAt).getFullYear() <= 1970 ? 'blocked' : 'open'
        const pictureUrl = pictureR.status === 'fulfilled'
            ? WABinary_1.getBinaryNodeChild(pictureR.value, 'picture')?.attrs?.url
            : null
        const picture = pictureUrl ? 'open'
            : pictureR.status === 'rejected' &&
                (pictureR.reason?.data === 401 || /not-authorized/i.test(String(pictureR.reason?.message || '')))
                ? 'blocked' : 'unknown'
        const disappearing = disappearingR.status === 'fulfilled' && Array.isArray(disappearingR.value)
            ? (disappearingR.value.length ? 'open' : 'blocked')
            : 'unknown'
        const signals = [about, picture, disappearing]
        const blocked = signals.filter(v => v === 'blocked').length
        const open = signals.filter(v => v === 'open').length
        return blocked >= 2 && open === 0 ? true
            : open >= 1 && blocked === 0 ? false
            : null
    }

    // update the profile picture for yourself or a group
    const updateProfilePicture = async (jid, content) => {
        let targetJid
        
        if (!jid) {
            throw new boom_1.Boom('Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update')
        }
        
        if (WABinary_1.jidNormalizedUser(jid) !== WABinary_1.jidNormalizedUser(authState.creds.me.id)) {
            targetJid = WABinary_1.jidNormalizedUser(jid) // in case it is someone other than us
        }
        
        const { img } = await Utils_1.generateProfilePicture(content)
        
        await query({
            tag: 'iq',
            attrs: {
                target: targetJid,
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:profile:picture'
            },
            content: [
                {
                    tag: 'picture',
                    attrs: { type: 'image' },
                    content: img
                }
            ]
        })
    }

    // remove the profile picture for yourself or a group
    const removeProfilePicture = async (jid) => {
        let targetJid
        
        if (!jid) {
            throw new boom_1.Boom('Illegal no-jid profile update. Please specify either your ID or the ID of the chat you wish to update')
        }
        
        if (WABinary_1.jidNormalizedUser(jid) !== WABinary_1.jidNormalizedUser(authState.creds.me.id)) {
            targetJid = WABinary_1.jidNormalizedUser(jid) // in case it is someone other than us
        }
        
        await query({
            tag: 'iq',
            attrs: {
                target: targetJid,
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:profile:picture'
            }
        })
    }
    
    // update the profile status (About) for yourself; `duration` is in seconds, without it the About stays
    const updateProfileStatus = async (status, { emoji, duration } = {}) => {
        if (duration !== undefined && !(Number.isInteger(duration) && duration > 0)) {
            throw new boom_1.Boom('The duration must be a whole number of seconds above 0', { statusCode: 400 })
        }
        // #3151 WAWebMexUpdateTextStatusJobMutation: ephemeral -1 = About stays until changed;
        // clearing sends null text with duration 0
        const text = status === '' ? null : status
        const result = await executeWMexQuery(
            {
                input: {
                    text,
                    ...(emoji ? { emoji: { content: emoji } } : {}),
                    ephemeral_duration_sec: text === null && !emoji ? 0 : (duration ?? -1)
                }
            },
            Types_1.QueryIds.UPDATE_TEXT_STATUS,
            Types_1.XWAPaths.xwa2_update_text_status,
            query,
            generateMessageTag
        )
        // Argo shape unverified: only throw when the result object actually reports a non-SUCCESS result
        if (result && typeof result === 'object' && 'result' in result && result.result !== 'SUCCESS') {
            throw new boom_1.Boom('Failed to update profile status', { statusCode: 400, data: result })
        }
    }
    
    const updateProfileName = async (name) => {
        await chatModify({ pushNameSetting: name }, '')
    }
    
    const fetchBlocklist = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                xmlns: 'blocklist',
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get'
            }
        })
        
        const listNode = WABinary_1.getBinaryNodeChild(result, 'list')
        const items = WABinary_1.getBinaryNodeChildren(listNode, 'item')
        const list = items.map((n) => n.attrs.jid)
        // upstream 7.2.4 #3191: blocklist.set was declared but never emitted
        ev.emit('blocklist.set', { blocklist: list })
        const learned = items.filter((n) => n.attrs.username).map((n) => ({ id: n.attrs.jid, username: n.attrs.username }))
        if (learned.length) ev.emit('contacts.update', learned)
        return list
    }
    
    const updateBlockStatus = async (jid, action, username) => {
        const attrs = { action, jid: WABinary_1.jidNormalizedUser(jid) }
        // #3397: blocking a LID names the person a second way (pn_jid, else username, else unknown_identifier)
        if (action === 'block' && WABinary_1.isLidUser(attrs.jid)) {
            const pn = await signalRepository.lidMapping.getPNForLID(attrs.jid).catch(() => null)
            if (pn) attrs.pn_jid = WABinary_1.jidNormalizedUser(pn)
            else if (username) attrs.username = username
            else attrs.unknown_identifier = 'true'
        }
        await query({
            tag: 'iq',
            attrs: { xmlns: 'blocklist', to: WABinary_1.S_WHATSAPP_NET, type: 'set' },
            content: [{ tag: 'item', attrs }]
        })
    }
    
    const getBusinessProfile = async (jid) => {
        const results = await query({
            tag: 'iq',
            attrs: {
                to: 's.whatsapp.net',
                xmlns: 'w:biz',
                type: 'get'
            },
            content: [{
                    tag: 'business_profile',
                    attrs: { v: '244' },
                    content: [{
                            tag: 'profile',
                            attrs: { jid }
                        }]
                }]
        })
        
        const profileNode = WABinary_1.getBinaryNodeChild(results, 'business_profile')
        
        const profiles = WABinary_1.getBinaryNodeChild(profileNode, 'profile')
        
        if (profiles) {
            const address = WABinary_1.getBinaryNodeChild(profiles, 'address')
            const description = WABinary_1.getBinaryNodeChild(profiles, 'description')
            const website = WABinary_1.getBinaryNodeChild(profiles, 'website')
            const websites = WABinary_1.getBinaryNodeChildren(profiles, 'website').map(n => n.content?.toString()).filter(Boolean)
            const categories = WABinary_1.getBinaryNodeChildren(WABinary_1.getBinaryNodeChild(profiles, 'categories'), 'category').map(n => n.content?.toString() || n.attrs?.name).filter(Boolean)
            const email = WABinary_1.getBinaryNodeChild(profiles, 'email')
            const category = WABinary_1.getBinaryNodeChild(WABinary_1.getBinaryNodeChild(profiles, 'categories'), 'category')
            const businessHours = WABinary_1.getBinaryNodeChild(profiles, 'business_hours')
            const businessHoursConfig = businessHours
                ? WABinary_1.getBinaryNodeChildren(businessHours, 'business_hours_config')
                : undefined
            const websiteStr = website?.content?.toString()
            const text = (node) => node?.content?.toString()
            const bool = (node) => {
                const v = text(node)
                return v === undefined ? undefined : v === 'true'
            }
            const profileOptions = WABinary_1.getBinaryNodeChild(profiles, 'profile_options')
            const botFields = WABinary_1.getBinaryNodeChild(profileOptions, 'bot_fields')
            const bizIdentity = WABinary_1.getBinaryNodeChild(profiles, 'biz_identity_info')
            const pills = WABinary_1.getBinaryNodeChild(profiles, 'pills')
            const memberSinceTs = text(WABinary_1.getBinaryNodeChild(profiles, 'member_since_ts'))
            const findCover = (node) => {
                if (!node || !Array.isArray(node.content)) return undefined
                for (const child of node.content) {
                    if (child?.tag && /cover/i.test(child.tag)) return child
                    const found = findCover(child)
                    if (found) return found
                }
                return undefined
            }
            const coverNode = findCover(profiles)
            const coverAttrs = coverNode?.attrs || {}
            const coverDirectPath = coverAttrs.direct_path || coverAttrs.directPath || ''
            const coverPhoto = coverNode ? {
                id: coverAttrs.id || coverAttrs.fbid || undefined,
                url: coverAttrs.url || (coverDirectPath ? 'https://mmg.whatsapp.net' + coverDirectPath : undefined),
                directPath: coverDirectPath || undefined
            } : undefined
            
            return {
                wid: profiles?.attrs?.jid,
                tag: profiles?.attrs?.tag,
                address: address?.content?.toString(),
                description: description?.content?.toString() || '',
                website: websites.length ? websites : (websiteStr ? [websiteStr] : []),
                categories,
                categoriesDetailed: WABinary_1.getBinaryNodeChildren(WABinary_1.getBinaryNodeChild(profiles, 'categories'), 'category')
                    .map(n => ({ id: n.attrs?.id, name: n.content?.toString() || n.attrs?.name })),
                email: email?.content?.toString(),
                category: category?.content?.toString(),
                'business_hours': {
                    timezone: businessHours?.attrs?.timezone,
                    'business_config': businessHoursConfig?.map(({ attrs }) => attrs)
                },
                commerceExperience: text(WABinary_1.getBinaryNodeChild(profileOptions, 'commerce_experience')),
                cartEnabled: bool(WABinary_1.getBinaryNodeChild(profileOptions, 'cart_enabled')),
                botTypingIndicatorEnabled: bool(WABinary_1.getBinaryNodeChild(botFields, 'is_typing_indicator_enabled')),
                businessCallingEnabled: (() => { const n = WABinary_1.getBinaryNodeChild(profileOptions, 'business_calling'); const v = n?.attrs?.enabled ?? text(n); return v === undefined ? undefined : v === 'true' || v === true })(),
                memberSinceText: text(WABinary_1.getBinaryNodeChild(profiles, 'member_since_text')),
                memberSinceTs: memberSinceTs ? Number(memberSinceTs) : undefined,
                automatedType: text(WABinary_1.getBinaryNodeChild(profiles, 'automated_type')),
                callingAutomatedType: text(WABinary_1.getBinaryNodeChild(profiles, 'calling_automated_type')),
                bizIdentityInfo: bizIdentity ? { ...bizIdentity.attrs } : undefined,
                coverPhoto,
                coverPhotoUrl: coverPhoto?.url,
                pills: pills ? (Array.isArray(pills.content) ? pills.content.map(n => ({ tag: n.tag, attrs: n.attrs, text: text(n) })) : []) : undefined
            }
        }
    }
    
    const cleanDirtyBits = async (type, fromTimestamp) => {
        logger.info({ fromTimestamp }, 'clean dirty bits ' + type)
        await sendNode({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'urn:xmpp:whatsapp:dirty',
                id: generateMessageTag(),
            },
            content: [
                {
                    tag: 'clean',
                    attrs: {
                        type,
                        ...(fromTimestamp ? { timestamp: fromTimestamp.toString() } : null),
                    }
                }
            ]
        })
    }
    
    // #3524: on an account's first sync, chat settings (pin/mute/archive/read) can arrive before their chat in the history
    // parts; hold them until the chat is emitted instead of losing them in the event buffer
    const firstSync = authState.creds.accountSyncCounter ? undefined : startFirstSync(ev)
    if (firstSync) {
        ev.on('creds.update', ({ accountSyncCounter }) => {
            if (accountSyncCounter) firstSync.finish()
        })
    }

    const newAppStateChunkHandler = (isInitialSync) => {
        return {
            onMutation(mutation, isFirstSync) {
                // WhatsApp Web drops the secrets of messages these actions delete
                void messageSecretStore.applySyncAction(mutation)
                // #3291: a collection synced for the first time holds past
                // deletions/clears, the chat may have new messages since
                const value = mutation.syncAction.value ?? {}
                const indexType = mutation.index?.[0]
                if (isFirstSync && (value.deleteChatAction || value.clearChatAction || indexType === 'deleteChat' || indexType === 'clearChat')) {
                    return
                }
                Utils_1.processSyncAction(mutation, firstSync?.sink ?? ev, authState.creds.me, isInitialSync ? { accountSettings: authState.creds.accountSettings } : undefined, logger)
            }
        }
    }
    
    // Collections blocked on missing app state sync keys (#3289). When a key
    // arrives via APP_STATE_SYNC_KEY_SHARE, these are re-synced (creds.update below).
    const blockedCollections = new Set()
    // #3495: goes up when a connection ends, so a long app-state snapshot that waited can tell its connection
    // is over (or was replaced by a new one) and its result is no longer wanted
    let appStateConnection = 0
    // asked for once per connection, the phone gets the request even when it is offline now
    const requestedAppStateKeys = new Set()
    const isMissingKeyError = (error) => !!(error?.data?.isMissingKey && error.data.missingKeyIds?.length)
    // WAWebSyncdHandleMissingKeys: asks the phone for the keys a collection is blocked on
    const requestMissingKeys = (error) => {
        const keyIds = (error?.data?.missingKeyIds || []).filter(id => !requestedAppStateKeys.has(id))
        if (!keyIds.length) {
            return
        }
        for (const id of keyIds) {
            requestedAppStateKeys.add(id)
        }
        logger.info({ keyIds }, 'asking the phone for missing app state sync keys')
        const request = Utils_1.requestAppStateKeys(ev, keyIds)
        if (!request) {
            // message layer not registered yet: allow a later attempt to ask
            for (const id of keyIds) {
                requestedAppStateKeys.delete(id)
            }
            return
        }
        Promise.resolve(request).catch(err => {
            for (const id of keyIds) {
                requestedAppStateKeys.delete(id)
            }
            logger.warn({ err, keyIds }, 'failed to ask for missing app state sync keys')
        })
    }

    // #3493: delivers a collection's mutations as one batch
    const emitAppStateBatch = ev.createBufferedFunction(async (globalMutationMap, firstSyncKeys, isInitialSync) => {
        const { onMutation } = newAppStateChunkHandler(isInitialSync)
        for (const key in globalMutationMap) {
            try { onMutation(globalMutationMap[key], firstSyncKeys.has(key)) } catch (error) { logger.warn({ err: error, key }, 'sync mutation failed') }
        }
    })

    // #3493: holds no events back while it waits for the server: each collection is one batch, see emitAppStateBatch
    const resyncAppState = async (collections, isInitialSync) => {
        const connection = appStateConnection
        // we use this to determine which events to fire
        // otherwise when we resync from scratch -- all notifications will fire
        const initialVersionMap = {}
        // version saved before this sync started: a recovery snapshot can be
        // older than it, and only going past it counts as progress (#3289)
        const originalInitialMap = {}
        const highestVersionMap = {}
        const mutationMaps = {}
        await authState.keys.transaction(async () => {
            const collectionsToHandle = new Set(collections)
            // in case something goes wrong -- ensure we don't enter a loop that cannot be exited from
            const attemptsMap = {}
            const needsSnapshotMap = {}
            // decoded state still behind the saved version: kept in memory only,
            // the saved state stays until it catches up, so nothing is reported twice
            const pendingStates = {}
            const completedCollections = new Set()
            let rounds = 0
            // keep executing till all collections are done sometimes a single patch request will not return all the patches (God
            // knows why) so we fetch till they're all done (this is determined by the "has_more_patches" flag)
            while (collectionsToHandle.size) {
                if (++rounds > 50) {
                    logger.warn({ collections: [...collectionsToHandle] }, 'resyncAppState round cap reached, stopping')
                    break
                }
                const states = {}
                const nodes = []

                for (const name of collectionsToHandle) {
                    const result = await authState.keys.get('app-state-sync-version', [name])
                    const savedState = result[name]
                    if (typeof originalInitialMap[name] === 'undefined') {
                        originalInitialMap[name] = savedState?.version || 0
                        highestVersionMap[name] = originalInitialMap[name]
                        if (savedState) {
                            initialVersionMap[name] = savedState.version
                        }
                    }
                    const state = pendingStates[name] || savedState || Utils_1.newLTHashState()
                    states[name] = state
                    // WhatsApp Web only asks for a snapshot with version 0 (WAWebSyncdRequestBuilderBuild)
                    const wantsSnapshot = !!needsSnapshotMap[name] || !state.version
                    logger.info(`resyncing ${name} from v${wantsSnapshot ? 0 : state.version}${wantsSnapshot && state.version ? ' (snapshot)' : ''}`)
                    nodes.push({
                        tag: 'collection',
                        attrs: {
                            name,
                            version: wantsSnapshot ? '0' : state.version.toString(),
                            'return_snapshot': wantsSnapshot.toString()
                        }
                    })
                }

                const result = await query({
                    tag: 'iq',
                    attrs: {
                        to: WABinary_1.S_WHATSAPP_NET,
                        xmlns: 'w:sync:app:state',
                        type: 'set'
                    },
                    content: [
                        {
                            tag: 'sync',
                            attrs: {},
                            content: nodes
                        }
                    ]
                })

                // extract from binary node
                const decoded = await Utils_1.extractSyncdPatches(result, downloadOptions)

                const seenCollections = new Set()
                for (const key in decoded) {
                    const name = key
                    if (!collectionsToHandle.has(name)) {
                        continue
                    }
                    seenCollections.add(name)
                    const { patches, hasMorePatches, snapshot } = decoded[name]
                    try {
                        let newState = states[name]
                        const pageMutations = {}
                        if (snapshot) {
                            const decodedSnapshot = await Utils_1.decodeSyncdSnapshot(name, snapshot, getAppStateSyncKey, initialVersionMap[name], appStateMacVerification.snapshot, logger, () => connection === appStateConnection && ws.isOpen)
                            newState = decodedSnapshot.state
                            Object.assign(pageMutations, decodedSnapshot.mutationMap)
                            logger.info(`restored state of ${name} from snapshot to v${newState.version} with mutations`)
                        }

                        // only process if there are syncd patches
                        if (patches.length) {
                            const decodedPatches = await Utils_1.decodePatches(name, patches, newState, getAppStateSyncKey, downloadOptions, initialVersionMap[name], logger, appStateMacVerification.patch)
                            newState = decodedPatches.state
                            Object.assign(pageMutations, decodedPatches.mutationMap)
                            logger.info(`synced ${name} to v${newState.version}`)
                        }

                        // a recovery snapshot can be older than the damaged local state, the patches after it catch up; a page that does not
                        // advance at all would loop forever, so it counts as a failed attempt
                        const previousVersion = snapshot ? 0 : states[name].version
                        if (hasMorePatches && newState.version <= previousVersion) {
                            throw new boom_1.Boom('app-state pagination did not advance', { statusCode: 502 })
                        }

                        states[name] = newState
                        Object.assign(mutationMaps[name] ??= {}, pageMutations)
                        needsSnapshotMap[name] = false
                        if (newState.version > highestVersionMap[name]) {
                            highestVersionMap[name] = newState.version
                            attemptsMap[name] = 0
                        }

                        if (snapshot || patches.length) {
                            const behind = hasMorePatches && newState.version < originalInitialMap[name]
                            if (behind) {
                                // still catching up from an older snapshot: do not save over the newer saved state, and keep the mutation floor at the
                                // original version so nothing repeats
                                pendingStates[name] = newState
                            }
                            else {
                                await authState.keys.set({ 'app-state-sync-version': { [name]: newState } })
                                delete pendingStates[name]
                                if (patches.length) {
                                    initialVersionMap[name] = newState.version
                                }
                            }
                        }

                        if (hasMorePatches) {
                            logger.info(`${name} has more patches...`)
                        }
                        else { // collection is done with sync
                            collectionsToHandle.delete(name)
                            blockedCollections.delete(name)
                            completedCollections.add(name)
                        }
                    }
                    catch (error) {
                        // if retry attempts overshoot, or the key is missing (the phone is asked for it and the collection re-syncs when it
                        // arrives), stop.
                        const missingKey = isMissingKeyError(error)
                        const isIrrecoverableError = (attemptsMap[name] || 0) >= MAX_SYNC_ATTEMPTS
                            || missingKey
                            || error.output?.statusCode === 428
                            || error.output?.statusCode === 404
                            || error.name === 'TypeError'
                        logger.info({ name, error: error.stack }, `failed to sync state from version${isIrrecoverableError ? '' : ', trying from snapshot'}`)
                        attemptsMap[name] = (attemptsMap[name] || 0) + 1
                        needsSnapshotMap[name] = true
                        if (missingKey) {
                            blockedCollections.add(name)
                            requestMissingKeys(error)
                        }
                        if (isIrrecoverableError) {
                            collectionsToHandle.delete(name)
                        }
                    }
                }
                for (const name of [...collectionsToHandle]) {
                    if (!seenCollections.has(name)) {
                        attemptsMap[name] = (attemptsMap[name] || 0) + 1
                        if (attemptsMap[name] > MAX_SYNC_ATTEMPTS) {
                            logger.warn({ name }, 'collection missing from sync reply, giving up')
                            collectionsToHandle.delete(name)
                        }
                    }
                }
            }
            // A collection that never caught up was not saved and its mutations
            // say nothing new: drop them instead of reporting stale changes.
            for (const name of Object.keys(mutationMaps)) {
                const pending = pendingStates[name]
                if (pending && pending.version < originalInitialMap[name] && !completedCollections.has(name)) {
                    logger.warn({ name, version: pending.version, savedVersion: originalInitialMap[name] }, 'app-state recovery did not catch up, keeping saved state')
                    delete mutationMaps[name]
                }
            }
        }, authState?.creds?.me?.id || 'resync-app-state')

        const globalMutationMap = {}
        const firstSyncKeys = new Set()
        for (const name of Object.keys(mutationMaps)) {
            Object.assign(globalMutationMap, mutationMaps[name])
            // no saved version before this sync: the collection's first sync (#3291)
            if (!originalInitialMap[name]) {
                for (const key of Object.keys(mutationMaps[name])) {
                    firstSyncKeys.add(key)
                }
            }
            else {
                for (const key of Object.keys(mutationMaps[name])) {
                    firstSyncKeys.delete(key)
                }
            }
        }
        await emitAppStateBatch(globalMutationMap, firstSyncKeys, isInitialSync)
    }

    // A key share (requested or not) unblocks collections waiting for a key (#3289)
    ev.on('creds.update', (update) => {
        if (update?.myAppStateKeyId && blockedCollections.size) {
            const collections = [...blockedCollections]
            blockedCollections.clear()
            logger.info({ collections }, 'app state sync key arrived, re-syncing blocked collections')
            resyncAppState(collections, syncState !== Types_1.SyncState.Online)
                .catch(error => logger.warn({ err: error, collections }, 'blocked app-state re-sync failed'))
        }
    })

    // source: https://github.com/WhiskeySockets/Baileys/pull/1677
    const createCallLink = async (type, event, timeoutMs, options = {}) => {
    	type = type?.toLowerCase() 
    
    	if (!type || (type !== 'audio' && type !== 'video')) {
    		throw new Error('Make sure the type is audio or video!') 
    	}
    
    	const result = await query({
    		tag: 'call',
    		attrs: {
    			id: generateMessageTag(), 
    			to: '@call'
    		}, 
    		content: [{
    			tag: 'link_create', 
    			attrs: {
    				media: type,
				...(options.waitingRoom ? { waiting_room_enabled: '1' } : {})
    			}, 
    			content: event ? [{ 
    				tag: 'event', 
    				attrs: {
    					start_time: String(event.startTime ?? event) 
    				}
    			}] : undefined
    		}]
    	}, timeoutMs) 
    
    	const child = WABinary_1.getBinaryNodeChild(result, 'link_create') 
    	const token = child?.attrs?.token
	if (!token) throw new boom_1.Boom('createCallLink: no token in response', { statusCode: 500 })
    
    	return type === 'audio' ? Defaults_1.CALL_AUDIO_PREFIX + token : Defaults_1.CALL_VIDEO_PREFIX + token
    }

    const toggleCallLinkWaitingRoom = async (linkOrToken, enabled, media = 'audio') => query({ tag: 'call', attrs: { id: generateMessageTag(), to: '@call' }, content: [{ tag: 'waiting_room_toggle', attrs: { enabled: enabled ? '1' : '0', 'link-token': String(linkOrToken).split('/').pop(), media } }] })
    
    const sendPresenceUpdate = async (type, toJid, options = {}) => {
        const me = authState.creds.me
        
        if (type === 'available' || type === 'unavailable') {
            // #3195: right after pairing creds.me.name may be unknown until critical_block syncs; WA Web still sends presence with
            // only type, otherwise the phone shows the device as not connected.
            ev.emit('connection.update', { isOnline: type === 'available' })
            await sendNode({
                tag: 'presence',
                attrs: {
                    ...(me?.name ? { name: me.name.replace(/@/g, '') } : {}),
                    type
                }
            })
        }
        else {
            if (!toJid || !WABinary_1.jidDecode(toJid)) throw new boom_1.Boom('sendPresenceUpdate requires valid toJid', { statusCode: 400 })
            // #3642: WA Web sends only `to`; the server knows who is typing
            await sendNode({
                tag: 'chatstate',
                attrs: { to: toJid },
                content: [
                    {
                        tag: type === 'recording' ? 'composing' : type,
                        attrs: type === 'recording' ? { media: 'audio' } : {}
                    }
                ]
            })
            
            const { simulateTyping = false, typingDuration = 1500 } = options
            
            if (simulateTyping && (type === 'composing' || type === 'recording')) {
                await new Promise(r => setTimeout(r, typingDuration))
                await sendNode({
                    tag: 'chatstate',
                    attrs: { to: toJid },
                    content: [
                        {
                            tag: 'paused',
                            attrs: {}
                        }
                    ]
                }).catch(() => {})
            }
        }
    }
    
    const presenceSubscribe = async (toJid, tcToken) => {
        const normalizedToJid = WABinary_1.jidNormalizedUser(toJid)
        const isUserJid = WABinary_1.isPnUser(normalizedToJid) || WABinary_1.isLidUser(normalizedToJid)
        // The server doesn't answer a subscription to a phone number; WA Web always subscribes to the LID (#3645).
        const lid = WABinary_1.isPnUser(normalizedToJid)
            ? await signalRepository.lidMapping.getLIDForPN(normalizedToJid).catch(err => {
                logger.warn({ err }, 'failed to look up the LID for a presence subscription')
            })
            : undefined
        return sendNode({
        tag: 'presence',
        attrs: {
            to: lid ? WABinary_1.jidNormalizedUser(lid) : isUserJid ? normalizedToJid : toJid,
            id: generateMessageTag(),
            type: 'subscribe'
        },
        content: tcToken
            ? [
                {
                    tag: 'tctoken',
                    attrs: {},
                    content: tcToken
                }
            ]
            : undefined
        })
    }
    
    const handlePresenceUpdate = async ({ tag, attrs, content }) => {
        let presence
        const originalJid = attrs.from
        const originalParticipant = attrs.participant || attrs.from
        
        if (!originalJid || (shouldIgnoreJid(originalJid) && originalJid !== '@s.whatsapp.net') || (attrs.participant && shouldIgnoreJid(attrs.participant))) {
            return
        }
        
        if (tag === 'presence') {
            presence = {
                lastKnownPresence: attrs.type === 'unavailable' ? 'unavailable' : 'available',
                // besides a time, `last` can be deny, none or error (#3645)
                lastSeen: /^\d+$/.test(attrs.last ?? '') ? +attrs.last : undefined,
                // a group with nobody online comes as unavailable, without a count
                groupOnlineCount: attrs.count ? +attrs.count : WABinary_1.isJidGroup(originalJid) && attrs.type === 'unavailable' ? 0 : undefined
            }
        }
        
        else if (Array.isArray(content) && content[0]) {
            const [firstChild] = content
            let type = firstChild.tag
            
            if (type === 'paused') {
                type = 'available'
            }
            
            if (firstChild.attrs?.media === 'audio') {
                type = 'recording'
            }
            
            presence = { lastKnownPresence: type }
        }
        
        else {
            logger.error({ tag, attrs, content }, 'recv invalid presence node')
        }
        
        if (presence) {
            const jidPair = await getJidPair(originalJid, originalJid)
            const participantPair = await getJidPair(originalParticipant, originalJid)
            const presenceUpdate = {
                id: jidPair.jid,
                ...(jidPair.lid ? { lid: jidPair.lid } : {}),
                presences: {
                    [participantPair.jid]: {
                        ...presence,
                        ...(participantPair.lid ? { lid: participantPair.lid } : {})
                    }
                }
            }
            ev.emit('presence.update', presenceUpdate)
        }
    }
    
    // #3399: favorites are one whole ordered list; a change from another
    // device must not be silently overwritten by a stale setFavorites().
    let favoritesCache = null
    let favoritesVersion = 0
    ev.on('favorites.update', ({ ids }) => {
        const next = Array.isArray(ids) ? [...ids] : []
        if (JSON.stringify(next) !== JSON.stringify(favoritesCache)) {
            favoritesCache = next
            favoritesVersion++
        }
    })
    const favoritesConflict = () => {
        const error = new boom_1.Boom(
            'Favorites changed on another device -- re-read the latest favorites.update list and retry from it',
            { statusCode: 409, data: { current: favoritesCache } })
        error.favoritesConflict = true
        return error
    }

    const appPatch = async (patchCreate, guard) => {
        const name = patchCreate.type

        let initial
        let encodeResult

        const upload = async () => {
            const myAppStateKeyId = authState.creds.myAppStateKeyId
            if (!myAppStateKeyId) {
                throw new boom_1.Boom('App state key not present!', { statusCode: 400 })
            }
            await authState.keys.transaction(async () => {
                logger.debug({ patch: patchCreate }, 'applying app patch')
                await resyncAppState([name], false)
                if (patchCreate.syncAction?.favoritesAction && guard &&
                    favoritesVersion !== guard.favoritesVersion) {
                    throw favoritesConflict()
                }
                const { [name]: currentSyncVersion } = await authState.keys.get('app-state-sync-version', [name])
                initial = currentSyncVersion || Utils_1.newLTHashState()
                encodeResult = await Utils_1.encodeSyncdPatch(patchCreate, myAppStateKeyId, initial, getAppStateSyncKey)
                const { patch, state } = encodeResult
                
                const node = {
                    tag: 'iq',
                    attrs: {
                        to: WABinary_1.S_WHATSAPP_NET,
                        type: 'set',
                        xmlns: 'w:sync:app:state'
                    },
                    content: [
                        {
                            tag: 'sync',
                            attrs: {},
                            content: [
                                {
                                    tag: 'collection',
                                    attrs: {
                                        name,
                                        version: (state.version - 1).toString(),
                                        'return_snapshot': 'false'
                                    },
                                    content: [
                                        {
                                            tag: 'patch',
                                            attrs: {},
                                            content: WAProto_1.proto.SyncdPatch.encode(patch).finish()
                                        }
                                    ]
                                }
                            ]
                        }
                    ]
                }
                const result = await query(node)
                // A version conflict comes back as a collection error node, not a thrown iq error.
                const syncNode = WABinary_1.getBinaryNodeChild(result, 'sync')
                const collectionNode = WABinary_1.getBinaryNodeChild(syncNode, 'collection')
                const errorNode = WABinary_1.getBinaryNodeChild(collectionNode, 'error')
                if (errorNode) {
                    throw new boom_1.Boom(`app-state patch rejected for ${name}: ${errorNode.attrs?.text || 'error'}`, { statusCode: +(errorNode.attrs?.code || 409) })
                }
                await authState.keys.set({ 'app-state-sync-version': { [name]: state } })
            }, authState?.creds?.me?.id || 'app-patch')
        }

        await processingMutex.mutex(async () => {
            // #3289: another device can change the collection after our sync;
            // a 409 conflict re-syncs and re-encodes, up to 3 attempts total
            for (let attempt = 1; ; attempt++) {
                try {
                    await upload()
                    break
                }
                catch (error) {
                    const conflict = !error?.favoritesConflict && (error?.data === 409 || error?.output?.statusCode === 409)
                    if (conflict && attempt < 3 && !blockedCollections.has(name)) {
                        logger.warn({ name, attempt }, 'app-state patch conflict, re-syncing and retrying')
                        continue
                    }
                    if (isMissingKeyError(error)) {
                        blockedCollections.add(name)
                        requestMissingKeys(error)
                    }
                    throw error
                }
            }
        })
        
        try {
        if (config.emitOwnEvents) {
            const { onMutation } = newAppStateChunkHandler(false)
            const { mutationMap } = await Utils_1.decodePatches(name, [{ ...encodeResult.patch, version: { version: encodeResult.state.version }, }], initial, getAppStateSyncKey, config.options, undefined, logger)
            
            for (const key in mutationMap) {
                onMutation(mutationMap[key])
            }
        }
        else {
            const { mutationMap } = await Utils_1.decodePatches(name, [{ ...encodeResult.patch, version: { version: encodeResult.state.version }, }], initial, getAppStateSyncKey, config.options, undefined, logger)

            for (const key in mutationMap) {
                void messageSecretStore.applySyncAction(mutationMap[key])
            }
        }
        } catch (error) { logger.warn({ err: error }, 'appPatch applied but local mutation decode failed') }
    }
    
    // sending non-abt props may fix QR scan fail if server expects
    const fetchProps = async () => {
        const { creds } = authState
        // With a hash, the server only sends what changed since. That needs the values which came with it (#3646).
        const saved = savedServerProps(creds)
        const resultNode = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                xmlns: 'w',
                type: 'get',
            },
            content: [
                { tag: 'props', attrs: {
                        protocol: '2',
                        hash: saved ? saved.hash : ''
                    } }
            ]
        })
        
        const propsNode = WABinary_1.getBinaryNodeChild(resultNode, 'props')
        if (!propsNode) {
            return {}
        }
        // #3597: only the properties that are used are kept, read directly
        // from the answer instead of building an object with all of them
        const props = {}
        const values = saved ? { ...saved.values } : {}
        if (!saved) {
            for (const code of new Set(SERVER_PROP_CODES.values())) values[code] = null
        }
        if (Array.isArray(propsNode.content)) {
            for (const child of propsNode.content) {
                if (child?.tag !== 'prop') continue
                const key = child.attrs?.name || child.attrs?.config_code
                const code = key ? SERVER_PROP_CODES.get(key) : undefined
                if (code === undefined) continue
                const value = child.attrs.value || child.attrs.config_value
                props[key] = value
                if (value !== undefined) values[code] = value
            }
        }
        applyServerProps(values)
        // on some clients, the hash is returning as undefined
        const hash = propsNode.attrs?.hash
        if (hash && hash !== saved?.hash) {
            const update = { serverProps: { hash, values } }
            if (hash !== creds.lastPropHash) update.lastPropHash = hash
            Object.assign(creds, update)
            ev.emit('creds.update', update)
        }
        logger.debug({ serverProps }, 'fetched props')
        return props
    }
    const updateTextStatus = async (text, emoji, exp) => {
        const input = {
            text: text === '' ? null : text ?? null,
            ephemeral_duration_sec: exp ?? 0
        };
        if (emoji) {
            input.emoji = { content: emoji };
        }
        return executeWMexQuery({ input }, Types_1.QueryIds.UPDATE_TEXT_STATUS, Types_1.XWAPaths.xwa2_update_text_status, query, generateMessageTag);
    };
    const fetchTextStatus = async (jids) => {
        const list = (Array.isArray(jids) ? jids : [jids]).map(jid => ({ jid: WABinary_1.jidNormalizedUser(jid) }));
        const result = await executeWMexQuery({ input: list }, Types_1.QueryIds.TEXT_STATUS_LIST, Types_1.XWAPaths.xwa2_text_status_list, query, generateMessageTag);
        // MEX can return no data (data=false) for contacts with no text status; normalise that to an empty list instead of
        // failing the endpoint.
        return Array.isArray(result) ? result : [];
    };

    const fetchTextStatusUsync = async (...jids) => {
        const users = [...new Set(jids.flat().map(jid => WABinary_1.jidNormalizedUser(jid) || jid))]
        const usyncQuery = new WAUSync_1.USyncQuery().withTextStatusProtocol()
        for (const jid of users) usyncQuery.withUser(new WAUSync_1.USyncUser().withId(jid))
        const result = await sock.executeUSyncQuery(usyncQuery)
        return (result?.list || []).map(item => ({ id: WABinary_1.jidNormalizedUser(item.id), status: item.text_status || null }))
    };

    const fetchAbout = async (jid) => {
        const { user } = WABinary_1.jidDecode(WABinary_1.jidNormalizedUser(jid)) || {};
        if (!user) {
            throw new boom_1.Boom('Invalid user jid', { statusCode: 400 });
        }
        const response = await executeWMexQuery({ user: { user_id: user } }, Types_1.QueryIds.ABOUT_STATUS, Types_1.XWAPaths.xwa2_users_updates_since, query, generateMessageTag);
        const updates = Array.isArray(response) ? response[0]?.updates : undefined;
        return {
            jid: WABinary_1.jidNormalizedUser(jid),
            status: updates?.[0]?.text ?? null,
            response
        };
    };
    // modify a chat -- mark unread, read etc. lastMessages must be sorted in reverse chronologically requires the last
    // messages till the last message received required for archive & unread
    const chatModify = async (mod, jid, guard) => {
        if ('star' in mod) {
            // an app state action covers one message (#3288)
            for (const message of mod.star.messages) {
                await appPatch(Utils_1.chatModificationToAppPatch({ star: { ...mod.star, messages: [message] } }, jid))
            }
            return
        }
        const patch = Utils_1.chatModificationToAppPatch(mod, jid)
        const result = await appPatch(patch, guard)
        // #3397: a chat is never both archived and pinned
        if (mod.archive) await appPatch(Utils_1.chatModificationToAppPatch({ pin: false }, jid))
        else if (mod.pin) await appPatch(Utils_1.chatModificationToAppPatch({ archive: false, lastMessages: mod.lastMessages }, jid))
        return result
    }

    // Close Friends / custom status lists (app-state status_privacy).
    let statusPrivacyCache = null
    ev.on('status.privacy', (sp) => { statusPrivacyCache = sp })

    const getCloseFriends = async () => {
        if (statusPrivacyCache) return statusPrivacyCache
        await resyncAppState(['regular_high'], false)
        if (statusPrivacyCache) return statusPrivacyCache
        // Cache still empty (fresh restart, collection already current, so resync returns no patches): fetch a read-only
        // snapshot of regular_high and replay only the status_privacy mutation.
        try {
            const result = await query({
                tag: 'iq',
                attrs: {
                    to: WABinary_1.S_WHATSAPP_NET,
                    xmlns: 'w:sync:app:state',
                    type: 'set'
                },
                content: [{
                    tag: 'sync',
                    attrs: {},
                    content: [{
                        tag: 'collection',
                        attrs: { name: 'regular_high', version: '0', 'return_snapshot': 'true' }
                    }]
                }]
            })
            const decoded = await Utils_1.extractSyncdPatches(result, downloadOptions)
            const snapshot = decoded?.regular_high?.snapshot
            if (snapshot) {
                const { mutationMap } = await Utils_1.decodeSyncdSnapshot(
                    'regular_high', snapshot, getAppStateSyncKey, undefined,
                    appStateMacVerification.snapshot, logger)
                for (const mutation of Object.values(mutationMap)) {
                    if (mutation?.syncAction?.value?.statusPrivacy) {
                        Utils_1.processSyncAction(mutation, ev, authState.creds.me, undefined, logger)
                    }
                }
            }
        } catch (error) {
            logger.warn({ err: error?.message }, 'status_privacy snapshot fetch failed')
        }
        return statusPrivacyCache
    }

    // Write status privacy lists, e.g. Close Friends: setCloseFriends({ mode: 'CUSTOM_LIST', customLists: [{ listId:
    // 'close_friends', name: 'Close friends', emoji: '💜', isSelected: true, userJid: ['2126...@s.whatsapp.net'] }] }) mode:…
    const setCloseFriends = (statusPrivacy) => {
        return chatModify({ statusPrivacy }, '')
    }

    // Save status audience lists (#3365, original name). WARNING: this replaces the WHOLE setting -- WhatsApp stores it as
    // one block, so any list left out is deleted from the phone too.
    const updateStatusAudience = async (setting, options = {}) => {
        const normalized = normalizeStatusAudienceSetting(setting)
        const expected = options?.expected ?? setting?.expected
        if (expected !== undefined) {
            // Re-read first: another device may have changed the lists
            // since `expected` was received.
            await resyncAppState(['regular_high'], false).catch(() => undefined)
            const current = statusPrivacyCache ? normalizeStatusAudienceSetting(statusPrivacyCache) : null
            const base = normalizeStatusAudienceSetting(expected)
            if (JSON.stringify(current) !== JSON.stringify(base)) {
                throw new boom_1.Boom(
                    'updateStatusAudience conflict: the status audience changed on another device -- re-read it with getCloseFriends() and retry from the latest value',
                    { statusCode: 409, data: { current } })
            }
        }
        await setCloseFriends(normalized)
        statusPrivacyCache = normalized
        return normalized
    }

    // App-state writers (index formats captured from phone snapshot)
    // Replace the whole ordered favorites list (max 100 chats).
    const setFavorites = async (jids, options = {}) => {
        if (!Array.isArray(jids)) throw new boom_1.Boom('setFavorites requires an array of chat JIDs', { statusCode: 400 })
        const ids = [...new Set(jids.map(jid => WABinary_1.jidNormalizedUser(jid) || jid))]
        for (const id of ids) {
            if (typeof id !== 'string' || !(WABinary_1.isPnUser?.(id) || WABinary_1.isLidUser?.(id) || WABinary_1.isJidGroup?.(id))) {
                throw new boom_1.Boom(`Invalid favorite chat: ${id}`, { statusCode: 400 })
            }
        }
        if (ids.length > 100) throw new boom_1.Boom('At most 100 favorite chats are allowed', { statusCode: 400 })
        if (options?.expected !== undefined) {
            await resyncAppState(['regular_high'], false).catch(() => undefined)
            const expected = (options.expected || []).map(jid => WABinary_1.jidNormalizedUser(jid) || jid)
            if (JSON.stringify(favoritesCache || []) !== JSON.stringify(expected)) {
                throw favoritesConflict()
            }
        }
        return chatModify({ favorites: ids }, '', { favoritesVersion })
    }
    const muteStatus = (jid, muted = true) => chatModify({ statusMute: muted }, jid)
    // #3394 name for the same app-state action; changes arrive as
    // 'status-mute.update' (and the fork's older 'status.mute')
    const updateStatusMute = (jid, muted) => {
        if (typeof muted !== 'boolean') {
            throw new boom_1.Boom(`updateStatusMute muted must be a boolean, got: ${muted}`, { statusCode: 400 })
        }
        return chatModify({ statusMute: muted }, jid)
    }
    const lockChat = (jid, locked = true) => chatModify({ lock: locked }, jid)
    const pinAiThread = (jid, pinned = true) => chatModify({ aiThreadPin: pinned }, jid)
    const renameAiThread = (jid, title) => chatModify({ aiThreadRename: title }, jid)
    // Capture 2026-12-17: deleting a Meta AI thread is a plain deleteChat
    // (index ['deleteChat', jid, '1'], apiVersion 6) plus pin_v1 pinned:false.
    const deleteAiThread = async (jid, lastMessages) => { await chatModify({ delete: true, lastMessages }, jid); return chatModify({ pin: false }, jid).catch(() => undefined) }

    // Chat note (app-state note_edit, regular_low). Several notes can exist per chat; each has its own id (creation
    // timestamp in ms).
    const setChatNote = async (jid, text, noteId) => {
        const createdAt = noteId ? Number(noteId) || Date.now() : Date.now()
        const id = String(noteId || createdAt)
        await chatModify({ note: { id, text: text ?? '', createdAt } }, jid)
        return id
    }
    // Deletion is an edit to empty content: deleted=true alone leaves the
    // note visible on the phone (verified live 2026-12-17), '' clears it.
    const deleteChatNote = (jid, noteId) => chatModify({
        note: { id: String(noteId), text: '', createdAt: Number(noteId) || undefined }
    }, jid)

    // Read-only snapshot of app-state collections: every mutation the phone has synced, as { collection, index, apiVersion,
    // operation, action }. Stored sync versions are left untouched.
    const getAppStateSnapshot = async (collections = Types_1.ALL_WA_PATCH_NAMES) => {
        const result = await query({
            tag: 'iq',
            attrs: { to: WABinary_1.S_WHATSAPP_NET, xmlns: 'w:sync:app:state', type: 'set' },
            content: [{
                tag: 'sync',
                attrs: {},
                content: collections.map(name => ({
                    tag: 'collection',
                    attrs: { name, version: '0', 'return_snapshot': 'true' }
                }))
            }]
        })
        const decoded = await Utils_1.extractSyncdPatches(result, downloadOptions)
        const mutations = []
        for (const name of collections) {
            const snapshot = decoded?.[name]?.snapshot
            if (!snapshot) continue
            const { state, mutationMap } = await Utils_1.decodeSyncdSnapshot(
                name, snapshot, getAppStateSyncKey, undefined,
                appStateMacVerification.snapshot, logger)
            // Snapshot is only the base; newer mutations arrive as patches on top of it and must be merged, otherwise the result is
            // stale (misses every recent write). MAC validation follows appStateMacVerification (F11); a patch that cannot apply (e.g.
            let patchState = state
            for (const patch of decoded?.[name]?.patches || []) {
                try {
                    const decodedPatch = await Utils_1.decodePatches(
                        name, [patch], patchState, getAppStateSyncKey, downloadOptions,
                        undefined, logger, appStateMacVerification.patch)
                    patchState = decodedPatch.state
                    Object.assign(mutationMap, decodedPatch.mutationMap)
                } catch (error) {
                    logger.warn({ err: error?.message, collection: name }, 'snapshot patch skipped')
                }
            }
            for (const mutation of Object.values(mutationMap)) {
                mutations.push({
                    collection: name,
                    index: mutation.index,
                    apiVersion: mutation.syncAction.version,
                    operation: mutation.operation === 1 ? 'REMOVE' : 'SET',
                    action: mutation.syncAction.value || {}
                })
            }
        }
        return mutations
    }
    // Deprecated aliases (since 7.7.0, removal not before 8.0.0): use getCloseFriends/setCloseFriends.
    const getStatusPrivacyLists = getCloseFriends
    const setStatusPrivacyLists = setCloseFriends

    // Simple Close Friends writer: setStatusPrivacy({ name: 'Close friends', emoji: '💜', list: ['2126...',
    // '2127...@s.whatsapp.net'] }) Numbers/JIDs are cleaned (device stripped, Moroccan 06/07 -> 2126/2127).
    const setStatusPrivacy = ({ name = 'Close friends', emoji = '💜', list = [] } = {}) => {
        const clean = (n) => {
            const s = String(n || '').trim()
            if (!s) return ''
            if (s.includes('@')) return WABinary_1.jidNormalizedUser(s)
            let d = s.replace(/\D/g, '')
            if (/^0[67]\d{8}$/.test(d)) d = '212' + d.slice(1)
            return d ? d + '@s.whatsapp.net' : ''
        }
        const userJid = [...new Set((Array.isArray(list) ? list : [list]).map(clean).filter(Boolean))]
        const others = (statusPrivacyCache?.customLists || []).filter(l => l.listId !== 'close_friends')
        return setCloseFriends({
            mode: 'CUSTOM_LIST',
            modes: ['CUSTOM_LIST'],
            customLists: [...others, {
                listId: 'close_friends',
                name,
                emoji,
                isSelected: true,
                userJid
            }]
        })
    }
    
    // Enable/Disable link preview privacy, not related to baileys link preview generation
    const disableLinkPreview = (enabled = true) => {
    	return chatModify({
    		disableLinkPreviews: {
    			isPreviewsDisabled: !!enabled
    		}
    	}, '')
    }
    const updateDisableLinkPreviewsPrivacy = disableLinkPreview
    
    // Star or Unstar a message
    const star = async (jid, messages, star) => {
        const list = Array.isArray(messages) ? messages : [messages]
        if (!list.length || list.some(m => !m?.id)) throw new boom_1.Boom('star requires message keys with id', { statusCode: 400 })
        for (const key of list) {
            await chatModify({ star: { messages: [key], star: !!star } }, jid)
        }
    }
    
    // Add Or Edit Contact
    const addOrEditContact = (jid, contact) => {
    	return chatModify({
    	    contact
        }, jid) 
    }
    
     const removeContact = (jid) => {
     	return chatModify({
     	    contact: null
         }, jid) 
     }
    
    const addLabel = (jid, labels) => {
        return chatModify({
            addLabel: {
                ...labels
            }
        }, jid)
    }
    
    const reorderLabels = async (orderedIds) => {
        const sortedLabelIds = (orderedIds || []).filter(id => id !== -1004)
        if (!sortedLabelIds.length ||
            sortedLabelIds.some(id => !Number.isInteger(id) || id < -2147483648 || id > 2147483647) ||
            new Set(sortedLabelIds).size !== sortedLabelIds.length) {
            throw new boom_1.Boom('Expected distinct label IDs in display order', { statusCode: 400 })
        }
        return appPatch({
            type: 'regular',
            apiVersion: 3,
            index: ['label_reordering'],
            operation: WAProto_1.proto.SyncdMutation.SyncdOperation.SET,
            syncAction: { timestamp: Date.now(), labelReorderingAction: { sortedLabelIds } }
        })
    }

    const upsertChatNote = async (jid, note = {}) => {
        const chat = WABinary_1.jidNormalizedUser(jid)
        if (!chat || !(WABinary_1.isLidUser(chat) || WABinary_1.isPnUser(chat)) ||
            (WABinary_1.isPnUser(chat) && (WABinary_1.areJidsSameUser(chat, WABinary_1.PSA_WID) || WABinary_1.areJidsSameUser(chat, WABinary_1.OFFICIAL_BIZ_JID)))) {
            throw new boom_1.Boom('Expected an individual customer chat', { statusCode: 400 })
        }
        const { content, id, createdAt = Date.now() } = note
        if (!content?.trim() || content.length > 5000 || (id !== undefined && !String(id).trim()) ||
            !Number.isSafeInteger(createdAt) || createdAt < 0) {
            throw new boom_1.Boom('Invalid note text, ID or creation time', { statusCode: 400 })
        }
        const mapped = WABinary_1.isPnUser(chat)
            ? await signalRepository.lidMapping.getLIDForPN(chat, { useUSync: false })
            : chat
        if (!mapped) throw new boom_1.Boom('No local LID for this chat', { statusCode: 400 })
        const address = WABinary_1.jidNormalizedUser(mapped)
        const noteId = id ?? sha256(Buffer.from(address)).toString('base64')
        await appPatch({
            type: 'regular_low',
            apiVersion: 7,
            operation: WAProto_1.proto.SyncdMutation.SyncdOperation.SET,
            index: ['note_edit', noteId],
            syncAction: {
                timestamp: Date.now(),
                noteEditAction: { type: 1, chatJid: address, unstructuredContent: content, createdAt }
            }
        })
        return noteId
    }

    // Adds label for the chats
    const addChatLabel = (jid, labelId) => {
        return chatModify({
            addChatLabel: {
                labelId
            }
        }, jid)
    }
    
    // Removes label for the chat
    const removeChatLabel = (jid, labelId) => {
        return chatModify({
            removeChatLabel: {
                labelId
            }
        }, jid)
    }
    
    // Adds label for the message
    const addMessageLabel = (jid, messageId, labelId) => {
        return chatModify({
            addMessageLabel: {
                messageId,
                labelId
            }
        }, jid)
    }
    
    // Removes label for the message
    const removeMessageLabel = (jid, messageId, labelId) => {
        return chatModify({
            removeMessageLabel: {
                messageId,
                labelId
            }
        }, jid)
    }
    
     const clearMessage = (jid, key, timeStamp) => {
         return chatModify({
           clear: true,
           lastMessages: [{
                key: key,
                messageTimestamp: timeStamp
            }],
        }, jid)
     }
     
     // Add or Edit Quick Reply
    const addOrEditQuickReply = (quickReply) => {
        return chatModify({
            quickReply
        }, '')
    }
    
    const removeQuickReply = (timestamp) => {
        return chatModify({
            quickReply: { timestamp, deleted: true }
        }, '')
    }

    // List Quick Replies (Business) from app-state 'regular' collection.
    const getQuickReplies = async (options = {}) =>
        parseQuickReplies(await getAppStateSnapshot(['regular']), options)
    
    // Favorite stickers seen in history sync (pairing / bootstrap answer);
    // app-state regular_low is the live source and wins when it has entries.
    let favoriteStickersCache = []
    ev.on('messaging-history.set', (data) => {
        if (data?.favoriteStickers?.length) favoriteStickersCache = data.favoriteStickers
    })

    // Favorite stickers of the account, newest first: [{ fileHash, url, directPath, mimetype, width, height, fileLength,
    // mediaKey, fileEncSha256, isFavorite: true, isLottie, timestamp }] Read from app-state 'regular_low' (favoriteSticker…
    const getFavoriteStickers = async () => {
        const stickers = parseFavoriteStickers(await getAppStateSnapshot(['regular_low']))
        return stickers.length ? stickers : favoriteStickersCache
    }
     
    // queries need to be fired on connection open help ensure parity with WA Web
    const executeInitQueries = async () => {
        const results = await Promise.allSettled([
            fetchProps(),
            fetchBlocklist(),
            fetchPrivacySettings(),
        ])
        for (const res of results) if (res.status === 'rejected') logger.warn({ err: res.reason }, 'init query failed')
    }

    const serializeMessage = (message) => {
        message = { ...message }
        const quotedAudioStickerMessage = message._quotedAudioStickerMessage
        delete message._quotedAudioStickerMessage
        const key = { ...message.key }
        message.key = key
        message.fromMe = Boolean(key.fromMe)
        // key.device (original #3615) and key.deviceId (ours) stay in sync;
        // channels and bots have no sender device: undefined, not 0.
        if (WABinary_1.isJidNewsletter(key.remoteJid) || WABinary_1.isJidBot(key.participant || key.remoteJid)) {
            key.device = undefined
            key.deviceId = undefined
        } else {
            key.device ??= key.deviceId ?? 0
            key.deviceId ??= key.device
        }
        const originalChat = key.remoteJid
        const originalParticipant = key.participant
        const senderLid = message.fromMe
            ? authState.creds.me?.lid
            : [
                key.participantAlt,
                originalParticipant,
                message.attrs?.from,
                key.remoteJidAlt,
                originalChat
            ].find(isLid)
        let chat = lidToJid(originalChat, originalChat)
        if (isLid(chat) && WABinary_1.isJidUser(message.attrs?.sender_pn)) {
            chat = decodeX(message.attrs.sender_pn)
        }
        if (isLid(originalChat) && !isLid(chat)) {
            key.remoteJidAlt = decodeX(originalChat)
        }
        key.remoteJid = chat
        if (originalParticipant) {
            key.participant = lidToJid(originalParticipant, chat)
            if (isLid(originalParticipant) && !isLid(key.participant)) {
                key.participantAlt = decodeX(originalParticipant)
            }
        }
        const originalSender = originalParticipant || originalChat
        const senderJid = originalSender === originalChat && isLid(originalSender) && !isLid(chat)
            ? chat
            : originalSender
        if (message.statusMentionMessageInfo?.quotedStatus) {
            message.message = message.statusMentionMessageInfo.quotedStatus
        }
        const content = Utils_1.extractMessageContent(message.message)
        // normalize unwraps sound stickers to stickerMessage; keep the bot-facing type
        const isAudioSticker = !!Utils_1.extractAudioStickerMessage(message.message)
        const messageType = isAudioSticker ? 'audioStickerMessage' : Utils_1.getContentType(content)
        const messageContent = messageType === 'conversation' ? content?.conversation : content?.[isAudioSticker ? 'stickerMessage' : messageType]
        const statusMentionedStory = !!message.statusMentionMessageInfo?.quotedStatus
        const groupStatusMessage = !!message.message?.groupStatusMentionMessage
        const messageTypes = {
            conversation: 'text',
            extendedTextMessage: 'text',
            imageMessage: 'image',
            videoMessage: 'video',
            documentMessage: 'document',
            stickerMessage: 'sticker',
            reactionMessage: 'reaction',
            contactMessage: 'contact',
            contactsArrayMessage: 'contact',
            locationMessage: 'location',
            liveLocationMessage: 'location',
            productMessage: 'product',
            pollCreationMessage: 'poll',
            pollCreationMessageV2: 'quiz',
            pollCreationMessageV3: 'poll',
            pollCreationMessageV4: 'poll',
            pollCreationMessageV5: 'poll',
            pollCreationMessageV6: 'poll',
            pollUpdateMessage: 'pollUpdate',
            eventMessage: 'event',
            groupInviteMessage: 'groupInvite',
            groupStatusMentionMessage: 'groupStatus',
            albumMessage: 'album',
			audioStickerMessage: 'stickerAudio'
        }

        message.id = key.id
        message.chat = chat
        message.isGroup = WABinary_1.isJidGroup(chat)
        message.fromMe = Boolean(key.fromMe)
        message.sender = WABinary_1.jidNormalizedUser(lidToJid(
            message.fromMe
                ? authState.creds.me?.id
                : senderJid,
            chat
        ))
        message.senderLid = isLid(senderLid) ? decodeX(senderLid) : undefined
        message.mtype = messageType
        message.type = WABinary_1.isJidStatusBroadcast(chat)
            ? 'story'
            : WABinary_1.isJidNewsletter(chat)
                ? 'news'
                : message.fromMe && message.id?.endsWith('ME2')
                    ? 'baileys'
                    : statusMentionedStory
                        ? 'groupStory'
                        : groupStatusMessage
                            ? 'groupStatus'
                            : messageType === 'audioMessage'
                                ? (messageContent?.ptt ? 'vocale' : 'audio')
                                : messageTypes[messageType] || messageType
        message.text = typeof messageContent === 'string'
            ? messageContent
            : messageContent?.text ||
                messageContent?.caption ||
                (messageType === 'buttonsResponseMessage' ? messageContent?.selectedButtonId : undefined) ||
                messageContent?.selectedId ||
                messageContent?.singleSelectReply?.selectedRowId ||
                messageContent?.selectedButtonId ||
                messageContent?.name ||
                messageContent?.title ||
                messageContent?.reactionMessage?.text ||
                content?.conversation ||
                ''
        const nativeFlowParams = messageContent?.nativeFlowResponseMessage?.paramsJson
        if (nativeFlowParams) {
            try {
                const params = JSON.parse(nativeFlowParams)
                if (typeof params.id === 'string') {
                    message.text = params.id
                }
            } catch (error) {
                logger.warn({ error, messageId: key.id }, 'invalid native flow response params')
            }
        }
        if (typeof messageContent?.selectedDisplayText === 'string') {
            message.selectedDisplayText = messageContent.selectedDisplayText
        }
        message.reaction = content?.reactionMessage?.text || undefined
        message.isReaction = !!content?.reactionMessage
        message.mentions = (messageContent?.contextInfo?.mentionedJid || [])
            .map(jid => lidToJid(jid, chat))
        message.expiration = messageContent?.contextInfo?.expiration || 0
        message.viewonce = Boolean(
            message.viewonce ||
            messageContent?.viewOnce ||
            content?.viewOnce ||
            message.message?.viewOnceMessage ||
            message.message?.viewOnceMessageV2 ||
            message.message?.viewOnceMessageV2Extension
        )
        message.broadcast = Boolean(
            message.broadcast ||
            WABinary_1.isJidBroadcast(chat) ||
            WABinary_1.isJidStatusBroadcast(chat) ||
            statusMentionedStory
        )
        message.newsletter = Boolean(message.newsletter || WABinary_1.isJidNewsletter(chat))
        message.baileys = Boolean(message.fromMe && message.id?.endsWith('ME2'))
        message.date = formatTimestamp(message.messageTimestamp)
        message.nme = message.pushName || message.verifiedBizName || message.attrs?.notify || undefined
        message.name = message.nme
        message.lien = messageContent?.matchedText ||
            messageContent?.canonicalUrl ||
            hasMessageUrl(message.text) ||
            false
        message.device = Utils_1.getDevice(message.id)

        const quotedMessage = messageContent?.contextInfo?.quotedMessage
        if (quotedMessage) {
            const normalizedQuotedMessage = Utils_1.normalizeMessageContent(quotedMessage) || quotedMessage
            const quotedContent = Utils_1.extractMessageContent(normalizedQuotedMessage)
            const quotedAsm = Utils_1.extractAudioStickerMessage(quotedMessage)
            // WhatsApp strips the sound from a quoted audio sticker: the quoted copy is
            // often sticker-only (plain stickerMessage, or wrapper without audioMessage).
            // Merge it with the original fetched by stanzaId, preferring whichever side
            // actually carries each part, so m.quoted returns the FULL info.
            const audioSticker = (quotedAsm || quotedAudioStickerMessage) ? {
                stickerMessage: quotedAudioStickerMessage?.stickerMessage || quotedAsm?.stickerMessage,
                audioMessage: quotedAudioStickerMessage?.audioMessage || quotedAsm?.audioMessage
            } : undefined
            const completeAudioSticker = audioSticker?.stickerMessage && audioSticker?.audioMessage
                ? { ...audioSticker, message: { stickerMessage: { ...audioSticker.stickerMessage, audioMessage: audioSticker.audioMessage } } }
                : audioSticker
            const quotedType = audioSticker ? 'audioStickerMessage' : Utils_1.getContentType(quotedContent)
            const quotedValue = quotedType === 'conversation'
                ? quotedContent?.conversation
                : quotedType === 'audioStickerMessage'
                    ? audioSticker.stickerMessage
                    : quotedContent?.[quotedType]
            const quotedContext = messageContent.contextInfo
            const quotedChat = lidToJid(quotedContext.remoteJid || chat, chat)
            const rawQuotedSender = quotedContext.participant || quotedChat
            const quotedSender = WABinary_1.jidNormalizedUser(lidToJid(rawQuotedSender, quotedChat))
            const quotedId = quotedContext.stanzaId
            const quotedFromMe = WABinary_1.areJidsSameAccount(quotedSender, authState.creds.me?.id) || (authState.creds.me?.lid && WABinary_1.areJidsSameAccount(rawQuotedSender, authState.creds.me.lid))
            const quotedSenderLid = isLid(rawQuotedSender)
                ? decodeX(rawQuotedSender)
                : undefined
            const quotedFriendlyType = quotedType === 'audioMessage'
                ? (quotedValue?.ptt ? 'vocale' : 'audio')
                : messageTypes[quotedType] || quotedType
            const quotedKey = {
                remoteJid: quotedChat,
                fromMe: quotedFromMe,
                ...(quotedId ? { id: quotedId } : {}),
                ...(message.isGroup ? { participant: quotedSender } : {})
            }
            const fakeObj = WAProto_1.proto.WebMessageInfo.fromObject({
                key: quotedKey,
                message: completeAudioSticker?.audioMessage
                    ? { audioStickerMessage: { message: completeAudioSticker.message } }
                    : normalizedQuotedMessage
            })
            const quotedMediaMessage = !!(
                quotedValue?.url ||
                quotedValue?.directPath ||
                /image|video|audio|document|sticker/i.test(quotedType || '')
            )

            message.quoted = {
                ...normalizedQuotedMessage,
                id: quotedId,
                chat: quotedChat,
                sender: quotedSender,
                senderLid: quotedSenderLid,
                fromMe: quotedFromMe,
                mtype: quotedType,
                type: quotedFriendlyType,
                mimetype: quotedValue?.mimetype,
                mediaMessage: quotedMediaMessage,
                isBaileys: !!quotedId && (quotedId.startsWith('MDS') || quotedId.length === 16),
                viewonce: Boolean(
                    quotedValue?.viewOnce ||
                    normalizedQuotedMessage?.viewOnce ||
                    normalizedQuotedMessage?.viewOnceMessage ||
                    normalizedQuotedMessage?.viewOnceMessageV2
                ),
                text: typeof quotedValue === 'string'
                    ? quotedValue
                    : quotedValue?.text ||
                        quotedValue?.caption ||
                        quotedValue?.contentText ||
                        quotedValue?.selectedDisplayText ||
                        quotedValue?.selectedId ||
                        quotedValue?.singleSelectReply?.selectedRowId ||
                        '',
                fakeObj,
                key: fakeObj.key
            }
            // الستيكر الصوتي: m.quoted.audioStickerMessage = { stickerMessage, audioMessage }
            if (audioSticker) {
                message.quoted.audioStickerMessage = completeAudioSticker
                if (audioSticker.stickerMessage) {
                    message.quoted.stickerMessage = audioSticker.stickerMessage
                    message.quoted.type = 'stickerAudio'
                }
                if (audioSticker.audioMessage) {
                    message.quoted.audioMessage = audioSticker.audioMessage
                }
                message.quoted.mimetype = audioSticker.stickerMessage?.mimetype ||
                    audioSticker.audioMessage?.mimetype || message.quoted.mimetype
            }
            message.quoted.react = (emoji) =>
                sendMessage(chat, { react: { text: emoji, key: fakeObj.key } })
            message.quoted.delete = () =>
                sendMessage(chat, { delete: fakeObj.key })
            if (quotedMediaMessage) {
                message.quoted.download = (type = 'buffer', options = {}) =>
                    Utils_1.downloadMediaMessage(fakeObj, type, { ...(config.fetchAgent ? { agent: config.fetchAgent } : {}), ...options }, {
                        // default 410/404 reupload wiring; options.reuploadRequest overrides
                        reuploadRequest: options.reuploadRequest ?? options.updateMediaMessage ?? config.messageSocket?.updateMediaMessage,
                        logger
                    })
            }
        }
        message.target = !message.message
            ? null
            : content?.reactionMessage
                ? lidToJid(content.reactionMessage.key?.participant, chat) || null
                : message.quoted?.sender || message.mentions[0] || null

        const sendMessage = (...args) => {
            const messageSocket = config.messageSocket
            if (typeof messageSocket?.sendMessage !== 'function') {
                throw new Error('Message helpers are not available before the socket is initialized')
            }
            return messageSocket.sendMessage(...args)
        }

        message.reply = (text, options = {}) => {
            const shouldQuote = options === true
            const replyOptions = options && typeof options === 'object' && !Array.isArray(options)
                ? options
                : {}
            const { quoted: _quoted, ...sendOptions } = replyOptions
            return sendMessage(chat, { text }, {
                ...sendOptions,
                ephemeralExpiration: sendOptions.ephemeralExpiration ?? message.expiration,
                ...(shouldQuote ? { quoted: message } : {})
            })
        }
        message.react = (emoji) =>
            sendMessage(chat, { react: { text: emoji, key } })
        message.delete = () =>
            sendMessage(chat, { delete: key })
        message.download = (type = 'buffer', options = {}) =>
            Utils_1.downloadMediaMessage(message, type, { ...(config.fetchAgent ? { agent: config.fetchAgent } : {}), ...options }, {
                reuploadRequest: options.reuploadRequest ?? options.updateMediaMessage ?? config.messageSocket?.updateMediaMessage,
                logger
            })

        delete message.attrs
        return message
    }
    
    // #3116: claim inbound messages before messages.upsert so a redelivered stanza reaches no consumer. Key is (msgId, chat,
    // sender); stubs and CIPHERTEXT placeholders stay unclaimed (their resent copy must pass).
    const processedMessageCache = new node_cache_1.default({ stdTTL: 10 * 60, useClones: false })
    // #3661: group text recovered from the phone, so its ordinary delivery does not notify twice
    const recoveredTexts = new OnDemandLRU(1024, { ttl: 10 * 60 * 1000 })
    const groupTextKey = ({ key, message, messageStubType }) => {
        const { id, remoteJid, participant, fromMe } = key || {}
        if (!id || fromMe !== false || !participant || !remoteJid || !WABinary_1.isJidGroup(remoteJid) || messageStubType) return undefined
        if (!message?.conversation && !message?.extendedTextMessage?.text) return undefined
        return JSON.stringify([remoteJid, WABinary_1.jidNormalizedUser(participant), id])
    }
    const textDigest = ({ message }) => Utils_1.sha256(
        Buffer.from(WAProto_1.proto.Message.encode({
            conversation: message.conversation,
            extendedTextMessage: message.extendedTextMessage
        }).finish())
    ).toString('base64')
    const rememberPhoneText = (msg) => {
        const key = groupTextKey(msg)
        if (key) recoveredTexts.set(key, textDigest(msg))
    }
    const isRecoveredText = (msg) => {
        if (!recoveredTexts.size) return false
        const key = groupTextKey(msg)
        const digest = key && recoveredTexts.peek(key)
        return !!digest && digest === textDigest(msg)
    }
    // #3669: same phone-recovery duplicate for group images
    const recoveredImages = new OnDemandLRU(1024, { ttl: 10 * 60 * 1000 })
    const groupImageKey = ({ key, message, messageStubType }) => {
        const { id, remoteJid, participant, fromMe } = key || {}
        const image = message?.imageMessage
        if (!image || !id || !participant || fromMe !== false || !remoteJid || !WABinary_1.isJidGroup(remoteJid) || messageStubType) return undefined
        if (image.viewOnce || !image.directPath || image.mediaKey?.length !== 32 || image.fileSha256?.length !== 32 || image.fileEncSha256?.length !== 32) return undefined
        if (Object.keys(message).some(field => !['imageMessage', 'messageContextInfo', 'senderKeyDistributionMessage'].includes(field))) return undefined
        return JSON.stringify([remoteJid, WABinary_1.jidNormalizedUser(participant), id])
    }
    const imageDigest = ({ message }) => {
        const imageMessage = { ...message.imageMessage }
        delete imageMessage.jpegThumbnail
        delete imageMessage.viewOnce
        const context = { ...message.messageContextInfo }
        delete context.deviceListMetadata
        delete context.deviceListMetadataVersion
        const messageContextInfo = WAProto_1.proto.MessageContextInfo.encode(context).finish().length ? context : undefined
        return Utils_1.sha256(Buffer.from(WAProto_1.proto.Message.encode({ imageMessage, messageContextInfo }).finish())).toString('base64')
    }
    const rememberPhoneImage = (msg) => {
        const key = groupImageKey(msg)
        if (key) recoveredImages.set(key, imageDigest(msg))
    }
    const isRecoveredImage = (msg) => {
        if (!recoveredImages.size) return false
        const key = groupImageKey(msg)
        const digest = key && recoveredImages.peek(key)
        return !!digest && digest === imageDigest(msg)
    }
    const processedMessageMutex = make_mutex_1.makeKeyedMutex()
    // #3604: `history` is set when the app was asked about a history
    // notification: its chunk, or `false` when the app doesn't want it
    const upsertInboundMessage = ev.createBufferedFunction(async (msg, type, history) => {
        if (!(msg.message && msg.key?.id && msg.messageStubType !== Types_1.WAMessageStubType.CIPHERTEXT)) {
            await upsertMessage(msg, type, history)
            return
        }
        const sender = Utils_1.getKeyAuthor(msg.key, authState.creds.me?.id || 'me')
        const chats = [...new Set([msg.key.remoteJid, msg.key.remoteJidAlt].filter(Boolean))]
        const senders = [...new Set([sender, msg.key.participant, msg.key.participantAlt].filter(Boolean))]
        const claimKeys = []
        for (const c of chats) for (const snd of senders) claimKeys.push(`${msg.key.id}:${c}:${snd}`)
        // Hold mutex on primary key across processing: duplicate waits,
        // dropped if first succeeds, processed if first fails.
        await processedMessageMutex.mutex(`dedupe:${msg.key.id}`, async () => {
            if (claimKeys.some(k => processedMessageCache.get(k))) {
                logger.debug({ msgId: msg.key.id, sender }, 'skipping redelivered message (dedupe guard)')
                if (history) history.onDuplicate()
                return
            }
            for (const k of claimKeys) processedMessageCache.set(k, true)
            try {
                await upsertMessage(msg, type, history)
            } catch (error) {
                for (const k of claimKeys) processedMessageCache.del(k)
                if (history) history.onFailed()
                throw error
            }
        })
    })
    const upsertMessage = ev.createBufferedFunction(async (msg, type, history) => {
        const chunk = history || undefined
        if (msg.key.deviceId === undefined && msg.attrs) {
            const senderJid = WABinary_1.isJidGroup(msg.attrs.from) || WABinary_1.isJidBroadcast(msg.attrs.from)
                ? msg.attrs.participant
                : msg.attrs.from
            const deviceId = WABinary_1.isJidNewsletter(msg.attrs.from) || WABinary_1.isJidBot(senderJid)
                ? undefined
                : WABinary_1.jidDecode(senderJid)?.device
            if (deviceId !== undefined) {
                msg.key.deviceId = deviceId
                msg.key.device ??= deviceId
            }
        }
        msg = {
            ...msg,
            key: await normalizeMessageKey(msg.key)
        }
        const messageContent = Utils_1.extractMessageContent(msg.message)
        const messageType = Utils_1.getContentType(messageContent)
        const contextInfo = messageContent?.[messageType]?.contextInfo
        const quotedMessage = contextInfo?.quotedMessage
        const normalizedQuotedMessage = Utils_1.normalizeMessageContent(quotedMessage) || quotedMessage
        const quotedAsm = Utils_1.extractAudioStickerMessage(quotedMessage)
        const quotedIsSticker = Utils_1.getContentType(Utils_1.extractMessageContent(normalizedQuotedMessage)) === 'stickerMessage'
        if (
            quotedMessage &&
            // plain sticker, or audio sticker whose sound WhatsApp stripped from the quote
            (quotedIsSticker || quotedAsm) &&
            !(quotedAsm?.stickerMessage && quotedAsm?.audioMessage) &&
            contextInfo?.stanzaId &&
            typeof config.getMessage === 'function'
        ) {
            const quotedChat = contextInfo.remoteJid || msg.key.remoteJid
            const quotedParticipant = contextInfo.participant || contextInfo.participantAlt
            const quotedFromMe = !!quotedParticipant && (
                WABinary_1.areJidsSameAccount(quotedParticipant, authState.creds.me?.id) ||
                (authState.creds.me?.lid && WABinary_1.areJidsSameAccount(quotedParticipant, authState.creds.me.lid))
)
            try {
                const getOriginal = (fromMe) => config.getMessage({
                    remoteJid: quotedChat,
                    ...(contextInfo.remoteJidAlt ? { remoteJidAlt: contextInfo.remoteJidAlt } : {}),
                    id: contextInfo.stanzaId,
                    fromMe,
                    ...(quotedParticipant ? { participant: quotedParticipant } : {}),
                    ...(contextInfo.participantAlt ? { participantAlt: contextInfo.participantAlt } : {})
                })
                let original = await getOriginal(quotedFromMe)
                // DM quotes carry no participant, so fromMe is unknowable from contextInfo;
                // strict getMessage implementations reject a mismatched fromMe, retry flipped.
                if (!Utils_1.extractAudioStickerMessage(original?.message || original)?.audioMessage && !quotedParticipant) {
                    original = await getOriginal(!quotedFromMe) || original
                }
                const originalContent = original?.message || original
                const audioSticker = Utils_1.extractAudioStickerMessage(originalContent)
                if (audioSticker?.audioMessage) {
                    msg._quotedAudioStickerMessage = audioSticker
                }
            }
            catch (error) {
                logger.warn({ error, quotedId: contextInfo.stanzaId }, 'failed to load original audio sticker for quote')
            }
        }
        // messages.upsert goes out before processMessage, so stamp key.fromThis here too
        Utils_1.markFromThis(msg, authState.creds.me)
        const serializedMessage = serializeMessage(msg)
        // #3661: already notified as the phone copy; still process it below so the chat updates
        // #3604: a resumed history chunk was notified by an earlier login too
        if (!chunk?.isResumed && !(type === 'notify' && (isRecoveredText(msg) || isRecoveredImage(msg)))) {
            ev.emit('messages.upsert', { messages: [serializedMessage], type })
        }
        if (!!msg.pushName) {
            let jid = msg.key.fromMe ? authState.creds.me.id : (msg.key.participant || msg.key.remoteJid)
            jid = WABinary_1.jidNormalizedUser(jid)
            const contactLid = msg.key.fromMe
                ? authState.creds.me?.lid
                : WABinary_1.isJidGroup(msg.key.remoteJid)
                    ? msg.key.participantAlt
                    : msg.key.remoteJidAlt
            
            if (!msg.key.fromMe) {
                ev.emit('contacts.update', [{
                    id: jid,
                    ...(isLid(contactLid) ? { lid: decodeX(contactLid) } : {}),
                    notify: msg.pushName,
                    verifiedName: msg.verifiedBizName
                }])
            }
            
            // update our pushname too
            if (msg.key.fromMe && msg.pushName && authState.creds.me?.name !== msg.pushName) {
                ev.emit('creds.update', { me: { ...authState.creds.me, name: msg.pushName } })
            }
        }
        
        const historyMsg = Utils_1.getHistoryMsg(msg.message)
        const shouldProcessHistoryMsg = historyMsg
            ? history === undefined
                ? (shouldSyncHistoryMessage(historyMsg)
                    && Defaults_1.PROCESSABLE_HISTORY_TYPES.includes(historyMsg.syncType))
                : !!history
            : false
            
        // #3286: an answer to one of our own requests is not the initial sync
        const isOnDemandHistory =
            historyMsg?.syncType === WAProto_1.proto.Message.HistorySyncType.ON_DEMAND ||
            historyMsg?.syncType === WAProto_1.proto.Message.HistorySyncType.RECENT_CONVERSATIONS_ON_DEMAND
        if (historyMsg && !isOnDemandHistory && syncState === Types_1.SyncState.AwaitingInitialSync) {
            if (awaitingSyncTimeout) {
            	clearTimeout(awaitingSyncTimeout) 
            	awaitingSyncTimeout = undefined
            }
            
            if (shouldProcessHistoryMsg) {
            	syncState = Types_1.SyncState.Syncing
            	logger.info('Transitioned to Syncing state') 
            	// Let doAppStateSync handle the final flush after it`s done
            } else {
            	syncState = Types_1.SyncState.Online
            	logger.info('History sync skipped, transitioning to Online state and flushing buffer') 
            	flushEvents(ev, logger)
            	void ensureNctSaltSynced() 
            }
        }
        
        const doAppStateSync = async () => {
        	if (syncState === Types_1.SyncState.Syncing) {
        		logger.info('Doing app state sync') 
        		await resyncAppState(Types_1.ALL_WA_PATCH_NAMES, true)
        
        		// Sync is complete, go online and flush everything
        		syncState = Types_1.SyncState.Online
        		logger.info('App state sync complete, transitioning to Online state and flushing buffer') 
        		flushEvents(ev, logger) 
        
        		const accountSyncCounter = (authState.creds.accountSyncCounter || 0) + 1
        		ev.emit('creds.update', { accountSyncCounter }) 
        	}
        }
        
        await Promise.all([
            (async () => {
                if (shouldProcessHistoryMsg) {
                    await doAppStateSync()
                }
            })(),
            Utils_1.processMessage(msg, {
            	signalRepository, 
                shouldProcessHistoryMsg,
                placeholderResendCache,
                rememberPhoneText,
                rememberPhoneImage,
                processedMessageCache,
                ev,
                creds: authState.creds,
                keyStore: authState.keys,
                logger,
                options: downloadOptions,
                getMessage: config.getMessage,
                messageSecurityStore: config.messageSocket?.messageSecurityStore,
                messageSecretStore,
                historyChunk: chunk,
                messageRetryManager: config.messageRetryManager,
                isBlockedNonAdminMessage,
            })
        ])
        
        if (msg.message?.protocolMessage?.appStateSyncKeyShare && syncState === Types_1.SyncState.Syncing) {
        	logger.info('App state sync key arrived, triggering app state sync') 
        	await doAppStateSync() 
        }
    })
    
    ws.on('CB:presence', node =>
        handlePresenceUpdate(node).catch(error => onUnexpectedError(error, 'presence update'))
    )
    ws.on('CB:chatstate', node =>
        handlePresenceUpdate(node).catch(error => onUnexpectedError(error, 'chat state update'))
    )
    ws.on('CB:ib,,dirty', async (node) => {
        try {
        const dirtyNode = WABinary_1.getBinaryNodeChild(node, 'dirty')
        if (!dirtyNode?.attrs?.type) return
        const { attrs } = dirtyNode
        const type = attrs.type
        
        switch (type) {
            case 'account_sync':
                if (attrs.timestamp) {
                    let { lastAccountSyncTimestamp } = authState.creds
                    if (lastAccountSyncTimestamp) {
                        await cleanDirtyBits('account_sync', lastAccountSyncTimestamp)
                    }
                    lastAccountSyncTimestamp = +attrs.timestamp
                    ev.emit('creds.update', { lastAccountSyncTimestamp })
                }
                break
            default:
                logger.info({ type }, 'received unknown sync')
                break
        }
        } catch (error) { onUnexpectedError(error, 'dirty sync') }
    })
    
    // another device changed a privacy setting: the next read asks again
    // (WAWebPrivacyAccountSyncNotification, #3397)
    ws.on('CB:notification,type:account_sync,privacy', forgetPrivacySettings)

    ev.on('connection.update', ({ connection, receivedPendingNotifications }) => {
        if (connection === 'close') {
            appStateConnection++
            firstSync?.stop()
            messageSecretStore.close()
            blockedCollections.clear()
            requestedAppStateKeys.clear()
            syncState = Types_1.SyncState.Connecting
            if (awaitingSyncTimeout) { clearTimeout(awaitingSyncTimeout); awaitingSyncTimeout = undefined }
            forgetPrivacySettings()
        }

        if (connection === 'open') {
            // #3604: a reusable socket retries failed secret writes again
            messageSecretStore.reopen()
            if (fireInitQueries) {
                executeInitQueries()
                    .catch(error => onUnexpectedError(error, 'init queries'))
            }
            sendPresenceUpdate(markOnlineOnConnect ? 'available' : 'unavailable')
                .catch(error => onUnexpectedError(error, 'presence update requests'))
        }
        
        if (!receivedPendingNotifications || syncState !== Types_1.SyncState.Connecting) {
        	return
        }
        
        // On reconnection the server does not push history sync notifications; go online
        // immediately instead of buffering events for a sync that will not come (#3577).
        if (authState.creds.accountSyncCounter > 0) {
            logger.info('Reconnection with existing sync data, skipping history sync wait. Transitioning to Online.')
            syncState = Types_1.SyncState.Online
            void ensureNctSaltSynced()
            return
        }
        syncState = Types_1.SyncState.AwaitingInitialSync
        logger.info('Connection is now AwaitingInitialSync, buffering events') 
        ev.buffer() 
        
        const willSyncHistory = shouldSyncHistoryMessage(WAProto_1.proto.Message.HistorySyncNotification.fromObject({
        	syncType: WAProto_1.proto.HistorySync.HistorySyncType.RECENT
        })) 
        
        if (!willSyncHistory) {
        	logger.info('History sync is disabled by config, not waiting for notification. Transitioning to Online.') 
        	syncState = Types_1.SyncState.Online
        	setTimeout(() => flushEvents(ev, logger), 0) 
        	void ensureNctSaltSynced()
        	return 
        }
        
        logger.info('History sync is enabled, awaiting notification with a 20s timeout.') 
        
        if (awaitingSyncTimeout) {
        	clearTimeout(awaitingSyncTimeout) 
        }
        
        awaitingSyncTimeout = setTimeout(() => {
        	if (syncState === Types_1.SyncState.AwaitingInitialSync) {
        		logger.warn('Timeout in AwaitingInitialSync, forcing state to Online and flushing buffer') 
        		syncState = Types_1.SyncState.Online
        		flushEvents(ev, logger)
            		void ensureNctSaltSynced() 
        	}
        }, 20_000) 
    })
    
    let nctSaltSyncInFlight = false
    const ensureNctSaltSynced = async () => {
        if (authState.creds.nctSalt?.length || nctSaltSyncInFlight) return
        nctSaltSyncInFlight = true
        try {
            const { regular_high: state } = await authState.keys.get('app-state-sync-version', ['regular_high'])
            if (state?.version) return
            logger.info('no NCT salt stored — syncing regular_high to fetch it')
            await resyncAppState(['regular_high'], false)
        } catch (error) {
            onUnexpectedError(error, 'nct salt regular_high resync')
        } finally { nctSaltSyncInFlight = false }
    }
    const toggleGroupHistory = async (jid, enable = true) => {
        if (!WABinary_1.isJidGroup(jid)) {
            throw new boom_1.Boom('toggleGroupHistory requires a group JID', { statusCode: 400 })
        }
        if (typeof enable !== 'boolean') {
            throw new boom_1.Boom('toggleGroupHistory enable must be a boolean', { statusCode: 400 })
        }
        const result = await query({
            tag: 'iq',
            attrs: { type: 'get', to: WABinary_1.S_WHATSAPP_NET, xmlns: 'w:mex' },
            content: [{
                tag: 'query',
                attrs: { query_id: '24688994337458819' },
                content: Buffer.from(JSON.stringify({
                    variables: {
                        group_id: jid,
                        input: { member_share_group_history_mode: enable ? 'ALL_MEMBER_SHARE' : 'ADMIN_SHARE' }
                    }
                }), 'utf-8')
            }]
        })
        const errorNode = WABinary_1.getBinaryNodeChild(result, 'error')
        if (errorNode) throw new boom_1.Boom(errorNode.attrs?.text || 'toggleGroupHistory failed', { statusCode: +(errorNode.attrs?.code || 500) })
        return result
    }

    return {
        ...sock, 
        serverProps,
        fetchProps,
        messageSecretStore,
        star, 
        addOrEditContact, 
        removeContact, 
        processingMutex,
        fetchPrivacySettings,
        upsertMessage,
        upsertInboundMessage,
        appPatch,
        createCallLink,
        toggleCallLinkWaitingRoom,
        sendPresenceUpdate,
        presenceSubscribe, 
        getBotListV2,  
        getLidUser, 
        fetchBlocklist,
        fetchStatus,
        updateStatusText,
        fetchDisappearingDuration,
        fetchVerifiedName,
        reportSpam,
        reportChat,
        fetchAccountDisclosures,
        fetchNewChatThreadCap,
        resolveUsers,
        getOwnJids,
        isBlocked,
        updateProfilePicture,
        removeProfilePicture,
        updateProfileStatus,
        updateProfileName,
        updateBlockStatus,
        toggleGroupHistory,
        updateCallPrivacy,
        updateMessagesPrivacy, 
        updateLastSeenPrivacy,
        updateOnlinePrivacy,
        updateProfilePicturePrivacy,
        updateStatusPrivacy,
        updateReadReceiptsPrivacy,
        updateGroupsAddPrivacy,
        updateStickersPrivacy,
        fetchPrivacyExceptions,
        updatePrivacyExceptions,
        updatePrivacySetting,
        fetchContactPrivacyFeatures,
        requestAccountReport,
        getAccountReportStatus,
        requestNewsletterReport,
        getNewsletterReportStatus,
        resolveJid,
        resolveJids,
        updateDefaultDisappearingMode,
        fetchDefaultDisappearingMode,
        disableLinkPreview,
        updateDisableLinkPreviewsPrivacy,
        getCloseFriends,
        getAppStateSnapshot,
        setFavorites,
        muteStatus,
        updateStatusMute,
        lockChat, pinAiThread, renameAiThread, deleteAiThread,
        setChatNote,
        deleteChatNote,
        setCloseFriends,
        updateStatusAudience,
        getStatusPrivacyLists,
        setStatusPrivacyLists,
        setStatusPrivacy,
        getBusinessProfile,
        resyncAppState,
        chatModify,
        cleanDirtyBits,
        addLabel,
        reorderLabels,
        upsertChatNote,
        addChatLabel,
        removeChatLabel,
        addMessageLabel,
        removeMessageLabel,
        clearMessage, 
        addOrEditQuickReply,
        removeQuickReply,
        getQuickReplies,
        getFavoriteStickers,
       fetchAbout, fetchTextStatus, fetchTextStatusUsync, updateTextStatus
    }
}


module.exports = {
  makeChatsSocket,
  extractPrivacySettings,
  normalizeStatusAudienceSetting,
  STATUS_AUDIENCE_MODES
}
