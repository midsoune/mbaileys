"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WAProto_1 = require("../../WAProto")
const LabelAssociation_1 = require("../Types/LabelAssociation")
const WABinary_1 = require("../WABinary")
const crypto_1 = require("./crypto")
const generics_1 = require("./generics")
const lt_hash_1 = require("./lt-hash")
const messages_media_1 = require("./messages-media")
const group_history_toggle_1 = require("./group-history-toggle")
const { nextTurn } = require("./map-yielding")

const mutationKeys = async (keydata) => {
    const expanded = await crypto_1.hkdf(keydata, 160, { info: 'WhatsApp Mutation Keys' })
    return {
        indexKey: expanded.slice(0, 32),
        valueEncryptionKey: expanded.slice(32, 64),
        valueMacKey: expanded.slice(64, 96),
        snapshotMacKey: expanded.slice(96, 128),
        patchMacKey: expanded.slice(128, 160)
    }
}

const MAX_APP_STATE_SYNC_KEY_VERSIONS = 3
const appStateKeyVersionIds = (keyId) => [keyId, ...Array.from({ length: MAX_APP_STATE_SYNC_KEY_VERSIONS }, (_, i) => `${keyId}.${i + 1}`)]
const appStateKeyBytes = (key) => key ? Buffer.from(key.keyData || key) : null
// WhatsApp can share two different keys under the same app-state sync key id
// (device id + epoch). Keep earlier versions under <id>.1/.2/.3, latest plain.
const storeAppStateSyncKey = async (keyStore, keyId, keyData) => {
    const ids = appStateKeyVersionIds(keyId)
    const existing = await keyStore.get('app-state-sync-key', ids)
    const current = existing?.[keyId]
    const update = { [keyId]: keyData }
    let reused = false
    if (current && !appStateKeyBytes(current).equals(appStateKeyBytes(keyData))) {
        reused = true
        for (let i = MAX_APP_STATE_SYNC_KEY_VERSIONS; i >= 2; i--) {
            if (existing[ids[i - 1]]) update[ids[i]] = existing[ids[i - 1]]
        }
        update[ids[1]] = current
    }
    await keyStore.set({ 'app-state-sync-key': update })
    return reused
}
// The key to encrypt new changes with: the one with the highest epoch, and the lowest device id when two share it
// (WAWebSyncdKeyManagement). Keys the phone sends again on request can be old.
const newestAppStateSyncKeyId = (current, received) => {
    const parse = (keyId) => {
        const bytes = Buffer.from(keyId, 'base64')
        return bytes.length === 6 ? { device: bytes.readUInt16BE(0), epoch: bytes.readUInt32BE(2) } : undefined
    }
    return received.reduce((newest, keyId) => {
        const a = newest ? parse(newest) : undefined
        const b = parse(keyId)
        if (!a || !b) return keyId
        return a.epoch > b.epoch || (a.epoch === b.epoch && a.device < b.device) ? newest : keyId
    }, current)
}

// The chats layer finds out which keys are missing, but only the message layer above it can ask
// the phone (#3289, WAWebSyncdHandleMissingKeys). Keyed by the event emitter of one socket.
const appStateKeyRequesters = new WeakMap()
const registerAppStateKeyRequester = (ev, requester) => {
    appStateKeyRequesters.set(ev, requester)
}
const requestAppStateKeys = (ev, keyIds) => appStateKeyRequesters.get(ev)?.(keyIds)

const getAppStateKeyVersions = async (getAppStateSyncKey, base64Key) => {
    const versions = []
    const seen = new Set()
    for (const id of appStateKeyVersionIds(base64Key)) {
        const keyEnc = await getAppStateSyncKey(id)
        if (!keyEnc) continue
        const bytes = appStateKeyBytes(keyEnc)
        const tag = bytes.toString('base64')
        if (seen.has(tag)) continue
        seen.add(tag)
        versions.push(await mutationKeys(keyEnc.keyData || keyEnc))
    }
    return versions
}

const generateMac = (operation, data, keyId, key) => {
    const getKeyData = () => {
        let r
        switch (operation) {
            case WAProto_1.proto.SyncdMutation.SyncdOperation.SET:
                r = 0x01
                break
            case WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE:
                r = 0x02
                break
        }
        const buff = Buffer.from([r])
        return Buffer.concat([buff, Buffer.from(keyId, 'base64')])
    }
    const keyData = getKeyData()
    const last = Buffer.alloc(8) // 8 bytes
    last.set([keyData.length], last.length - 1)
    const total = Buffer.concat([keyData, data, last])
    const hmac = crypto_1.hmacSign(total, key, 'sha512')
    return hmac.slice(0, 32)
}

const to64BitNetworkOrder = (e) => {
    const buff = Buffer.alloc(8)
    buff.writeUint32BE(e, 4)
    return buff
}

const makeLtHashGenerator = ({ indexValueMap, hash }) => {
    indexValueMap = { ...indexValueMap }
    const addBuffs = []
    const subBuffs = []
    let skippedUnknownRemove = false
    return {
        mix: ({ indexMac, valueMac, operation }) => {
            const indexMacBase64 = Buffer.from(indexMac).toString('base64')
            const prevOp = indexValueMap[indexMacBase64]
            if (operation === WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE) {
                if (!prevOp) {
                    // WA Web/upstream skip the subtract instead of throwing: a REMOVE for an index absent from the snapshot (already
                    // removed, or never set) otherwise wedges resync forever -- resetting re-downloads the same snapshot+patches and throws again, so…
                    skippedUnknownRemove = true
                    return
                }
                // remove from index value mac, since this mutation is erased
                delete indexValueMap[indexMacBase64]
            }
            else {
                addBuffs.push(new Uint8Array(valueMac).buffer)
                // add this index into the history map; copy the 32 bytes (#3405): the valueMac handed in is a slice of the whole
                // encrypted record, and keeping the slice keeps it all
                indexValueMap[indexMacBase64] = { valueMac: Buffer.from(valueMac) }
            }
            if (prevOp) {
                subBuffs.push(new Uint8Array(prevOp.valueMac).buffer)
            }
        },
        finish: async () => {
            const hashArrayBuffer = new Uint8Array(hash).buffer
            const result = await lt_hash_1.LT_HASH_ANTI_TAMPERING.subtractThenAdd(hashArrayBuffer, addBuffs, subBuffs)
            const buffer = Buffer.from(result)
            return {
                hash: buffer,
                indexValueMap,
                skippedUnknownRemove
            }
        }
    }
}

const generateSnapshotMac = (lthash, version, name, key) => {
    const total = Buffer.concat([
        lthash,
        to64BitNetworkOrder(version),
        Buffer.from(name, 'utf-8')
    ])
    return crypto_1.hmacSign(total, key, 'sha256')
}

