"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { AsyncLocalStorage } = require("async_hooks")
const { setImmediate } = require("node:timers")
const Defaults_1 = require("../Defaults")
const WABinary_1 = require("../WABinary")
const crypto_1 = require("./crypto")
const generics_1 = require("./generics")
const { SignalError } = require("libsignal")
const { endKeyRequest, keyRequests } = require("./key-requests")

// #3491 handshake turns (original Utils/handshake-turns.ts, kept in this file instead of a new one): setting up a
// session is long calculation without a pause, and a message to a large group needs hundreds of them.
const HANDSHAKE_PASS_MS = 8
// Together they take about 3 ms on a fast machine. Those that start
// together haven't used any time yet, so they are counted.
const HANDSHAKES_PER_PASS = 4
// what waits for a later pass of the event loop, in the order it came
const handshakeWaiting = []
// when the first handshake in this pass started; unset while there is none
let handshakePassStart
let handshakesStarted = 0
// a timer started inside a key store transaction would keep everything it read and wrote in memory for as long as others
// follow; the snapshot is taken at load time, outside any transaction
const runOutsideContext = AsyncLocalStorage.snapshot()
const startHandshakePass = () => {
    handshakePassStart = performance.now()
    handshakesStarted = 0
    runOutsideContext(() => setImmediate(() => {
        handshakePassStart = undefined
        if (!handshakeWaiting.length) return
        startHandshakePass()
        for (const start of handshakeWaiting.splice(0, HANDSHAKES_PER_PASS)) {
            handshakesStarted++
            start()
        }
    }))
}
const takeHandshakeTurn = async () => {
    if (handshakePassStart === undefined) startHandshakePass()
    if (!handshakeWaiting.length && handshakesStarted < HANDSHAKES_PER_PASS &&
        performance.now() - handshakePassStart < HANDSHAKE_PASS_MS) {
        handshakesStarted++
        return
    }
    await new Promise(start => handshakeWaiting.push(start))
}

const createSignalIdentity = (wid, accountSignatureKey) => {
    return {
        identifier: { name: wid, deviceId: 0 },
        identifierKey: crypto_1.generateSignalPubKey(accountSignatureKey)
    }
}

const getPreKeys = async ({ get }, min, limit) => {
    const idList = []
    for (let id = min; id < limit; id++) {
        idList.push(id.toString())
    }
    return get('pre-key', idList)
}

const generateOrGetPreKeys = (creds, range) => {
    const avaliable = creds.nextPreKeyId - creds.firstUnuploadedPreKeyId
    const remaining = range - avaliable
    const lastPreKeyId = creds.nextPreKeyId + remaining - 1
    const newPreKeys = {}
    if (remaining > 0) {
        for (let i = creds.nextPreKeyId; i <= lastPreKeyId; i++) {
            newPreKeys[i] = crypto_1.Curve.generateKeyPair()
        }
    }
    return {
        newPreKeys,
        lastPreKeyId,
        preKeysRange: [creds.firstUnuploadedPreKeyId, range],
    }
}

const xmppSignedPreKey = (key) => ({
    tag: 'skey',
    attrs: {},
    content: [
        { tag: 'id', attrs: {}, content: generics_1.encodeBigEndian(key.keyId, 3) },
        { tag: 'value', attrs: {}, content: key.keyPair.public },
        { tag: 'signature', attrs: {}, content: key.signature }
    ]
})

const xmppPreKey = (pair, id) => ({
    tag: 'key',
    attrs: {},
    content: [
        { tag: 'id', attrs: {}, content: generics_1.encodeBigEndian(id, 3) },
        { tag: 'value', attrs: {}, content: pair.public }
    ]
})

