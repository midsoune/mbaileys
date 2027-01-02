"use strict"

var __createBinding = (this && this.__createBinding) || (Object.create ? (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    var desc = Object.getOwnPropertyDescriptor(m, k)
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
        desc = { enumerable: true, get: function () { return m[k] } }
    }
    Object.defineProperty(o, k2, desc)
}) : (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k
    o[k2] = m[k]
}))

var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function (o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v })
}) : function (o, v) {
    o["default"] = v
})

var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function (o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = []
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k
            return ar
        }
        return ownKeys(o)
    }
    return function (mod) {
        if (mod && mod.__esModule) return mod
        var result = {}
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i])
        __setModuleDefault(result, mod)
        return result
    }
})()

Object.defineProperty(exports, "__esModule", { value: true })

const libsignal = __importStar(require("libsignal"))
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const sender_key_name_1 = require("./Group/sender-key-name")
const sender_key_record_1 = require("./Group/sender-key-record")
const Group_1 = require("./Group")
const LIDMappingStore_1 = require("./lid-mapping")
const { inboundDecryptions, stopWhenDestroyed, assertNotStopped } = require("../Utils/inbound-decryption")
const { isNewerThan, keyRequests, runUndated, seeIdentity } = require("../Utils/key-requests")

// Faster base64 where the runtime has it (Bun, newer Node); same bytes either way. (#3610)
const encodeBase64WithBuffer = (value) =>
    Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
const uint8ToBase64 = Uint8Array.prototype.toBase64
const encodeBase64 = uint8ToBase64
    ? (value) => value instanceof Uint8Array ? uint8ToBase64.call(value) : encodeBase64WithBuffer(value)
    : encodeBase64WithBuffer

// libsignal passes whole session entries to console.info/console.warn when sessions open and close.
const redactLibsignalSessionEntries = () => {
    try {
        const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')
        const entryPrototype = Object.getPrototypeOf(libsignal.SessionRecord.createEntry())
        if (entryPrototype && !Object.prototype.hasOwnProperty.call(entryPrototype, inspectSymbol)) {
            Object.defineProperty(entryPrototype, inspectSymbol, {
                value() {
                    return this.toString()
                },
                configurable: true,
                writable: true
            })
        }
    } catch {
        // SessionRecord.createEntry not available in this libsignal build; nothing to redact.
    }
}

redactLibsignalSessionEntries()

/** Fewer rows than this aren't worth another call to the key store (#3444). */
const MIN_SESSIONS_PER_READ = 1000

// group (`123-456@g.us`, `120363...@g.us`) and broadcast (`status@broadcast`, `123@broadcast`) JIDs
const SENDER_KEY_GROUP_ID = /^(?:\d+(?:-\d+)?@g\.us|(?:status|\d+)@broadcast)$/

// --- Status-session helpers (#3080) ---
const withoutKeyType = (key) => key && key.length === 33 && key[0] === 5 ? key.subarray(1) : key

// Base key + registration id of the open session in a serialized SessionRecord row.
function currentSessionInfo(row) {
    try {
        const sessions = row?._sessions
        if (!sessions) return undefined
        for (const entry of Object.values(sessions)) {
            if (entry?.indexInfo?.closed === -1 && entry.indexInfo.baseKey) {
                const baseKey = withoutKeyType(Buffer.from(entry.indexInfo.baseKey, 'base64'))
                if (baseKey.length !== 32) return undefined
                return {
                    baseKey,
                    registrationId: Number.isInteger(entry.registrationId) ? entry.registrationId : 0
                }
            }
        }
    } catch { }
    return undefined
}

// Base key of the open session in a serialized SessionRecord row.
function currentBaseKey(row) {
    return currentSessionInfo(row)?.baseKey
}

// baseKey field (4) of a PreKeySignalMessage, parsed manually (no WAProto type).
function preKeyMessageFields(ciphertext) {
    const fields = {}
    try {
        let buf = Buffer.from(ciphertext)
        if (buf[0] >> 4 === 3) buf = buf.subarray(1) // version byte
        let i = 0
        const readVarint = () => {
            let value = 0, shift = 0
            while (true) {
                if (i >= buf.length || shift > 28) throw new Error('invalid varint')
                const b = buf[i++]
                value |= (b & 0x7f) << shift
                if (!(b & 0x80)) break
                shift += 7
            }
            if (value < 0) throw new Error('invalid varint')
            return value
        }
        while (i < buf.length) {
            const tag = readVarint()
            const field = tag >> 3, wire = tag & 7
            if (wire === 0) { readVarint() }
            else if (wire === 2) {
                const len = readVarint()
                if (len > buf.length - i) throw new Error('invalid length')
                if (field === 4 || field === 5) {
                    const value = withoutKeyType(buf.subarray(i, i + len))
                    if (field === 4) fields.baseKey = value
                    else fields.identityKey = value
                }
                i += len
            } else return fields
        }
    } catch { }
    return fields
}

const preKeyMessageBaseKey = (ciphertext) => preKeyMessageFields(ciphertext).baseKey

// #3364: a damaged stored record must not block a NEW session/sender key
// from replacing it (old messages still fail, that is expected)
const isCorruptRecordError = (err) =>
    /Corrupt (session|sender key) record/.test(err?.message || '') || !!err?.cause && /Corrupt/.test(err.message || '')