const generatePatchMac = (snapshotMac, valueMacs, version, type, key) => {
    const total = Buffer.concat([
        snapshotMac,
        ...valueMacs,
        to64BitNetworkOrder(version),
        Buffer.from(type, 'utf-8')
    ])
    return crypto_1.hmacSign(total, key)
}

const newLTHashState = () => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} })

const encodeSyncdPatch = async ({ type, index, syncAction, apiVersion, operation }, myAppStateKeyId, state, getAppStateSyncKey) => {
    const key = !!myAppStateKeyId ? await getAppStateSyncKey(myAppStateKeyId) : undefined
    if (!key) {
        throw new boom_1.Boom(`myAppStateKey ("${myAppStateKeyId}") not present`, { statusCode: 404, data: { isMissingKey: true, missingKeyIds: [myAppStateKeyId] } })
    }
    const encKeyId = Buffer.from(myAppStateKeyId, 'base64')
    state = { ...state, indexValueMap: { ...state.indexValueMap } }
    const indexBuffer = Buffer.from(JSON.stringify(index))
    const dataProto = WAProto_1.proto.SyncActionData.fromObject({
        index: indexBuffer,
        value: syncAction,
        padding: new Uint8Array(0),
        version: apiVersion
    })
    const encoded = WAProto_1.proto.SyncActionData.encode(dataProto).finish()
    const keyValue = await mutationKeys(key.keyData)
    const encValue = crypto_1.aesEncrypt(encoded, keyValue.valueEncryptionKey)
    const valueMac = generateMac(operation, encValue, encKeyId, keyValue.valueMacKey)
    const indexMac = crypto_1.hmacSign(indexBuffer, keyValue.indexKey)
    const generator = makeLtHashGenerator(state)
    generator.mix({ indexMac, valueMac, operation })
    Object.assign(state, await generator.finish())
    state.version += 1
    const snapshotMac = generateSnapshotMac(state.hash, state.version, type, keyValue.snapshotMacKey)
    const patch = {
        patchMac: generatePatchMac(snapshotMac, [valueMac], state.version, type, keyValue.patchMacKey),
        snapshotMac: snapshotMac,
        keyId: { id: encKeyId },
        mutations: [
            {
                operation: operation,
                record: {
                    index: {
                        blob: indexMac
                    },
                    value: {
                        blob: Buffer.concat([encValue, valueMac])
                    },
                    keyId: { id: encKeyId }
                }
            }
        ]
    }
    const base64Index = indexMac.toString('base64')
    if (operation !== WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE) {
        state.indexValueMap[base64Index] = { valueMac }
    }
    return { patch, state }
}

const decodeSyncdMutations = async (msgMutations, initialState, getAppStateSyncKey, onMutation, validateMacs) => {
    const keyCache = new Map()
    const ltGenerator = makeLtHashGenerator(initialState)
    // indexKey used to HMAC sign record.index.blob valueEncryptionKey used to AES-256-CBC encrypt record.value.blob[0:-32]
    // the remaining record.value.blob[0:-32] is the mac, it the HMAC sign of key.keyId + decoded proto data + length of bytes in…
    let mutationCount = 0
    let sliceStartedAt = performance.now()
    for (const msgMutation of msgMutations) {
        // #3495: a long snapshot/patch must not freeze the event loop: yield
        // every 500 mutations, or after a 10 ms slice of work (checked every
        // 50, so slow records yield sooner than the count alone would)
        if (++mutationCount % 500 === 0
            || (mutationCount % 50 === 0 && performance.now() - sliceStartedAt >= 10)) {
            await nextTurn()
            sliceStartedAt = performance.now()
        }
        // if it's a syncdmutation, get the operation property
        // otherwise, if it's only a record -- it'll be a SET mutation
        const operation = 'operation' in msgMutation ? msgMutation.operation : WAProto_1.proto.SyncdMutation.SyncdOperation.SET
        const record = ('record' in msgMutation && !!msgMutation.record) ? msgMutation.record : msgMutation
        const content = Buffer.from(record.value.blob)
        const encContent = content.slice(0, -32)
        const ogValueMac = content.slice(-32)
        const key = await getKey(record.keyId.id, operation, encContent, ogValueMac)
        if (validateMacs) {
            const contentHmac = generateMac(operation, encContent, record.keyId.id, key.valueMacKey)
            if (Buffer.compare(contentHmac, ogValueMac) !== 0) {
                throw new boom_1.Boom('HMAC content verification failed')
            }
        }
        const result = crypto_1.aesDecrypt(encContent, key.valueEncryptionKey)
        let syncAction
        try {
            syncAction = WAProto_1.proto.SyncActionData.decode(result)
        }
        catch {
            // decrypted but not a SyncActionData — skip this record like a decrypt failure, instead of losing every other record in
            // the collection.
            ltGenerator.mix({
                indexMac: record.index.blob,
                valueMac: ogValueMac,
                operation: operation
            })
            continue
        }
        if (validateMacs) {
            const hmac = crypto_1.hmacSign(syncAction.index, key.indexKey)
            if (Buffer.compare(hmac, record.index.blob) !== 0) {
                throw new boom_1.Boom('HMAC index verification failed')
            }
        }
        const indexStr = Buffer.from(syncAction.index).toString()
        // Carry the operation through: without it a REMOVE is dispatched exactly like a SET. Snapshot records have no operation
        // and default to SET above, which is correct: a snapshot lists only what exists.
        onMutation({ syncAction, index: JSON.parse(indexStr), operation })
        ltGenerator.mix({
            indexMac: record.index.blob,
            valueMac: ogValueMac,
            operation: operation
        })
    }
    return await ltGenerator.finish()
    async function getKey(keyId, operation, encContent, ogValueMac) {
        const base64Key = Buffer.from(keyId).toString('base64')
        if (!keyCache.has(base64Key)) keyCache.set(base64Key, await getAppStateKeyVersions(getAppStateSyncKey, base64Key))
        const versions = keyCache.get(base64Key)
        if (!versions.length) {
            throw new boom_1.Boom(`failed to find key "${base64Key}" to decode mutation`, { statusCode: 404, data: { msgMutations, isMissingKey: true, missingKeyIds: [base64Key] } })
        }
        if (versions.length > 1 && encContent) {
            const match = versions.find(v => Buffer.compare(generateMac(operation, encContent, keyId, v.valueMacKey), ogValueMac) === 0)
            if (match) return match
        }
        return versions[0]
    }
}