// Original #3692: throws if the keys of a device can't be used, checked
// before its session is set up, so the error counts for this device only and
// the other devices still get their sessions. A store that fails is not this
// error and is still reported as such.
const assertCompleteBundle = ({ jid, session } = {}) => {
    const { user, device, server } = WABinary_1.jidDecode(jid) ?? {}
    const isHosted = server === 'hosted' || server === 'hosted.lid'
    if (!/^\d+$/.test(user ?? '') ||
        !['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid'].includes(server) ||
        (device !== undefined && (!Number.isInteger(device) || device < 0 || device > 4294967295)) ||
        (device === 99 && !isHosted)) {
        throw new SignalError('INVALID_BUNDLE', 'the keys are for a malformed JID')
    }
    const isCompleteKey = (key, needsSignature) => !!key &&
        Number.isInteger(key.keyId) && key.keyId >= 0 &&
        key.publicKey?.length === 33 &&
        (!needsSignature || key.signature?.length === 64)
    if (!Number.isInteger(session?.registrationId) || session.registrationId < 0 ||
        session.identityKey?.length !== 33 ||
        !isCompleteKey(session.signedPreKey, true) ||
        (session.preKey && !isCompleteKey(session.preKey, false))) {
        throw new SignalError('INVALID_BUNDLE', 'the keys are incomplete')
    }
}

// checkConnection (internal, #3491) runs before each device; when it
// throws, the rest is skipped and its error propagates at once.
const parseAndInjectE2ESessions = async (node, repository, checkConnection) => {
    try {
        return await injectBundles(node, repository, checkConnection)
    } finally {
        // #3693: the request is over once its answer has been used, or failed
        endKeyRequest(node)
    }
}

const injectBundles = async (node, repository, checkConnection) => {
    const request = keyRequests.get(node)
    const extractKey = (key) => {
        if (!key) return undefined
        const value = WABinary_1.getBinaryNodeChildBuffer(key, 'value')
        return {
            keyId: WABinary_1.getBinaryNodeChildUInt(key, 'id', 3),
            publicKey: value?.length === 32 ? crypto_1.generateSignalPubKey(value) : value,
            signature: WABinary_1.getBinaryNodeChildBuffer(key, 'signature')
        }
    }
    const allNodes = WABinary_1.getBinaryNodeChildren(WABinary_1.getBinaryNodeChild(node, 'list'), 'user')
    // A refused/incomplete bundle for one device must not lose the sessions of the rest: inject every good bundle, then
    // throw the first error.
    let firstError
    const cloudApiJids = []
    const injectOne = async (userNode) => {
        WABinary_1.assertNodeErrorFree(userNode)
        const jid = userNode.attrs?.jid
        const identity = WABinary_1.getBinaryNodeChildBuffer(userNode, 'identity')
        const registrationId = WABinary_1.getBinaryNodeChildUInt(userNode, 'registration', 4)
        const signedPreKey = extractKey(WABinary_1.getBinaryNodeChild(userNode, 'skey'))
        const preKeyNode = WABinary_1.getBinaryNodeChild(userNode, 'key')
        const preKey = extractKey(preKeyNode)
        const bundle = {
            jid,
            isCloudApi: userNode.attrs?.is_cloud_api === 'true' ? true : undefined,
            session: {
                registrationId,
                identityKey: identity?.length === 32 ? crypto_1.generateSignalPubKey(identity) : identity,
                signedPreKey,
                preKey: preKeyNode ? preKey : undefined
            }
        }
        assertCompleteBundle(bundle)
        if (userNode.attrs?.is_cloud_api === 'true') cloudApiJids.push(jid)
        // #3693: these keys belong to the request that asked for them
        if (request) keyRequests.set(bundle, request)
        await repository.injectE2ESession(bundle)
    }
    // One at a time, taking a handshake turn before each (#3491): the old chunked Promise.allSettled started 100 injects
    // back to back and blocked the event loop for all of them.
    for (const userNode of allNodes) {
        await takeHandshakeTurn()
        checkConnection?.()
        try {
            await injectOne(userNode)
        }
        catch (err) {
            firstError ??= err
        }
    }
    if (firstError) {
        throw firstError
    }
    return { cloudApiJids }
}