const isMissingPreKeyError = (err) =>
    err?.name === 'PreKeyError' || /Invalid PreKey ID|Missing SignedPreKey|MISSING_PRE_KEY/i.test(err?.message || '')

function makeLibSignalRepository(auth, onWhatsAppFunc, logger, onMappingUpdate, options = {}) {
    const lidMapping = new LIDMappingStore_1.LIDMappingStore(auth.keys, onWhatsAppFunc, logger, onMappingUpdate)
    // chat and status storages share one pin cache, or a re-pin through
    // one would look like a fresh change to the other
    const storageOptions = { ...options, identityPinCache: new Map() }
    const storage = signalStorage(auth, lidMapping, '', logger, storageOptions)
    // Status-scoped sessions live in separate rows (`<id>_status`), like
    // upstream; identity/pre-keys stay shared.
    const statusStorage = signalStorage(auth, lidMapping, '_status', logger, storageOptions)
    // #3564: the stores to decrypt with; a received message gets its own, so
    // its decryption stops when the socket is destroyed. Custom repositories
    // are untouched: only this built-in one stops.
    const ordinaryStores = { storage, statusStorage }
    const storesFor = (options) => {
        const inbound = inboundDecryptions.get(options)
        return inbound
            ? { storage: stopWhenDestroyed(storage, inbound), statusStorage: stopWhenDestroyed(statusStorage, inbound), inbound }
            : ordinaryStores
    }
    const parsedKeys = auth.keys

    // #3444: older stores have no device list, so their session ids are
    // the only record of which devices we talk to. Built once, on the first
    // migration that needs it, from stores that can list ids. Rows written
    // by the original (`<user>_128.<device>`, `<user>.<device>_status`)
    // count as the same device.
    let legacyPnDevices
    const devicesFromSessionIds = () => {
        const listIds = auth.keys.listIds?.bind(auth.keys)
        if (!listIds) return undefined
        legacyPnDevices ??= (async () => {
            const index = new Map()
            for await (const id of listIds('session')) {
                const match = /^(\d+)(?:_128)?\.(\d+)(?:_status)?$/.exec(id)
                if (!match) continue
                const [, pnUser, device] = match
                const devices = index.get(pnUser)
                if (!devices) index.set(pnUser, [device])
                else if (!devices.includes(device)) devices.push(device)
            }
            return index
        })().catch(error => {
            legacyPnDevices = undefined
            throw error
        })
        return legacyPnDevices
    }

    // Canonical transaction key for a 1:1 peer: PN and LID forms of the same person must serialize on ONE key, or parallel
    // encrypt/decrypt in the two forms fork the same session ratchet.
    async function canonicalTxKey(jid) {
        try {
            const decoded = WABinary_1.jidDecode(jid)
            if (!decoded?.user) return jid
            const device = decoded.device || 0
            if (decoded.server === 'lid' || decoded.server === 'hosted.lid') {
                return `peer:${decoded.user}_1.${device}`
            }
            if (decoded.server === 's.whatsapp.net' || decoded.server === 'hosted') {
                const lidJid = await lidMapping.getLIDForPN(jid, { usync: false })
                if (lidJid) {
                    const lidDecoded = WABinary_1.jidDecode(lidJid)
                    if (lidDecoded?.user) {
                        return `peer:${lidDecoded.user}_1.${device}`
                    }
                }
                return `peer:${decoded.user}.${device}`
            }
        } catch { }
        return jid
    }

    const repository = {
        supportsStatusSessions: true,
        async decryptGroupMessage(message) {
            const { group, authorJid, msg } = message
            const { storage: decryptStorage, inbound } = storesFor(message)
            const senderName = jidToSignalSenderKeyName(group, authorJid)
            const cipher = new Group_1.GroupCipher(decryptStorage, senderName)
            const plaintext = await parsedKeys.transaction(async () => {
                const result = await cipher.decrypt(msg)
                // #3564: still before the commit, so stopping discards the ratchet step
                assertNotStopped(inbound)
                return result
            }, `sender-key:${senderName.toString()}`)
            if (inbound) inbound.hasUsedKey = true
            return plaintext
        },
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new Group_1.GroupSessionBuilder(storage)
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message')
            }
            // groupId comes from the sender and becomes part of a key store id (a file name in
            // useMultiFileAuthState), so only accept well-formed group and broadcast JIDs
            if (!SENDER_KEY_GROUP_ID.test(item.groupId)) {
                throw new Error('Invalid group ID in sender key distribution message')
            }
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid)
            // constructor validates version/fields; builder.process validates key lengths - both before anything is stored.
            const senderMsg = new Group_1.SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage)
            return parsedKeys.transaction(async () => {
                try {
                    await builder.process(senderName, senderMsg)
                }
                catch (err) {
                    if (!isCorruptRecordError(err)) throw err
                    // #3364: replace the damaged record with the new distribution
                    await auth.keys.set({ 'sender-key': { [senderName.toString()]: null } })
                    await builder.process(senderName, senderMsg)
                }
            }, `sender-key:${senderName.toString()}`)
        },
        async decryptMessage(message) {
            const { jid, type, ciphertext, sessionScope } = message
            const { storage: decryptStorage, statusStorage: decryptStatusStorage, inbound } = storesFor(message)
            const addr = jidToSignalProtocolAddress(jid)
            const decryptWith = async (store) => {
                const session = new libsignal.SessionCipher(store, addr)
                switch (type) {
                    case 'pkmsg':
                        return session.decryptPreKeyWhisperMessage(ciphertext)
                    case 'msg':
                        return session.decryptWhisperMessage(ciphertext)
                    default:
                        // unknown type used to fall through and resolve
                        // undefined, looking like a successful decrypt
                        throw new Error(`Unknown message type for decryption: ${type}`)
                }
            }
            async function doDecrypt() {
                if (sessionScope !== 'status') {
                    return decryptWith(decryptStorage)
                }
                try {
                    return await decryptWith(decryptStatusStorage)
                } catch (err) {
                    // #3080: sender marked the status status-scoped but built it on the existing chat session, whose one-time pre-key is
                    // already consumed.
                    if (type !== 'pkmsg' || !isMissingPreKeyError(err)) throw err
                    const addrId = addr.toString()
                    const { [`${addrId}_status`]: statusRow, [addrId]: chatRow } =
                        await auth.keys.get('session', [`${addrId}_status`, addrId])
                    const chatBaseKey = currentBaseKey(chatRow)
                    const handshake = preKeyMessageFields(ciphertext)
                    const handshakeBaseKey = handshake.baseKey
                    if (!statusRow && chatBaseKey && handshakeBaseKey &&
                        chatBaseKey.equals(Buffer.from(handshakeBaseKey))) {
                        return decryptWith(decryptStorage)
                    }
                    // #3126: delayed status built on an archived chat session (newer session already open, pre-key consumed). Advance only
                    // the authenticated archived entry; keep the current chat ratchet and the entry's closed timestamp.
                    if (!statusRow && handshakeBaseKey && handshake.identityKey && chatRow?._sessions) {
                        const base = encodeBase64(withoutKeyType(Buffer.from(handshakeBaseKey)))
                        const entry = Object.values(chatRow._sessions).find(e =>
                            e?.indexInfo?.baseKey &&
                            withoutKeyType(Buffer.from(e.indexInfo.baseKey, 'base64')).equals(Buffer.from(handshakeBaseKey)))
                        const info = entry?.indexInfo
                        const closed = info?.closed
                        const identityOk = info?.remoteIdentityKey &&
                            withoutKeyType(Buffer.from(info.remoteIdentityKey, 'base64')).equals(Buffer.from(handshake.identityKey))
                        if (entry && typeof closed === 'number' && closed >= 0 && identityOk) {
                            const rowClone = JSON.parse(JSON.stringify(chatRow))
                            const archivedKey = Object.keys(rowClone._sessions).find(k =>
                                rowClone._sessions[k]?.indexInfo?.baseKey === info.baseKey)
                            rowClone._sessions[archivedKey].indexInfo.closed = -1
                            let committed = false
                            const archivedStorage = {
                                ...decryptStorage,
                                loadSession: async () => libsignal.SessionRecord.deserialize(rowClone),
                                storeSession: async (id, session) => {
                                    const updated = session.serialize()
                                    const updatedEntry = updated?._sessions?.[archivedKey] ||
                                        Object.values(updated?._sessions || {}).find(e => e?.indexInfo?.baseKey === info.baseKey)
                                    if (!updatedEntry) throw err
                                    const merged = JSON.parse(JSON.stringify(chatRow))
                                    merged._sessions[archivedKey] = {
                                        ...updatedEntry,
                                        indexInfo: { ...updatedEntry.indexInfo, closed }
                                    }
                                    await auth.keys.set({ session: { [addrId]: merged } })
                                    committed = true
                                },
                                removePreKey: async () => { }
                            }
                            const plaintext = await decryptWith(archivedStorage)
                            if (!committed) throw err
                            return plaintext
                        }
                    }
                    throw err
                }
            }
            // #3693: a message sent while we were offline can be older than
            // keys we ask for now, so its identity is not dated
            const decryptInTransaction = async () => parsedKeys.transaction(async () => {
                let result
                try {
                    result = await doDecrypt()
                }
                catch (err) {
                    // #3364: only a pkmsg (new session) may replace a damaged
                    // record; a plain msg against a damaged record still fails
                    if (type !== 'pkmsg' || !isCorruptRecordError(err)) throw err
                    await auth.keys.set({ session: { [addr.toString()]: null, [`${addr.toString()}_status`]: null } })
                    storage.forgetResolvedSessionId?.(addr.toString())
                    statusStorage.forgetResolvedSessionId?.(addr.toString())
                    result = await doDecrypt()
                }
                // #3564: still before the commit, so stopping discards the ratchet step
                assertNotStopped(inbound)
                return result
            }, await canonicalTxKey(jid))
            const plaintext = inbound?.isOffline ? await runUndated(decryptInTransaction) : await decryptInTransaction()
            if (inbound) inbound.hasUsedKey = true
            return plaintext
        },
        async encryptMessage({ jid, data }) {
            // Resolve the LID mapping first (may USync - network IO must not hold the transaction lock), then do the session check,
            // any PN->LID migration and the encrypt atomically inside one transaction on the canonical peer key.
            let lidForPN = null
            if (jid.includes('@s.whatsapp.net')) {
                lidForPN = await lidMapping.getLIDForPN(jid)
                if (!lidForPN?.includes('@lid')) {
                    lidForPN = null
                }
            }
            const txKey = lidForPN
                ? await canonicalTxKey(lidForPN)
                : await canonicalTxKey(jid)
            return parsedKeys.transaction(async () => {
                let encryptionJid = jid
                if (lidForPN) {
                    const lidAddr = jidToSignalProtocolAddress(lidForPN)
                    const { [lidAddr.toString()]: lidSession } = await auth.keys.get('session', [lidAddr.toString()])
                    if (lidSession) {
                        encryptionJid = lidForPN
                    }
                    else {
                        const pnAddr = jidToSignalProtocolAddress(jid)
                        const { [pnAddr.toString()]: pnSession } = await auth.keys.get('session', [pnAddr.toString()])
                        if (pnSession) {
                            // nested transaction joins this one
                            await repository.migrateSession([jid], lidForPN)
                            encryptionJid = lidForPN
                        }
                    }
                }
                const addr = jidToSignalProtocolAddress(encryptionJid)
                const cipher = new libsignal.SessionCipher(storage, addr)
                const { type: sigType, body } = await cipher.encrypt(data)
                const type = sigType === 3 ? 'pkmsg' : 'msg'
                return { type, ciphertext: Buffer.from(body, 'binary') }
            }, txKey)
        },
        async encryptGroupMessage({ group, meId, data }) {
            const senderName = jidToSignalSenderKeyName(group, meId)
            const senderNameStr = senderName.toString()
            return parsedKeys.transaction(async () => {
                // #3592: distribution and encryption use the same sender-key row while
                // this transaction holds its lock, so read it once and serve both from
                // the cached row (writes update the cache and still persist).
                let cachedRow
                let rowLoaded = false
                // #3609: our record was missing/empty, so create() below makes a brand-new key.
                // Devices remembered as holders hold the old one and must get the new distribution.
                let senderKeyCreated = false
                let senderKeyReplaced = false
                const forgetHolders = async () => {
                    await auth.keys.set({ 'sender-key-memory': { [group]: null } })
                    senderKeyReplaced = true
                }
                const groupStorage = {
                    ...storage,
                    loadSenderKey: async (name) => {
                        if (name.toString() !== senderNameStr) return storage.loadSenderKey(name)
                        if (!rowLoaded) {
                            const { [senderNameStr]: row } = await auth.keys.get('sender-key', [senderNameStr])
                            cachedRow = row
                            rowLoaded = true
                        }
                        if (!cachedRow) {
                            senderKeyCreated = true
                            return new sender_key_record_1.SenderKeyRecord()
                        }
                        try {
                            const record = sender_key_record_1.SenderKeyRecord.deserialize(cachedRow)
                            if (record.isEmpty()) senderKeyCreated = true
                            return record
                        }
                        catch (e) {
                            throw new Error('Corrupt sender key record in store', { cause: e })
                        }
                    },
                    storeSenderKey: async (name, key) => {
                        if (name.toString() === senderNameStr) {
                            cachedRow = Buffer.from(JSON.stringify(key.serialize()), 'utf-8')
                            rowLoaded = true
                        }
                        return storage.storeSenderKey(name, key)
                    }
                }
                const builder = new Group_1.GroupSessionBuilder(groupStorage)
                const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
                cachedRow = senderKey
                rowLoaded = true
                if (!senderKey) {
                    await groupStorage.storeSenderKey(senderName, new sender_key_record_1.SenderKeyRecord())
                }
                let senderKeyDistributionMessage
                try {
                    senderKeyDistributionMessage = await builder.create(senderName)
                }
                catch (err) {
                    if (!isCorruptRecordError(err)) throw err
                    await auth.keys.set({ 'sender-key': { [senderNameStr]: null } })
                    cachedRow = undefined
                    await groupStorage.storeSenderKey(senderName, new sender_key_record_1.SenderKeyRecord())
                    senderKeyDistributionMessage = await builder.create(senderName)
                    // a damaged record took a new key too: nobody remembered holds it (#3609)
                    if (SENDER_KEY_GROUP_ID.test(group)) await forgetHolders()
                }
                if (senderKeyCreated && !senderKeyReplaced && SENDER_KEY_GROUP_ID.test(group)) {
                    // Only stale holders force a redistribution; a first-ever key has none.
                    // Same transaction as the new key, so the two never disagree after a crash.
                    const holders = await auth.keys.get('sender-key-memory', [group])
                    if (holders[group]) await forgetHolders()
                }
                const session = new Group_1.GroupCipher(groupStorage, senderName)
                const ciphertext = await session.encrypt(data)
                return {
                    ciphertext,
                    senderKeyDistributionMessage: senderKeyDistributionMessage.serialize(),
                    // caller read sender-key-memory before this: it must treat every device as not holding the key
                    ...(senderKeyReplaced ? { senderKeyReplaced } : {})
                }
            }, `sender-key:${senderNameStr}`)
        },
        async injectE2ESession(bundle) {
            // #3692: checked before the session is set up, so unusable keys
            // count for this device only
            Utils_1.assertCompleteBundle(bundle)
            const { jid, session } = bundle
            const addr = jidToSignalProtocolAddress(jid)
            const cipher = new libsignal.SessionBuilder(storage, addr)
            // #3693: the request these keys answer, if any
            const request = keyRequests.get(bundle)
            return parsedKeys.transaction(async () => {
                if (request) {
                    seeIdentity(auth.creds, session.identityKey, request)
                    // An answer no longer replaces a session that is newer
                    // than its request: the contact registered again and
                    // wrote to us, or a later answer set the session up.
                    let existing
                    try {
                        existing = await storage.loadSession(addr.toString())
                    } catch (err) {
                        if (!isCorruptRecordError(err)) throw err
                    }
                    const open = existing && Object.values(existing.serialize()?._sessions || {})
                        .find(entry => entry?.indexInfo?.closed === -1 && entry.indexInfo.remoteIdentityKey)
                    const existingIdentity = open &&
                        withoutKeyType(Buffer.from(open.indexInfo.remoteIdentityKey, 'base64'))
                    if (existingIdentity?.length === 32 &&
                        !existingIdentity.equals(withoutKeyType(session.identityKey)) &&
                        isNewerThan(request, existingIdentity)) {
                        logger?.debug?.({ jid }, 'session is newer than the keys in the answer, keeping it')
                        return
                    }
                }
                // the answer's identity is dated by its request, not by now
                const setUp = () => runUndated(async () => {
                    try {
                        await cipher.initOutgoing(session)
                    }
                    catch (err) {
                        if (!isCorruptRecordError(err)) throw err
                        await auth.keys.set({ session: { [addr.toString()]: null } })
                        storage.forgetResolvedSessionId?.(addr.toString())
                        await cipher.initOutgoing(session)
                    }
                })
                await setUp()
            }, await canonicalTxKey(jid))
        },
        jidToSignalProtocolAddress(jid) {
            return jidToSignalProtocolAddress(jid).toString()
        },
        // Optimized direct access to LID mapping store
        lidMapping,
        async validateSession(jid) {
            try {
                const addr = jidToSignalProtocolAddress(jid)
                const session = await storage.loadSession(addr.toString())
                if (!session) {
                    return { exists: false, reason: 'no session' }
                }
                if (!session.haveOpenSession()) {
                    return { exists: false, reason: 'no open session' }
                }
                return { exists: true }
            }
            catch (error) {
                return { exists: false, reason: 'validation error', error: error?.message || String(error) }
            }
        },
        // #3305: open-session base key + registration id for the retry checks, or null when there is no usable session. Both the
        // PN and LID rows are read (the LID row wins, like encrypt): a retry can arrive in either form while the session sits under
        async getSessionInfo(jid) {
            try {
                const forms = [jid]
                const alternate = WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser(jid)
                    ? await lidMapping.getLIDForPN(jid, { useUSync: false }).catch(() => null)
                    : WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser(jid)
                        ? await lidMapping.getPNForLID(jid).catch(() => null)
                        : null
                if (alternate) {
                    forms.push(WABinary_1.transferDevice(jid, alternate))
                }
                const addrs = forms.map(form => jidToSignalProtocolAddress(form).toString())
                const rows = await auth.keys.get('session', addrs)
                // LID row first: it is the one encrypt/decrypt use when both exist
                const ordered = forms
                    .map((form, i) => ({ form, addr: addrs[i] }))
                    .sort((a, b) => Number(WABinary_1.isLidUser(b.form) || WABinary_1.isHostedLidUser(b.form)) -
                        Number(WABinary_1.isLidUser(a.form) || WABinary_1.isHostedLidUser(a.form)))
                for (const { addr } of ordered) {
                    const info = currentSessionInfo(rows[addr])
                    if (info) return info
                }
            } catch { }
            return null
        },
        async deleteSession(jids) {
            if (typeof jids === 'string')
                jids = [jids]
            if (!jids.length)
                return
            // Per-jid transaction on the canonical peer key so a delete serializes with encrypt/decrypt of the same session instead
            // of racing them under an unrelated bulk key.
            for (const jid of jids) {
                const addr = jidToSignalProtocolAddress(jid).toString()
                await parsedKeys.transaction(async () => {
                    await auth.keys.set({
                        session: { [addr]: null, [`${addr}_status`]: null }
                    })
                }, await canonicalTxKey(jid))
                storage.forgetResolvedSessionId?.(addr)
                statusStorage.forgetResolvedSessionId?.(addr)
            }
        },
        // #3444: which of these phone numbers may have a session
        // migrateSession can move. With confirmDevices, only the ones that
        // have a session now, as a known device doesn't need to have one;
        // without it, a device list or any older session row also counts.
        async pnsWithSession(pns, { confirmDevices = false } = {}) {
            const candidates = []
            const users = new Set()
            for (const pn of pns || []) {
                const { user, device = 0 } = WABinary_1.jidDecode(pn) ?? {}
                if (!user) continue
                candidates.push({ pn, user, device, end: 0 })
                users.add(user)
            }
            if (!candidates.length) return []
            // A known device need not have a session. Check every possible row
            // together, then take migration locks only for contacts with a row.
            const deviceLists = await parsedKeys.get('device-list', [...users])
            let legacy
            const ids = []
            const add = (id) => ids.push(id, `${id}_status`)
            for (const candidate of candidates) {
                const { user, device } = candidate
                const list = Array.isArray(deviceLists[user]) ? deviceLists[user].map(String) : undefined
                add(`${user}.0`)
                if (device !== 0) add(`${user}.${device}`)
                // the original's hosted row for the same companion
                if (device === 99) add(`${user}_128.99`)
                if (confirmDevices) {
                    let devices = list
                    if (!list?.includes('0')) {
                        legacy ??= (await devicesFromSessionIds()) ?? new Map()
                        const older = legacy.get(user)
                        if (older) devices = list ? [...list, ...older] : older
                    }
                    for (const other of devices ?? []) {
                        if (other === '0' || other === String(device)) continue
                        add(`${user}.${other}`)
                        if (+other === 99) add(`${user}_128.99`)
                    }
                }
                candidate.end = ids.length
            }
            // Members with several known devices have many rows. Ask for no more at once than for the pairs of a list.
            const rowsPerRead = Math.max(2 * candidates.length, MIN_SESSIONS_PER_READ)
            const sessions = new Set()
            for (let i = 0; i < ids.length; i += rowsPerRead) {
                const rows = await parsedKeys.get('session', ids.slice(i, i + rowsPerRead))
                // a store may give null for what it doesn't have
                for (const id in rows) if (rows[id]) sessions.add(id)
            }
            const found = []
            let at = 0
            for (const { pn, user, end } of candidates) {
                let hasSession = false
                for (; at < end; at++) {
                    if (sessions.has(ids[at])) hasSession = true
                }
                if (hasSession || (!confirmDevices && deviceLists[user])) {
                    found.push(pn)
                } else if (!confirmDevices) {
                    legacy ??= (await devicesFromSessionIds()) ?? new Map()
                    if (legacy.has(user)) found.push(pn)
                }
            }
            return found
        },
        async migrateSession(fromJids, toJid, shouldStop) {
            if (typeof fromJids === 'string')
                fromJids = [fromJids]
            if (!fromJids.length || !toJid.includes('@lid'))
                return { migrated: 0, skipped: 0, total: 0 }
            const validJids = fromJids.filter(jid => jid.includes('@s.whatsapp.net'))
            if (!validJids.length)
                return { migrated: 0, skipped: 0, total: fromJids.length }
            // #3444: a device-less PN stands for every device of the contact
            // (device list, or the older session rows when there is none), so
            // a companion session moves with the main one instead of being
            // left behind under the number. A named device moves alone.
            const deviceJids = []
            for (const jid of validJids) {
                const decoded = WABinary_1.jidDecode(jid)
                if (decoded?.device) {
                    deviceJids.push(jid)
                    continue
                }
                const storedDevices = (await parsedKeys.get('device-list', [decoded.user]).catch(() => ({})))[decoded.user]
                const userDevices = Array.isArray(storedDevices) ? storedDevices.map(String) : undefined
                const devices = new Set(
                    userDevices?.includes('0')
                        ? userDevices
                        : [...(userDevices ?? []), ...((await devicesFromSessionIds()?.catch(() => undefined))?.get(decoded.user) ?? ['0'])]
                )
                devices.add('0')
                for (const device of devices) {
                    deviceJids.push(device === '0' ? jid : `${decoded.user}:${device}@s.whatsapp.net`)
                }
            }
            let migrated = 0
            const migratedUsers = new Set()
            for (const jid of deviceJids) {
                const lidWithDevice = WABinary_1.transferDevice(jid, toJid)
                const fromAddr = jidToSignalProtocolAddress(jid).toString()
                const toAddr = jidToSignalProtocolAddress(lidWithDevice).toString()
                // one transaction per device on the canonical (LID) peer key, so migration serializes with encrypt/decrypt of that
                // session in either JID form
                const didMigrate = await parsedKeys.transaction(async () => {
                    await lidMapping.storeLIDPNMappings([{ lid: lidWithDevice, pn: jid }])
                    const { [toAddr]: existingLidSession } = await auth.keys.get('session', [toAddr])
                    if (existingLidSession) {
                        return false
                    }
                    // #3575: socket destroyed while reads were pending — a new socket may have
                    // advanced this session; do not move the stale PN copy over it
                    if (shouldStop?.()) {
                        return false
                    }
                    const fromSession = await storage.loadSession(fromAddr)
                    if (!fromSession?.haveOpenSession()) {
                        // no session to move: not a migration (the old
                        // code counted these as migrated)
                        return false
                    }
                    const copiedSession = libsignal.SessionRecord.deserialize(fromSession.serialize())
                    // write the LID row directly: storage.storeSession resolves a LID address
                    // back to the PN row while no LID session exists yet (#3342), so the copy
                    // landed on the row the deletions below then removed
                    await auth.keys.set({ session: { [toAddr]: copiedSession.serialize() } })
                    // move the status-scoped row along with the chat row
                    const { [`${fromAddr}_status`]: statusSession } =
                        await auth.keys.get('session', [`${fromAddr}_status`])
                    const deletions = { [fromAddr]: null }
                    if (statusSession) {
                        deletions[`${toAddr}_status`] = statusSession
                        deletions[`${fromAddr}_status`] = null
                    }
                    await auth.keys.set({ session: deletions })
                    return true
                }, await canonicalTxKey(lidWithDevice))
                storage.forgetResolvedSessionId?.(fromAddr)
                storage.forgetResolvedSessionId?.(toAddr)
                statusStorage.forgetResolvedSessionId?.(fromAddr)
                statusStorage.forgetResolvedSessionId?.(toAddr)
                if (didMigrate) {
                    migrated += 1
                    migratedUsers.add(WABinary_1.jidDecode(jid)?.user)
                }
            }
            return { migrated, skipped: validJids.length - migratedUsers.size, total: validJids.length }
        },
        async encryptMessageWithWire({ encryptionJid, wireJid, data }) {
            const result = await repository.encryptMessage({ jid: encryptionJid, data })
            return { ...result, wireJid }
        }
    }
    return repository
}