const decodeSyncdPatch = async (msg, name, initialState, getAppStateSyncKey, onMutation, validateMacs) => {
    if (validateMacs) {
        const base64Key = Buffer.from(msg.keyId.id).toString('base64')
        const versions = await getAppStateKeyVersions(getAppStateSyncKey, base64Key)
        if (!versions.length) {
            throw new boom_1.Boom(`failed to find key "${base64Key}" to decode patch`, { statusCode: 404, data: { msg, isMissingKey: true, missingKeyIds: [base64Key] } })
        }
        const mutationmacs = msg.mutations.map(mutation => mutation.record.value.blob.slice(-32))
        const ok = versions.some(v => Buffer.compare(generatePatchMac(msg.snapshotMac, mutationmacs, generics_1.toNumber(msg.version.version), name, v.patchMacKey), msg.patchMac) === 0)
        if (!ok) {
            throw new boom_1.Boom('Invalid patch mac')
        }
    }
    const result = await decodeSyncdMutations(msg.mutations, initialState, getAppStateSyncKey, onMutation, validateMacs)
    return result
}

const extractSyncdPatches = async (result, options) => {
    const syncNode = WABinary_1.getBinaryNodeChild(result, 'sync')
    const collectionNodes = WABinary_1.getBinaryNodeChildren(syncNode, 'collection')
    const final = {}
    await Promise.all(collectionNodes.map(async (collectionNode) => {
        const patchesNode = WABinary_1.getBinaryNodeChild(collectionNode, 'patches')
        const patches = WABinary_1.getBinaryNodeChildren(patchesNode || collectionNode, 'patch')
        const snapshotNode = WABinary_1.getBinaryNodeChild(collectionNode, 'snapshot')
        const syncds = []
        const name = collectionNode.attrs.name
        const hasMorePatches = collectionNode.attrs.has_more_patches === 'true'
        let snapshot = undefined
        if (snapshotNode && !!snapshotNode.content) {
            if (!Buffer.isBuffer(snapshotNode)) {
                snapshotNode.content = Buffer.from(Object.values(snapshotNode.content))
            }
            const blobRef = WAProto_1.proto.ExternalBlobReference.decode(snapshotNode.content)
            const data = await downloadExternalBlob(blobRef, options)
            snapshot = WAProto_1.proto.SyncdSnapshot.decode(data)
        }
        for (let { content } of patches) {
            if (content) {
                if (!Buffer.isBuffer(content)) {
                    content = Buffer.from(Object.values(content))
                }
                const syncd = WAProto_1.proto.SyncdPatch.decode(content)
                if (!syncd.version) {
                    syncd.version = { version: +collectionNode.attrs.version + 1 }
                }
                syncds.push(syncd)
            }
        }
        final[name] = { patches: syncds, hasMorePatches, snapshot }
    }))
    return final
}

const downloadExternalBlob = async (blob, options) => {
    const stream = await messages_media_1.downloadContentFromMessage(blob, 'md-app-state', { options })
    const bufferArray = []
    for await (const chunk of stream) {
        bufferArray.push(chunk)
    }
    return Buffer.concat(bufferArray)
}

const downloadExternalPatch = async (blob, options) => {
    const buffer = await downloadExternalBlob(blob, options)
    const syncData = WAProto_1.proto.SyncdMutations.decode(buffer)
    return syncData
}

// #3495: from about this many records on, a snapshot takes long enough to hold up timers and other connections
const LONG_SNAPSHOT = 1000
let lastLongSnapshot = Promise.resolve()
// Reads a long snapshot with a turn of the event loop before and after it, and lets the event loop go on before
// each. Accounts that log in together wait for each other here: otherwise their steps would share one turn.
// isActive says whether the result is still wanted; this throws in the next turn if it isn't, so nothing is
// saved or told for a connection that ended (or was replaced) while it waited.
const readLongSnapshot = (read, isActive) => {
    const turn = async () => {
        await nextTurn()
        if (!isActive()) {
            // 428 = DisconnectReason.connectionClosed
            throw new boom_1.Boom('Connection Closed', { statusCode: 428 })
        }
    }
    const result = lastLongSnapshot.then(async () => {
        await turn()
        const decoded = await read()
        await turn()
        return decoded
    })
    lastLongSnapshot = result.catch(() => {})
    return result
}

const decodeSyncdSnapshot = async (name, snapshot, getAppStateSyncKey, minimumVersionNumber, validateMacs = true, logger, isActive = () => true) => {
    if ((snapshot.records?.length ?? 0) >= LONG_SNAPSHOT) {
        return readLongSnapshot(
            () => decodeSyncdSnapshotNow(name, snapshot, getAppStateSyncKey, minimumVersionNumber, validateMacs, logger),
            isActive
        )
    }
    return decodeSyncdSnapshotNow(name, snapshot, getAppStateSyncKey, minimumVersionNumber, validateMacs, logger)
}

const decodeSyncdSnapshotNow = async (name, snapshot, getAppStateSyncKey, minimumVersionNumber, validateMacs = true, logger) => {
    const newState = newLTHashState()
    newState.version = generics_1.toNumber(snapshot.version.version)
    const mutationMap = {}
    const areMutationsRequired = typeof minimumVersionNumber === 'undefined'
        || newState.version > minimumVersionNumber
    const { hash, indexValueMap } = await decodeSyncdMutations(snapshot.records, newState, getAppStateSyncKey, areMutationsRequired
        ? (mutation) => {
            const index = mutation.syncAction.index?.toString()
            mutationMap[index] = mutation
        }
        : () => { }, validateMacs)
    newState.hash = hash
    newState.indexValueMap = indexValueMap
    if (validateMacs) {
        const base64Key = Buffer.from(snapshot.keyId.id).toString('base64')
        const versions = await getAppStateKeyVersions(getAppStateSyncKey, base64Key)
        if (!versions.length) {
            throw new boom_1.Boom(`failed to find key "${base64Key}" to decode mutation`, { statusCode: 404, data: { isMissingKey: true, missingKeyIds: [base64Key] } })
        }
        const ok = versions.some(v => Buffer.compare(snapshot.mac, generateSnapshotMac(newState.hash, newState.version, name, v.snapshotMacKey)) === 0)
        if (!ok) {
            // F11: per-record MACs above already authenticated every record and reject on failure.
            logger?.warn({ collection: name, version: newState.version }, 'app-state snapshot LTHash mismatch (records MAC-verified, set may be incomplete)')
        }
    }
    return {
        state: newState,
        mutationMap
    }
}