// #3305: the <keys> bundle a retry receipt can carry (the requester's fresh pre-keys, so a broken session can be
// replaced instead of re-encrypting under it).
const extractE2ESessionFromRetryReceipt = (receiptNode) => {
    const children = (node, tag) => WABinary_1.getBinaryNodeChildren(node, tag)
    const only = (node, tag) => {
        const found = children(node, tag)
        return found.length === 1 ? found[0] : undefined
    }
    const bytes = (node) => (node?.content instanceof Uint8Array ? node.content : undefined)
    const uint = (node, maxLength) => {
        const buf = bytes(node)
        if (!buf || buf.length < 1 || buf.length > maxLength) return undefined
        let value = 0
        for (const byte of buf) value = value * 256 + byte
        return value
    }
    const extractKey = (keyNode, needsSignature) => {
        if (!keyNode) return undefined
        const keyId = uint(only(keyNode, 'id'), 3)
        const value = bytes(only(keyNode, 'value'))
        const signature = needsSignature ? bytes(only(keyNode, 'signature')) : undefined
        if (keyId === undefined || value?.length !== 32 ||
            (needsSignature && signature?.length !== 64)) {
            return undefined
        }
        return {
            keyId,
            publicKey: crypto_1.generateSignalPubKey(Buffer.from(value)),
            ...(needsSignature ? { signature: Buffer.from(signature) } : {})
        }
    }
    if (!Array.isArray(receiptNode?.content)) return null
    const registrationNode = only(receiptNode, 'registration')
    const keysNode = only(receiptNode, 'keys')
    if (!registrationNode || !keysNode) return null
    const registrationId = uint(registrationNode, 4)
    const type = bytes(only(keysNode, 'type'))
    const identity = bytes(only(keysNode, 'identity'))
    const preKeyNodes = children(keysNode, 'key')
    const signedPreKey = extractKey(only(keysNode, 'skey'), true)
    const preKey = preKeyNodes.length === 1 ? extractKey(preKeyNodes[0], false) : undefined
    if (registrationId === undefined || type?.length !== 1 || type[0] !== 5 ||
        identity?.length !== 32 || !signedPreKey ||
        preKeyNodes.length > 1 || (preKeyNodes.length === 1 && !preKey)) {
        return null
    }
    // the signed pre-key must really be signed by the identity in the
    // bundle, checked here so a forged bundle never reaches inject
    if (!crypto_1.Curve.verify(Buffer.from(identity), signedPreKey.publicKey, signedPreKey.signature)) {
        return null
    }
    return {
        registrationId,
        identityKey: crypto_1.generateSignalPubKey(Buffer.from(identity)),
        signedPreKey,
        preKey
    }
}

const extractDeviceJids = (result, myJid, excludeZeroDevices) => {
    const { user: myUser, device: myDevice } = WABinary_1.jidDecode(myJid)
    const extracted = []
    for (const userResult of result) {
        const { devices, id } = userResult
        if (!id) continue
        const decoded = WABinary_1.jidDecode(id)
        if (!decoded) continue
        const { user } = decoded
        const deviceList = devices?.deviceList
        if (Array.isArray(deviceList)) {
            for (const { id: device, keyIndex } of deviceList) {
                if ((!excludeZeroDevices || device !== 0) && // if zero devices are not-excluded, or device is non zero
                    (myUser !== user || myDevice !== device) && // either different user or if me user, not this device
                    (device === 0 || !!keyIndex) // ensure that "key-index" is specified for "non-zero" devices, produces a bad req otherwise
                ) {
                    extracted.push({ user, device })
                }
            }
        }
    }
    return extracted
}