const jidToSignalProtocolAddress = (jid) => {
    const decoded = WABinary_1.jidDecode(jid)
    const { user, device, server } = decoded

    if (!user) {
        // no JID in the message: errors get logged, JIDs are identifiers
        throw new Error(`JID decoded but user is empty (server: "${server}", device: ${device})`)
    }

    // LID addresses get _1 suffix for Signal protocol. hosted.lid is the same LID namespace: without the suffix it collided
    // with the PN session of the same numeric user, mixing two identities in one ratchet.
    const signalUser = (server === 'lid' || server === 'hosted.lid') ? `${user}_1` : user
    const finalDevice = device || 0

    return new libsignal.ProtocolAddress(signalUser, finalDevice)
}

const jidToSignalSenderKeyName = (group, user) => {
    return new sender_key_name_1.SenderKeyName(group, jidToSignalProtocolAddress(user))
}

function signalStorage({ creds, keys }, lidMapping, sessionSuffix = '', logger, options = {}) {
    // loadSession redirects a PN address to the LID session row when one exists; storeSession must write back to that SAME
    // row.
    const identityPinCache = options.identityPinCache || new Map()
    const rememberIdentityPin = (id, pinned) => {
        if (!identityPinCache.has(id) && identityPinCache.size >= 5000) {
            identityPinCache.delete(identityPinCache.keys().next().value)
        }
        identityPinCache.set(id, pinned)
    }
    const resolvedSessionIds = new Map()
    const MAX_RESOLVED_SESSION_IDS = 5000
    const rememberResolved = (id, actualId) => {
        if (!resolvedSessionIds.has(id) && resolvedSessionIds.size >= MAX_RESOLVED_SESSION_IDS) {
            // evict oldest (Map keeps insertion order); an evicted entry
            // simply re-resolves on next load
            resolvedSessionIds.delete(resolvedSessionIds.keys().next().value)
        }
        resolvedSessionIds.set(id, actualId)
    }
    const resolveSessionId = async (id) => {
        // LID SINGLE SOURCE OF TRUTH: Auto-redirect PN to LID if mapping exists PN signal addresses are plain
        // "<number>.<device>"; LID ones carry the _1 suffix ("<lid>_1.<device>") and must not be re-redirected
        const pnMatch = /^(\d+)\.(\d+)$/.exec(id)
        if (pnMatch) {
            const [, user, device] = pnMatch
            const pnJid = device === '0' ? `${user}@s.whatsapp.net` : `${user}:${device}@s.whatsapp.net`
            const lidForPN = await lidMapping.getLIDForPN(pnJid, { usync: false })
            if (lidForPN?.includes('@lid')) {
                const lidId = jidToSignalProtocolAddress(lidForPN).toString()
                // Check if LID session exists
                const { [lidId]: lidSession } = await keys.get('session', [lidId])
                if (lidSession) {
                    return lidId
                }
            }
        }
        // #3342: the other direction. A mapping can be learned (history sync, usync, a stanza alt) while the session still sits
        // under the PN row; a LID-form load then found nothing and the session looked lost.
        const lidMatch = /^(\d+)_1\.(\d+)$/.exec(id)
        if (lidMatch) {
            const [, user, device] = lidMatch
            const { [`${id}${sessionSuffix}`]: lidSession } = await keys.get('session', [`${id}${sessionSuffix}`])
            if (!lidSession) {
                const pnJid = await lidMapping.getPNForLID(device === '0' ? `${user}@lid` : `${user}:${device}@lid`)
                if (pnJid) {
                    const pnId = jidToSignalProtocolAddress(pnJid).toString()
                    const { [`${pnId}${sessionSuffix}`]: pnSession } = await keys.get('session', [`${pnId}${sessionSuffix}`])
                    if (pnSession) {
                        return pnId
                    }
                }
            }
        }
        return id
    }
    return {
        forgetResolvedSessionId: (id) => {
            resolvedSessionIds.delete(id)
        },
        loadSession: async (id) => {
            let actualId = id
            try {
                actualId = await resolveSessionId(id)
            }
            catch (e) {
                // resolution failure must not look like "no session":
                // fall back to the un-redirected row and say so
                logger?.warn?.({ err: e }, 'session LID resolution failed, using PN row')
            }
            rememberResolved(id, actualId)
            const { [`${actualId}${sessionSuffix}`]: sess } = await keys.get('session', [`${actualId}${sessionSuffix}`])
            if (!sess) {
                return null
            }
            try {
                const record = libsignal.SessionRecord.deserialize(sess)
                // F7: resolution token travels with the record itself.
                try {
                    Object.defineProperty(record, '__mbaileysResolvedSessionId', {
                        value: { forId: id, actualId },
                        enumerable: false,
                        configurable: true
                    })
                } catch { }
                return record
            }
            catch (e) {
                // corrupt session row != absent session: returning null
                // made libsignal build a fresh session over it silently
                throw new Error('Corrupt session record in store', { cause: e })
            }
        },
        // TODO: Replace with libsignal.SessionRecord when type exports are added to libsignal
        storeSession: async (id, session) => {
            const token = session?.__mbaileysResolvedSessionId
            let actualId = token && token.forId === id ? token.actualId : resolvedSessionIds.get(id)
            if (!actualId) {
                // store without a preceding load (e.g. initOutgoing): apply
                // the same canonicalisation loadSession would have
                try {
                    actualId = await resolveSessionId(id)
                } catch {
                    actualId = id
                }
                rememberResolved(id, actualId)
            }
            await keys.set({ session: { [`${actualId}${sessionSuffix}`]: session.serialize() } })
        },
        // F12: TOFU identity pinning. The first identity key seen for an address is stored ('identity-key' rows, base64, no 0x05
        // prefix); a later different key is a change: logged, reported through options.onIdentityChange, and -- only with…
        isTrustedIdentity: async (identifier, identityKey) => {
            try {
                const id = String(identifier).replace(/\.\d+$/, '')
                let key = Buffer.from(identityKey)
                if (key.length === 33 && key[0] === 5) {
                    key = key.subarray(1)
                }
                if (key.length !== 32) {
                    logger?.warn?.({ identifier: id }, 'identity key with unexpected length, not pinning')
                    return !options.strictIdentity
                }
                const encoded = encodeBase64(key)
                // #3693: this device has just sent this identity (or, in an
                // undated context, an answer/offline message carries it)
                seeIdentity(creds, key)
                let pinned = identityPinCache.get(id)
                if (pinned === undefined) {
                    const stored = await keys.get('identity-key', [id])
                    pinned = typeof stored[id] === 'string' ? stored[id] : null
                    rememberIdentityPin(id, pinned)
                }
                if (!pinned) {
                    await keys.set({ 'identity-key': { [id]: encoded } })
                    rememberIdentityPin(id, encoded)
                    return true
                }
                if (pinned === encoded) {
                    return true
                }
                logger?.warn?.({ identifier: id }, 'identity key changed for contact')
                try {
                    options.onIdentityChange?.({ id, previousIdentityKey: pinned, identityKey: encoded })
                } catch { }
                if (options.strictIdentity) {
                    return false
                }
                await keys.set({ 'identity-key': { [id]: encoded } })
                rememberIdentityPin(id, encoded)
                return true
            } catch (err) {
                // a store failure must not silently look like trust in
                // strict mode, nor brick messaging in default mode
                logger?.warn?.({ err }, 'identity pin check failed')
                return !options.strictIdentity
            }
        },
        loadPreKey: async (id) => {
            const keyId = id.toString()
            const { [keyId]: key } = await keys.get('pre-key', [keyId])
            if (key) {
                if (!key.private || !key.public) {
                    throw new Error(`Corrupt pre-key ${keyId} in store: missing private/public`)
                }
                return {
                    privKey: Buffer.from(key.private),
                    pubKey: Buffer.from(key.public)
                }
            }
        },
        removePreKey: (id) => keys.set({ 'pre-key': { [id]: null } }),
        loadSignedPreKey: () => {
            const key = creds.signedPreKey
            return {
                privKey: Buffer.from(key.keyPair.private),
                pubKey: Buffer.from(key.keyPair.public)
            }
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString()
            const { [keyId]: key } = await keys.get('sender-key', [keyId])
            if (key) {
                try {
                    return sender_key_record_1.SenderKeyRecord.deserialize(key)
                }
                catch (e) {
                    // corrupt record != empty record: an empty one would
                    // be stored back over the real chain on next use
                    throw new Error('Corrupt sender key record in store', { cause: e })
                }
            }
            return new sender_key_record_1.SenderKeyRecord()
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString()
            const serialized = JSON.stringify(key.serialize())
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } })
        },
        getOurRegistrationId: () => creds.registrationId,
        getOurIdentity: () => {
            const { signedIdentityKey } = creds
            return {
                privKey: Buffer.from(signedIdentityKey.private),
                pubKey: Buffer.from(Utils_1.generateSignalPubKey(signedIdentityKey.public))
            }
        }
    }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.makeLibSignalRepository = makeLibSignalRepository
// exported for offline identity-pinning tests; not public API
exports.signalStorage = signalStorage