const decodePatches = async (name, syncds, initial, getAppStateSyncKey, options, minimumVersionNumber, logger, validateMacs = true) => {
    const newState = {
        ...initial,
        indexValueMap: { ...initial.indexValueMap }
    }
    const mutationMap = {}
    for (const syncd of syncds) {
        const { version, keyId, snapshotMac } = syncd
        if (syncd.externalMutations) {
            logger?.trace({ name, version }, 'downloading external patch')
            const ref = await downloadExternalPatch(syncd.externalMutations, options)
            logger?.debug({ name, version, mutations: ref.mutations.length }, 'downloaded external patch')
            syncd.mutations?.push(...ref.mutations)
        }
        const patchVersion = generics_1.toNumber(version.version)
        newState.version = patchVersion
        const shouldMutate = typeof minimumVersionNumber === 'undefined' || patchVersion > minimumVersionNumber
        const decodeResult = await decodeSyncdPatch(syncd, name, newState, getAppStateSyncKey, shouldMutate
            ? mutation => {
                var _a
                const index = mutation.syncAction.index?.toString()
                mutationMap[index] = mutation
            }
            : (() => { }), validateMacs)
        newState.hash = decodeResult.hash
        newState.indexValueMap = decodeResult.indexValueMap
        // A skipped unknown REMOVE (prev op absent from the snapshot) must not wedge resync: resetting re-downloads the same
        // snapshot+patches and fails again, local version never reaches the server and every write 409s.
        if (validateMacs) {
            const base64Key = Buffer.from(keyId.id).toString('base64')
            const versions = await getAppStateKeyVersions(getAppStateSyncKey, base64Key)
            if (!versions.length) {
                throw new boom_1.Boom(`failed to find key "${base64Key}" to decode mutation`, { statusCode: 404, data: { isMissingKey: true, missingKeyIds: [base64Key] } })
            }
            const ok = versions.some(v => Buffer.compare(snapshotMac, generateSnapshotMac(newState.hash, newState.version, name, v.snapshotMacKey)) === 0)
            if (!ok) {
                logger?.warn({ collection: name, version: newState.version }, 'app-state patch LTHash mismatch (patch/record MACs verified, state may be incomplete)')
            }
        }
        // clear memory used up by the mutations
        syncd.mutations = []
    }
    return { state: newState, mutationMap }
}

// WAWebSyncdUtils.extractParticipantForSync: the sender of someone else's message in a group.
const getSyncParticipant = (jid, key) => {
    const isUserChat = WABinary_1.isPnUser(jid) || WABinary_1.isLidUser(jid) || WABinary_1.isHostedPnUser(jid) || WABinary_1.isHostedLidUser(jid)
    return (!isUserChat && !key.fromMe && WABinary_1.jidNormalizedUser(key.participant || undefined)) || '0'
}