// Get the next N pre-keys for upload. `update` only advances nextPreKeyId (so generated ids are never reused); it
// deliberately does NOT advance firstUnuploadedPreKeyId.
const getNextPreKeys = async ({ creds, keys }, count) => {
    if (!Number.isInteger(count) || count < 1) {
        throw new Error(`Invalid pre-key count: ${count}`)
    }
    let firstId = creds.firstUnuploadedPreKeyId
    // Skip ids below nextPreKeyId that no longer exist locally: they were uploaded and consumed (deleted on use), so
    // re-offering the range starting at them would hand out missing keys.
    const preKeys = {}
    if (firstId < creds.nextPreKeyId) {
        const existing = await getPreKeys(keys, firstId, creds.nextPreKeyId)
        while (firstId < creds.nextPreKeyId && !existing[firstId]) {
            firstId += 1
        }
        for (let id = firstId; id < creds.nextPreKeyId && Object.keys(preKeys).length < count; id++) {
            if (existing[id]) preKeys[id] = existing[id]
        }
    }
    // Never replace a saved key (#3397): another process sharing the store may have made it, and a session started with it
    // needs its private half. If the ids we would generate are taken, continue after them instead of writing over them.
    let nextPreKeyId = creds.nextPreKeyId
    let toGenerate = count - Object.keys(preKeys).length
    if (toGenerate > 0) {
        for (;;) {
            const taken = await getPreKeys(keys, nextPreKeyId, nextPreKeyId + Math.max(toGenerate, 30))
            const takenIds = Object.keys(taken).filter(id => taken[id]).map(Number)
            if (!takenIds.length) break
            nextPreKeyId = Math.max(...takenIds) + 1
            // the skipped ids belong to the other process; a failed upload must not go back and offer them as ours, and a retry
            // collecting the earliest stored keys would reach them before the fresh ones.
            for (const id of Object.keys(preKeys)) delete preKeys[id]
            firstId = nextPreKeyId
            toGenerate = count
        }
        const newPreKeys = {}
        for (let i = 0; i < toGenerate; i++) {
            newPreKeys[nextPreKeyId + i] = crypto_1.Curve.generateKeyPair()
        }
        await keys.set({ 'pre-key': newPreKeys })
        Object.assign(preKeys, newPreKeys)
        nextPreKeyId += toGenerate
    }
    const offeredIds = Object.keys(preKeys).map(Number)
    const lastOfferedId = offeredIds.length ? Math.max(...offeredIds) : firstId - 1
    return {
        update: {
            nextPreKeyId,
            firstUnuploadedPreKeyId: firstId,
            // new keys on the server have to be compared with the saved ones again (#3523)
            lastPreKeyMatch: undefined
        },
        // apply only after the upload query succeeds
        uploadedUpdate: {
            nextPreKeyId,
            firstUnuploadedPreKeyId: Math.max(firstId, lastOfferedId + 1)
        },
        preKeys
    }
}

const getNextPreKeysNode = async (state, count) => {
    const { creds } = state
    const { update, uploadedUpdate, preKeys } = await getNextPreKeys(state, count)
    const node = {
        tag: 'iq',
        attrs: {
            xmlns: 'encrypt',
            type: 'set',
            to: WABinary_1.S_WHATSAPP_NET,
        },
        content: [
            { tag: 'registration', attrs: {}, content: generics_1.encodeBigEndian(creds.registrationId) },
            { tag: 'type', attrs: {}, content: Defaults_1.KEY_BUNDLE_TYPE },
            { tag: 'identity', attrs: {}, content: creds.signedIdentityKey.public },
            { tag: 'list', attrs: {}, content: Object.keys(preKeys).map(k => xmppPreKey(preKeys[+k], +k)) },
            xmppSignedPreKey(creds.signedPreKey)
        ]
    }
    return { update, uploadedUpdate, node }
}

module.exports = {
  createSignalIdentity, 
  getPreKeys, 
  generateOrGetPreKeys, 
  xmppSignedPreKey, 
  xmppPreKey, 
  parseAndInjectE2ESessions, 
  assertCompleteBundle,
  extractE2ESessionFromRetryReceipt,
  extractDeviceJids, 
  getNextPreKeys, 
  getNextPreKeysNode
}