const chatModificationToAppPatch = (mod, jid) => {
    const OP = WAProto_1.proto.SyncdMutation.SyncdOperation
    const getMessageRange = (lastMessages) => {
        let messageRange
        if (Array.isArray(lastMessages)) {
            const lastMsg = lastMessages[lastMessages.length - 1]
            messageRange = {
                lastMessageTimestamp: lastMsg?.messageTimestamp,
                messages: lastMessages?.length ? lastMessages.map(m => {
                    if (!((m.key?.id) || (m.key?.remoteJid))) {
                        throw new boom_1.Boom('Incomplete key', { statusCode: 400, data: m })
                    }
                    if (WABinary_1.isJidGroup(m.key.remoteJid) && !m.key.fromMe && !m.key.participant) {
                        throw new boom_1.Boom('Expected not from me message to have participant', { statusCode: 400, data: m })
                    }
                    if (!m.messageTimestamp || !generics_1.toNumber(m.messageTimestamp)) {
                        throw new boom_1.Boom('Missing timestamp in last message list', { statusCode: 400, data: m })
                    }
                    if (m.key.participant) {
                        m.key.participant = WABinary_1.jidNormalizedUser(m.key.participant)
                    }
                    return m
                }) : undefined
            }
        }
        else {
            messageRange = lastMessages
        }
        return messageRange
    }
    let patch
    if ('mute' in mod) {
        patch = {
            syncAction: {
                muteAction: {
                    muted: !!mod.mute,
                    muteEndTimestamp: mod.mute || undefined
                }
            },
            index: ['mute', jid],
            type: 'regular_high',
            apiVersion: 2,
            operation: OP.SET
        }
    }
    else if ('archive' in mod) {
        patch = {
            syncAction: {
                archiveChatAction: {
                    archived: !!mod.archive,
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['archive', jid],
            type: 'regular_low',
            apiVersion: 3,
            operation: OP.SET
        }
    }
    else if ('markRead' in mod) {
        patch = {
            syncAction: {
                markChatAsReadAction: {
                    read: mod.markRead,
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['markChatAsRead', jid],
            type: 'regular_low',
            apiVersion: 3,
            operation: OP.SET
        }
    }
    else if ('deleteForMe' in mod) {
        const { timestamp, key, deleteMedia } = mod.deleteForMe
        patch = {
            syncAction: {
                deleteMessageForMeAction: {
                    deleteMedia,
                    messageTimestamp: timestamp
                }
            },
            index: ['deleteMessageForMe', jid, key.id, key.fromMe ? '1' : '0', getSyncParticipant(jid, key)],
            type: 'regular_high',
            apiVersion: 3,
            operation: OP.SET
        }
    }
    else if ('clear' in mod) {
        patch = {
            syncAction: {
                clearChatAction: {
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            // WAWebClearChatSync: index is ['clearChat', jid, deleteStarred ? '1' : '0', deleteMedia ? '1' : '0']
            index: ['clearChat', jid, mod.keepStarred ? '0' : '1', '0'],
            type: 'regular_high',
            apiVersion: 6,
            operation: OP.SET
        }
    }
    else if ('pin' in mod) {
        patch = {
            syncAction: {
                pinAction: {
                    pinned: !!mod.pin
                }
            },
            index: ['pin_v1', jid],
            type: 'regular_low',
            apiVersion: 5,
            operation: OP.SET
        }
    }
    else if ('contact' in mod) {
        patch = {
            syncAction: {
                contactAction: mod?.contact || {}
            },
            index: ['contact', jid],
            type: 'critical_unblock_low',
            apiVersion: 2,
            operation: mod.contact ? OP.SET : OP.REMOVE
        }
    }
    else if ('disableLinkPreviews' in mod) {
        patch = {
            syncAction: {
                privacySettingDisableLinkPreviewsAction: mod.disableLinkPreviews || {}
            },
            index: ['setting_disableLinkPreviews'],
            type: 'regular',
            apiVersion: 8,
            operation: OP.SET
        }
    }
    else if ('star' in mod) {
        const key = mod.star.messages[0]
        patch = {
            syncAction: {
                starAction: {
                    starred: !!mod.star.star
                }
            },
            index: ['star', jid, key.id, key.fromMe ? '1' : '0', getSyncParticipant(jid, key)],
            // WAWebStarMessageSync uses CollectionName.RegularHigh
            type: 'regular_high',
            apiVersion: 2,
            operation: OP.SET
        }
    }
    else if ('delete' in mod) {
        patch = {
            syncAction: {
                deleteChatAction: {
                    messageRange: getMessageRange(mod.lastMessages),
                }
            },
            index: ['deleteChat', jid, '1'],
            type: 'regular_high',
            apiVersion: 6,
            operation: OP.SET
        }
    }
    else if ('pushNameSetting' in mod) {
        patch = {
            syncAction: {
                pushNameSetting: {
                    name: mod.pushNameSetting
                }
            },
            index: ['setting_pushName'],
            type: 'critical_block',
            apiVersion: 1,
            operation: OP.SET,
        }
    }
    else if ('quickReply' in mod) {
        patch = {
            syncAction: {
                quickReplyAction: {
                    count: mod.quickReply.count || 0,
                    deleted: mod.quickReply.deleted || false,
                    keywords: mod.quickReply.keywords || [],
                    associatedLabelIds: mod.quickReply.associatedLabelIds || [],
                    message: mod.quickReply.message || '',
                    shortcut: mod.quickReply.shortcut || ''
                }
            },
            index: ['quick_reply', mod.quickReply.timestamp || String(Math.floor(Date.now() / 1000))],
            type: 'regular',
            apiVersion: 2,
            operation: OP.SET
        }
    }
    else if ('addLabel' in mod) {
        patch = {
            syncAction: {
                labelEditAction: {
                    name: mod.addLabel.name,
                    color: mod.addLabel.color,
                    predefinedId: mod.addLabel.predefinedId,
                    deleted: mod.addLabel.deleted
                }
            },
            index: ['label_edit', mod.addLabel.id],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET,
        }
    }
    else if ('addChatLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: true,
                }
            },
            index: [LabelAssociation_1.LabelAssociationType.Chat, mod.addChatLabel.labelId, jid],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET,
        }
    }
    else if ('removeChatLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: false,
                }
            },
            index: [LabelAssociation_1.LabelAssociationType.Chat, mod.removeChatLabel.labelId, jid],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET,
        }
    }
    else if ('addMessageLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: true,
                }
            },
            index: [
                LabelAssociation_1.LabelAssociationType.Message,
                mod.addMessageLabel.labelId,
                jid,
                mod.addMessageLabel.messageId,
                '0',
                '0'
            ],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET,
        }
    }
    else if ('removeMessageLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: false,
                }
            },
            index: [
                LabelAssociation_1.LabelAssociationType.Message,
                mod.removeMessageLabel.labelId,
                jid,
                mod.removeMessageLabel.messageId,
                '0',
                '0'
            ],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET,
        }
    }
    else if ('groupHistoryToggle' in mod) {
        // WAWebGroupHistoryToggleSync.getGroupHistoryToggleMutation
        const syncAction = {
            groupHistoryToggleAction: {
                groupHistoryToggleMode: mod.groupHistoryToggle ? group_history_toggle_1.GroupHistoryToggleMode.ON : group_history_toggle_1.GroupHistoryToggleMode.OFF
            }
        }
        patch = {
            syncAction,
            index: [group_history_toggle_1.GROUP_HISTORY_TOGGLE_ACTION, jid],
            type: 'regular_low',
            apiVersion: 1,
            operation: OP.SET
        }
    }
    else if ('statusPrivacy' in mod) {
        // Close Friends / custom status lists. Captured from the phone 2026-12-17: collection regular_high, index
        // ["status_privacy"], apiVersion 7, operation SET, mode CUSTOM_LIST with customLists [{ listId: 'close_friends', name, emoji, isSelected,…
        const sp = mod.statusPrivacy || {}
        const normJids = (list) => [...new Set((list || [])
            .map(j => WABinary_1.jidNormalizedUser(j))
            .filter(Boolean))]
        patch = {
            syncAction: {
                statusPrivacy: {
                    mode: sp.mode,
                    userJid: normJids(sp.userJid),
                    customLists: (sp.customLists || []).map(list => ({
                        listId: list.listId,
                        name: list.name,
                        emoji: list.emoji,
                        isSelected: !!list.isSelected,
                        userJid: normJids(list.userJid)
                    })),
                    modes: sp.modes || (sp.mode ? [sp.mode] : [])
                }
            },
            index: ['status_privacy'],
            type: 'regular_high',
            apiVersion: 7,
            operation: OP.SET
        }
    }
    // Builders below use index/collection/apiVersion captured from a
    // live phone snapshot (2026-12-17), not guesses.
    else if ('favorites' in mod) {
        patch = {
            syncAction: { favoritesAction: { favorites: (mod.favorites || []).map(id => ({ id: WABinary_1.jidNormalizedUser(id) || id })) } },
            index: ['favorites'], type: 'regular_high', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('statusMute' in mod) {
        patch = {
            syncAction: { userStatusMuteAction: { muted: !!mod.statusMute } },
            index: ['userStatusMute', jid], type: 'regular_high', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('lock' in mod) {
        patch = {
            syncAction: { lockChatAction: { locked: !!mod.lock } },
            index: ['lock', jid], type: 'regular_low', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('hideLockedChats' in mod) {
        patch = {
            syncAction: { chatLockSettings: { hideLockedChats: !!mod.hideLockedChats } },
            index: ['setting_chatLock'], type: 'regular_low', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('timeFormat24h' in mod) {
        patch = {
            syncAction: { timeFormatAction: { isTwentyFourHourFormatEnabled: !!mod.timeFormat24h } },
            index: ['time_format'], type: 'regular_low', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('locale' in mod) {
        patch = {
            syncAction: { localeSetting: { locale: mod.locale } },
            index: ['setting_locale'], type: 'critical_block', apiVersion: 3, operation: OP.SET
        }
    }
    else if ('privateProcessing' in mod) {
        patch = {
            syncAction: { privateProcessingSettingAction: { privateProcessingStatus: mod.privateProcessing ? 1 : 2 } },
            index: ['private_processing_setting'], type: 'regular_high', apiVersion: 7, operation: OP.SET
        }
    }
    else if ('note' in mod) {
        // Chat note (WhatsApp Business notes). Schema from WAWebNoteSync (wa-spec/whatsapp-rust): collection regular_low,
        // apiVersion 7, index ["note_edit", id] where id is the note id (the phone uses the creation timestamp in ms, like quick_reply).
        const note = mod.note || {}
        const createdAt = note.createdAt || Date.now()
        patch = {
            syncAction: {
                noteEditAction: {
                    type: 1, // UNSTRUCTURED
                    chatJid: WABinary_1.jidNormalizedUser(jid) || jid,
                    createdAt,
                    deleted: !!note.deleted,
                    unstructuredContent: note.text ?? note.unstructuredContent ?? ''
                }
            },
            index: ['note_edit', String(note.id || createdAt)],
            type: 'regular_low',
            apiVersion: 7,
            operation: OP.SET
        }
    }
    else if ('aiThreadPin' in mod) {
        patch = { syncAction: { threadPinAction: { pinned: !!mod.aiThreadPin } }, index: ['thread_pin', jid], type: 'regular_low', apiVersion: 7, operation: OP.SET }
    }
    else if ('aiThreadRename' in mod) {
        patch = { syncAction: { aiThreadRenameAction: { newTitle: String(mod.aiThreadRename) } }, index: ['ai_thread_rename', jid], type: 'regular_low', apiVersion: 7, operation: OP.SET }
    }
    else if ('usernameChatStartMode' in mod) {
        patch = {
            syncAction: { usernameChatStartMode: { chatStartMode: mod.usernameChatStartMode === 'PN' ? 2 : 1 } },
            index: ['usernameChatStartMode'], type: 'regular', apiVersion: 7, operation: OP.SET
        }
    }
    else {
        throw new boom_1.Boom('not supported')
    }
    patch.syncAction.timestamp = Date.now()
    return patch
}

// 7.3.1 (GHSA-pp2h-42hr-fw78): secret-bearing sync actions must never be
// logged or emitted in plain form.
const sanitizeSyncActionValue = (value) => {
    if (!value) return value
    const hasSecret =
        !!value.sharedDeviceSecretAction?.secret ||
        !!value.hatchCvmSecretAction?.secret ||
        !!value.wasaRootSecretAction?.secrets?.some(entry => entry.rootSecret) ||
        !!value.nctSaltSyncAction?.salt ||
        !!value.chatLockSettings?.secretCode
    if (!hasSecret) return value
    const redacted = { ...value }
    for (const field of ['sharedDeviceSecretAction', 'hatchCvmSecretAction']) {
        if (value[field]) redacted[field] = { ...value[field], secret: value[field].secret ? '[redacted]' : undefined }
    }
    if (value.wasaRootSecretAction) {
        redacted.wasaRootSecretAction = {
            ...value.wasaRootSecretAction,
            secrets: value.wasaRootSecretAction.secrets?.map(entry => ({
                ...entry,
                rootSecret: entry.rootSecret ? '[redacted]' : undefined
            }))
        }
    }
    if (value.nctSaltSyncAction) {
        redacted.nctSaltSyncAction = { ...value.nctSaltSyncAction, salt: value.nctSaltSyncAction.salt ? '[redacted]' : undefined }
    }
    if (value.chatLockSettings?.secretCode) {
        redacted.chatLockSettings = { ...value.chatLockSettings, secretCode: '[redacted]' }
    }
    return redacted
}
const sanitizeSyncActionForLog = (syncAction) => {
    const value = syncAction.syncAction?.value
    const redacted = sanitizeSyncActionValue(value)
    return redacted === value ? syncAction : { ...syncAction, syncAction: { ...syncAction.syncAction, value: redacted } }
}

const processSyncAction = (syncAction, ev, me, initialSyncOpts, logger) => {
    const isInitialSync = !!initialSyncOpts
    const accountSettings = initialSyncOpts?.accountSettings
    const loggableSyncAction = sanitizeSyncActionForLog(syncAction)
    logger?.trace({ syncAction: loggableSyncAction, initialSync: !!initialSyncOpts }, 'processing sync action')
    const { syncAction: { value: action }, index: [type, id, msgId, fromMe] } = syncAction
    // Generic event for EVERY app-state mutation, handled or not, so nothing the phone syncs is silently lost. Structured
    // branches below still fire their specific events on top of this.
    ev.emit('appStateAction', {
        type,
        index: syncAction.index,
        operation: syncAction.operation === WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE ? 'REMOVE' : 'SET',
        apiVersion: syncAction.syncAction.version,
        timestamp: action?.timestamp ? generics_1.toNumber(action.timestamp) : undefined,
        isInitialSync,
        action: sanitizeSyncActionValue(action) || {}
    })
    // WAWebLabelSublistSync removes membership by index, without a value.
    if (type === 'label_sublist') {
        const predefinedId = Number(id)
        const chatId = syncAction.index[2]
        if (typeof id === 'string' && id.trim() && Number.isSafeInteger(predefinedId) && chatId) {
            const subListId = action?.labelSublistAction?.subListId
            if (syncAction.operation === WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE) {
                ev.emit('labels.sublist', { type: 'remove', predefinedId, chatId })
            } else if (typeof subListId === 'number') {
                ev.emit('labels.sublist', { type: 'set', predefinedId, chatId, subListId })
            }
        }
        return
    }
    // A REMOVE retracts the mutation at this index. whatsmeow only dispatches contact removals and ignores every other
    // REMOVE, so the retracted action must not be applied again here (and must not emit the fork's settings.update either).
    if (syncAction.operation === WAProto_1.proto.SyncdMutation.SyncdOperation.REMOVE) {
        if (type === 'contact' && id) {
            ev.emit('contacts.update', [{ id, name: undefined, notify: undefined }])
        }
        else if (type === 'lid_contact' && id) {
            ev.emit('contacts.update', [{ id, name: undefined }])
        }
        else if (type === LabelAssociation_1.LabelAssociationType.Chat || type === LabelAssociation_1.LabelAssociationType.Message) {
            ev.emit('labels.association', {
                type: 'remove',
                association: type === LabelAssociation_1.LabelAssociationType.Chat
                    ? {
                        type: LabelAssociation_1.LabelAssociationType.Chat,
                        chatId: syncAction.index[2],
                        labelId: syncAction.index[1]
                    }
                    : {
                        type: LabelAssociation_1.LabelAssociationType.Message,
                        chatId: syncAction.index[2],
                        messageId: syncAction.index[3],
                        labelId: syncAction.index[1]
                    }
            })
        }
        return
    }
    // emit for EVERY sync action so any setting change is visible (the settingUpdateAction proto field does not exist, so
    // the dedicated branch below can never fire on its own) Reading status lists (#3365): they arrive here through…
    const structuredStatusPrivacy = action?.statusPrivacy ? (() => {
        const sp = action.statusPrivacy
        const modeName = (m) => typeof m === 'number'
            ? ['ALLOW_LIST', 'DENY_LIST', 'CONTACTS', 'CLOSE_FRIENDS', 'CUSTOM_LIST'][m] ?? m
            : m
        return {
            mode: modeName(sp.mode),
            userJid: sp.userJid || [],
            modes: (sp.modes || []).map(modeName),
            customLists: (sp.customLists || []).map(list => ({
                listId: list.listId,
                name: list.name,
                emoji: list.emoji,
                isSelected: !!list.isSelected,
                userJid: list.userJid || []
            }))
        }
    })() : undefined
    ev.emit('settings.update', {
        type,
        id,
        action: sanitizeSyncActionValue(action) || {},
        ...(structuredStatusPrivacy ? { statusPrivacy: structuredStatusPrivacy } : {})
    })
    if (action?.statusPrivacy) {
        // Structured Close Friends / custom-list reading. Captured shape: { mode: 'CUSTOM_LIST', customLists: [{ listId:
        // 'close_friends', name, emoji, isSelected, userJid: [...] }], modes: [...] }
        ev.emit('status.privacy', structuredStatusPrivacy)
    }
    if (type === 'external_web_beta') {
        // WA Web beta opt-in: no structured handling, generic events above already fired; ignore safely.
    }
    else if (action?.muteAction) {
        ev.emit('chats.update', [
            {
                id,
                muteEndTime: action.muteAction?.muted
                    ? generics_1.toNumber(action.muteAction.muteEndTimestamp)
                    : null,
                conditional: getChatUpdateConditional(id, undefined)
            }
        ])
    }
    else if (action?.nctSaltSyncAction) {
        const salt = action.nctSaltSyncAction.salt
        logger?.info({ hasSalt: !!salt?.length }, 'nctSaltSyncAction received from app-state sync')
        ev.emit('creds.update', { nctSalt: salt?.length ? new Uint8Array(salt) : undefined })
    }
    else if (action?.archiveChatAction || type === 'archive' || type === 'unarchive') {
        // okay so we've to do some annoying computation here when we're initially syncing the app state there are a few cases we
        // need to handle 1. if the account unarchiveChats setting is true a.
        const archiveAction = action?.archiveChatAction
        const isArchived = archiveAction
            ? archiveAction.archived
            : type === 'archive'
        // // basically we don't need to fire an "archive" update if the chat is being marked unarchvied // this only applies for
        // the initial sync if(isInitialSync && !isArchived) { isArchived = false }
        const msgRange = !accountSettings?.unarchiveChats ? undefined : archiveAction?.messageRange
        // logger?.debug({ chat: id, syncAction }, 'message range archive')
        ev.emit('chats.update', [{
            id,
            archived: isArchived,
            ...(isArchived ? { pinned: null } : {}),
            conditional: getChatUpdateConditional(id, msgRange)
        }])
    }
    else if (action?.markChatAsReadAction) {
        const markReadAction = action.markChatAsReadAction
        // basically we don't need to fire an "read" update if the chat is being marked as read because the chat is read by
        // default this only applies for the initial sync
        const isNullUpdate = isInitialSync && markReadAction.read
        ev.emit('chats.update', [{
            id,
            unreadCount: isNullUpdate ? null : !!markReadAction?.read ? 0 : -1,
            conditional: getChatUpdateConditional(id, markReadAction?.messageRange)
        }])
    }
    else if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
        ev.emit('messages.delete', {
            keys: [
                {
                    remoteJid: id,
                    id: msgId,
                    fromMe: fromMe === '1'
                }
            ]
        })
    }
    else if (action?.contactAction) {
        ev.emit('contacts.upsert', [{
            id,
            name: action.contactAction.fullName,
            lid: action.contactAction.lidJid || undefined,
            phoneNumber: action.contactAction.pnJid || undefined
        }])
    }
    else if (action?.pushNameSetting) {
        const name = action?.pushNameSetting?.name
        if (name && me?.name !== name) {
            ev.emit('creds.update', { me: { ...me, name } })
        }
    }
    else if (action?.pinAction) {
        ev.emit('chats.update', [{
            id,
            pinned: action.pinAction?.pinned ? generics_1.toNumber(action.timestamp) : null,
            ...(action.pinAction?.pinned ? { archived: false } : {}),
            conditional: getChatUpdateConditional(id, undefined)
        }])
    }
    else if (action?.unarchiveChatsSetting) {
        const unarchiveChats = !!action.unarchiveChatsSetting.unarchiveChats
        ev.emit('creds.update', { accountSettings: { unarchiveChats } })
        logger?.info(`archive setting updated => '${action.unarchiveChatsSetting.unarchiveChats}'`)
        if (accountSettings) {
            accountSettings.unarchiveChats = unarchiveChats
        }
    }
    else if (action?.starAction || type === 'star') {
        let starred = action?.starAction?.starred
        if (typeof starred !== 'boolean') {
            starred = syncAction.index[syncAction.index.length - 1] === '1'
        }
        ev.emit('messages.update', [
            {
                key: { remoteJid: id, id: msgId, fromMe: fromMe === '1' },
                update: { starred }
            }
        ])
    }
    else if (action?.deleteChatAction || type === 'deleteChat') {
        if (!isInitialSync) {
            ev.emit('chats.delete', [id])
        }
    }
    else if (action?.clearChatAction || type === 'clearChat') {
        // #3291 WAWebClearChatSync: index is ['clearChat', jid, deleteStarred, '0']
        // and a clear without a message range is malformed
        const messageRange = action?.clearChatAction?.messageRange
        if (!id || !messageRange) {
            logger?.debug({ id }, 'ignoring malformed chat clear')
        }
        else if (!isInitialSync) {
            ev.emit('chats.clear', { id, keepStarred: msgId !== '1', messageRange })
        }
    }
    else if (action?.labelEditAction) {
        // #3237: pass on the list type, state and order when WhatsApp sends them; unset proto fields decode as null and stay
        // undefined, while a real false/0 is kept
        const { name, color, deleted, predefinedId, type: listType, isActive, isImmutable, orderIndex } = action.labelEditAction
        ev.emit('labels.edit', {
            id,
            name: name,
            color: color,
            deleted: deleted,
            predefinedId: predefinedId ? String(predefinedId) : undefined,
            type: listType ?? undefined,
            isActive: isActive ?? undefined,
            isImmutable: isImmutable ?? undefined,
            orderIndex: orderIndex ?? undefined
        })
    }
    else if (action?.labelAssociationAction) {
        ev.emit('labels.association', {
            type: action.labelAssociationAction.labeled
                ? 'add'
                : 'remove',
            association: type === LabelAssociation_1.LabelAssociationType.Chat
                ? {
                    type: LabelAssociation_1.LabelAssociationType.Chat,
                    chatId: syncAction.index[2],
                    labelId: syncAction.index[1]
                }
                : {
                    type: LabelAssociation_1.LabelAssociationType.Message,
                    chatId: syncAction.index[2],
                    messageId: syncAction.index[3],
                    labelId: syncAction.index[1]
                }
        })
    }
    else if (type === group_history_toggle_1.GROUP_HISTORY_TOGGLE_ACTION) {
        // WAWebGroupHistoryToggleSync: only set mutations with an ON/OFF mode on a group are applied
        const toggleValue = action
        const mode = toggleValue?.groupHistoryToggleAction?.groupHistoryToggleMode
        if (id && WABinary_1.isJidGroup(id) && (mode === group_history_toggle_1.GroupHistoryToggleMode.ON || mode === group_history_toggle_1.GroupHistoryToggleMode.OFF)) {
            ev.emit('chats.update', [
                {
                    id,
                    groupHistoryToggle: mode === group_history_toggle_1.GroupHistoryToggleMode.ON,
                    conditional: getChatUpdateConditional(id, undefined)
                }
            ])
        }
        else {
            logger?.debug({ id, mode }, 'ignoring malformed group history toggle')
        }
    }
    else if (action?.lockChatAction || action?.chatLockSettingsAction) {
        ev.emit('chats.update', [
            {
                id,
                locked: !!(action.lockChatAction || action.chatLockSettingsAction).locked
            }
        ])
    }
    else if (action?.chatLockSettings) {
        // #3291 WAWebChatLockSettingsSync: only whether a secret code is set,
        // never the code itself (a hash and its salt)
        const { hideLockedChats, secretCode } = action.chatLockSettings
        if (typeof hideLockedChats === 'boolean') {
            ev.emit('chats.lock-settings', { hideLockedChats, hasSecretCode: !!secretCode })
            // fork shape kept for existing consumers
            ev.emit('settings.update', {
                type,
                id,
                action: { chatLockSettings: { hideLockedChats } }
            })
        }
        else {
            logger?.debug('ignoring malformed chat lock settings')
        }
    }
    else if (action?.userStatusMuteAction) {
        const muted = !!action.userStatusMuteAction.muted
        ev.emit('status.mute', { id, muted })
        // #3394 name for the same change
        ev.emit('status-mute.update', { id, muted })
    }
    else if (type === 'quick_reply') {
        // #3399: quick reply edits/deletions by id (index[1] is the id to pass back as timestamp when editing/removing). REMOVE
        // mutations returned earlier, so a retracted action never emits here.
        const reply = action?.quickReplyAction
        if (id && reply && (reply.deleted || (reply.shortcut && reply.message))) {
            ev.emit('quick-replies.update', { id, deleted: !!reply.deleted, action: reply })
        }
    }
    else if (action?.favoritesAction) {
        // #3291 WAWebFavoritesSync: every change carries the whole list, in order.
        // `favorites` is the fork's older name for the same list, kept as an alias.
        const ids = (action.favoritesAction.favorites || []).map(f => f.id).filter(Boolean)
        ev.emit('favorites.update', { ids, favorites: ids })
    }
    else if (action?.labelReorderingAction) {
        const sortedLabelIds = action.labelReorderingAction.sortedLabelIds
        if (sortedLabelIds?.length) ev.emit('labels.reorder', { sortedLabelIds: [...sortedLabelIds] })
    }
    else if (action?.noteEditAction) {
        const note = action.noteEditAction
        if (note.deleted) {
            ev.emit('chat-notes.update', { id: syncAction.index[1], deleted: true })
        } else if (note.chatJid && (WABinary_1.isLidUser(note.chatJid) || WABinary_1.isPnUser(note.chatJid))) {
            ev.emit('chat-notes.update', {
                id: syncAction.index[1],
                deleted: false,
                type: note.type === 1 ? 'unstructured' : 'structured',
                chatJid: note.chatJid,
                content: note.unstructuredContent ?? '',
                createdAt: note.createdAt != null ? generics_1.toNumber(note.createdAt) : undefined,
                modifiedAt: action.timestamp != null ? generics_1.toNumber(action.timestamp) : undefined
            })
        }
        ev.emit('chats.update', [{
            id: note.chatJid || id,
            // index[1] is the note id, not the chat JID
            noteId: syncAction.index[1],
            note: (note.deleted || !note.unstructuredContent) ? null : note.unstructuredContent,
            noteCreatedAt: note.createdAt ? generics_1.toNumber(note.createdAt) : undefined
        }])
    }
    else if (action?.recentEmojiWeightsAction) {
        ev.emit('emoji.recent', { weights: action.recentEmojiWeightsAction.weights || [] })
    }
    else if (action?.stickerAction || action?.removeRecentStickerAction) {
        if (type === 'favoriteSticker' && id && typeof action.stickerAction?.isFavorite === 'boolean') {
            ev.emit('stickers.favorite', { fileSha256: id, isFavorite: action.stickerAction.isFavorite, sticker: action.stickerAction })
        }
        if (type === 'removeRecentSticker' && id) {
            const ts = action.removeRecentStickerAction?.lastStickerSentTs
            ev.emit('stickers.remove-recent', { fileSha256: id, lastStickerSentTs: ts != null ? generics_1.toNumber(ts) : undefined })
        }
        ev.emit('stickers.update', {
            id,
            sticker: action.stickerAction || null,
            removed: !!action.removeRecentStickerAction
        })
    }
    else if (action?.callLogAction || action?.deleteIndividualCallLog) {
        if (type === 'call_log' && action.callLogAction?.callLogRecord) {
            ev.emit('call-log.sync', { record: action.callLogAction.callLogRecord })
        }
        ev.emit('call-log.update', {
            id,
            record: action.callLogAction?.callLogRecord || null,
            deleted: action.deleteIndividualCallLog || null
        })
    }
    else if (action?.lidContactAction || action?.outContactAction) {
        const c = action.lidContactAction || action.outContactAction
        ev.emit('contacts.upsert', [{
            id,
            name: c.fullName || c.firstName || undefined,
            username: c.username || undefined
        }])
    }
    else if (action?.threadPinAction || action?.aiThreadRenameAction) {
        ev.emit('chats.update', [{
            id,
            ...(action.threadPinAction ? { pinned: action.threadPinAction.pinned ? generics_1.toNumber(action.timestamp) : null } : {}),
            ...(action.aiThreadRenameAction ? { name: action.aiThreadRenameAction.newTitle } : {})
        }])
    }
    else if (action?.settingUpdateAction) {
        ev.emit('settings.update', {
            [type]: action.settingUpdateAction.value
        })
    }
    else if (
        action?.sharedDeviceSecretAction ||
        action?.hatchCvmSecretAction ||
        action?.wasaRootSecretAction ||
        action?.nctSaltSyncAction
    ) {
        // internal device/account secrets: never emitted plain or dumped as unprocessable
    }
    else {
        logger?.debug({ syncAction: loggableSyncAction, id }, 'unprocessable update')
    }
    // The condition for a change from the first sync. It can wait for its chat as long as the socket lives, one for every
    // chat with a setting, so it keeps the time from the message range and not the range itself, whose lastMessages list is the…
    function getChatUpdateConditional(id, msgRange) {
        if (!isInitialSync) return undefined
        const changedAt = msgRange
            ? Number(msgRange.lastMessageTimestamp || msgRange.lastSystemMessageTimestamp || 0)
            : undefined
        return (data) => {
            const chat = data.historySets.chats[id] || data.chatUpserts[id]
            // a chat with a newer message than the change has it already
            if (chat) return changedAt === undefined || changedAt >= Number(chat.lastMessageRecvTimestamp || 0)
        }
    }
}

module.exports = {
    mutationKeys,
    storeAppStateSyncKey,
    newestAppStateSyncKeyId,
    registerAppStateKeyRequester,
    requestAppStateKeys,
    getAppStateKeyVersions,
    newLTHashState,
    encodeSyncdPatch,
    decodeSyncdMutations,
    decodeSyncdPatch,
    extractSyncdPatches,
    downloadExternalBlob,
    downloadExternalPatch,
    decodeSyncdSnapshot,
    decodePatches,
    chatModificationToAppPatch,
    processSyncAction
}