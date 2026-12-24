"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const url_1 = require("url")
const util_1 = require("util")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const Client_1 = require("./Client")
const WAUSync_1 = require("../WAUSync")
const mex_1 = require("./mex")

/**
 * Connects to WA servers and performs:
 * - simple queries (no retry mechanism, wait for connection establishment)
 * - listen to messages and emit events
 * - query phone connection
 */
const makeSocket = (config) => {
    const { waWebSocketUrl, connectTimeoutMs, logger, keepAliveIntervalMs, auth: authState, printQRInTerminal, defaultQueryTimeoutMs, transactionOpts, qrTimeout, makeSignalRepository } = config
    // 'chrome' | 'android' | 'iphone'; android follows creds.platform
    // (smba = Business). Linking is Chrome for android, but an explicit
    // iphone identity registers as IOS_PHONE from the first connection,
    // otherwise the linked device would be created as a web companion.
    const requested = typeof config.browser === 'string' ? config.browser.trim().toLowerCase() : ''
    const browser = authState?.creds?.registered || requested === 'iphone' || requested === 'ios'
        ? Utils_1.resolveBrowser(config.browser, authState?.creds?.platform)
        : Utils_1.resolveBrowser('chrome')

    // Current connection state for sock.getStatus() ('connecting' | 'open' | 'close').
    // baileys-voip's VoipHost.isConnected() reads it (sock.getStatus() === 'open');
    // without this method the engine reports 'host is disconnected' and refuses
    // to connect the call relay. Updated at every connection.update emission.
    let connectionStatus = 'connecting'

    const decodeJid = (jid) => {
        if (typeof jid !== 'string' || !/:\d+@/i.test(jid)) return jid
        const decode = jid.match(/^([-.\w]+)(:\d+)?@([\w.-]+)$/)
        return decode ? `${decode[1]}@${decode[3]}` : jid
    }

    const uqTagId = Utils_1.generateMdTagPrefix()
    const generateMessageTag = () => `${uqTagId}${epoch++}`

    const url = new url_1.URL(waWebSocketUrl)

    if (config.mobile || url.protocol === 'tcp:') {
        throw new boom_1.Boom('Mobile API is not supported anymore', { statusCode: Types_1.DisconnectReason.loggedOut })
    }

    // Only the default endpoint should inherit account routing data. Leave custom URLs untouched.
    const route = authState?.creds?.routingInfo
    if (url.href === 'wss://web.whatsapp.com/ws/chat' && Buffer.isBuffer(route) && route.length) {
        url.searchParams.set('ED', route.toString('base64url'))
    }

    // end() is terminal on this single-socket fork; declared here so the waiters below can check it
    let closed = false
    let didStartBuffer = false

    /** callbacks to abort in-flight waiters (waitForMessage, waitForSocketOpen, awaitNextMessage) when the connection ends; end() removes every ws listener, so 'close'/'error' alone would leave them hanging */
    const pendingWaiterAborts = new Set()

    const abortPendingWaiters = (error) => {
        for (const abort of [...pendingWaiterAborts]) {
            abort(error)
        }
    }

    /**
     * Wait for a message with a certain tag to be received
     * @param msgId the message tag to await
     * @param timeoutMs timeout after which the promise will reject
     */
    const waitForMessageInternal = async (msgId, timeoutMs = defaultQueryTimeoutMs, signal) => {
        if (closed) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        if (signal?.aborted) {
            throw new boom_1.Boom('Query Cancelled', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        let onRecv
        let onErr
        let onAbort
        // set when the connection ended, so its error is reported as-is and never mistaken for a timeout
        let connectionError
        try {
            return await Utils_1.promiseTimeout(timeoutMs, (resolve, reject) => {
                onRecv = resolve
                onErr = err => {
                    connectionError ??= err || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
                    reject(connectionError)
                }
                onAbort = () => {
                    reject(new boom_1.Boom('Query Cancelled', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                }
                pendingWaiterAborts.add(onErr)
                signal?.addEventListener('abort', onAbort, { once: true })
                ws.on(`TAG:${msgId}`, onRecv)
                ws.on('close', onErr) // if the socket closes, you'll never receive the message
                ws.on('error', onErr)
            })
        }
        finally {
            if (onErr) {
                pendingWaiterAborts.delete(onErr)
            }

            if (onAbort) {
                signal?.removeEventListener('abort', onAbort)
            }

            ws.off(`TAG:${msgId}`, onRecv)
            ws.off('close', onErr)
            ws.off('error', onErr)
        }
    }

    const waitForMessage = (msgId, timeoutMs = defaultQueryTimeoutMs) => waitForMessageInternal(msgId, timeoutMs)

    /** send a query, and wait for its response. auto-generates message ID if not provided */
    const query = async (node, timeoutMs) => {
        if (!node.attrs.id) {
            node.attrs.id = generateMessageTag()
        }

        const msgId = node.attrs.id
        const controller = new AbortController()
        const wait = waitForMessageInternal(msgId, timeoutMs, controller.signal)
        // a rejection while sendNode is still pending must never be unhandled
        wait.catch(() => {})

        let result
        try {
            ;[result] = await Promise.all([wait, sendNode(node)])
        }
        catch (err) {
            // a failed send must not leave the waiter hanging until its timeout
            controller.abort()
            await wait.catch(() => {})
            throw err
        }

        if ('tag' in result) {
            WABinary_1.assertNodeErrorFree(result)
        }

        return result
    }

    const executeUSyncQuery = async (usyncQuery) => {
        if (usyncQuery.protocols.length === 0) {
            throw new boom_1.Boom('USyncQuery must have at least one protocol');
        }

        // todo: validate users, throw WARNING on no valid users
        // variable below has only validated users
        const validUsers = usyncQuery.users
        const userNodes = validUsers.map(user => {
            return {
                tag: 'user',
                attrs: {
                    jid: !user.phone ? user.id : undefined
                },
                content: usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)
            }
        })

        const listNode = {
            tag: 'list',
            attrs: {},
            content: userNodes
        }

        const queryNode = {
            tag: 'query',
            attrs: {},
            content: usyncQuery.protocols.map(a => a.getQueryElement())
        }

        const iq = {
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'usync'
            },
            content: [
                {
                    tag: 'usync',
                    attrs: {
                        context: usyncQuery.context,
                        mode: usyncQuery.mode,
                        sid: generateMessageTag(),
                        last: 'true',
                        index: '0'
                    },
                    content: [queryNode, listNode]
                }
            ]
        }

        const result = await (sock?.query || query)(iq)
        return usyncQuery.parseUSyncQueryResult(result)
    }

    const onWhatsApp = async (...jids) => {
        const executeQuery = (...args) => (sock?.executeUSyncQuery || executeUSyncQuery)(...args)
        let usyncQuery = new WAUSync_1.USyncQuery().withLIDProtocol()
        const lidQuery = new WAUSync_1.USyncQuery().withContext('interactive').withDeviceProtocol()
        const usernameQuery = new WAUSync_1.USyncQuery().withContactProtocol()

        const usernames = []
        let contactEnabled = false
        const items = jids.flat()

        for (const item of items) {
            if (!item) continue
            let target = item
            let isUsername = false

            if (typeof target === 'object' && target !== null) {
                if (target.type === 'username' && typeof target.username === 'string') {
                    isUsername = true
                    target = target.username
                } else if (target.username && typeof target.username === 'string') {
                    isUsername = true
                    target = target.username
                } else if (target.jid && typeof target.jid === 'string') {
                    target = target.jid
                } else if (target.lid && typeof target.lid === 'string') {
                    target = target.lid
                }
            }

            if (typeof target === 'string') {
                const trimmed = target.trim()
                if (isUsername || trimmed.startsWith('@') || (Utils_1.isValidUsername?.(trimmed) && !trimmed.includes('@'))) {
                    try {
                        const uname = Utils_1.normalizeUsername?.(trimmed) || trimmed.replace(/^@/, '').toLowerCase()
                        usernames.push(uname)
                        usernameQuery.withUser(new WAUSync_1.USyncUser().withUsername(uname))
                    } catch { }
                } else if (WABinary_1.isLidUser(trimmed)) {
                    lidQuery.withUser(new WAUSync_1.USyncUser().withId(trimmed).withLid(trimmed))
                } else {
                    if (!contactEnabled) {
                        contactEnabled = true
                        usyncQuery.withContactProtocol()
                    }
                    const phone = `+${trimmed.replace('+', '').split('@')[0]?.split(':')[0]}`
                    usyncQuery.withUser(new WAUSync_1.USyncUser().withPhone(phone))
                }
            }
        }

        const output = []

        if (usyncQuery.users.length > 0) {
            try {
                const results = await executeQuery(usyncQuery)
                if (results) {
                    if (results.list.filter(a => !!a.lid).length > 0) {
                        const lidOnly = results.list.filter(a => !!a.lid)
                        await signalRepository.lidMapping.storeLIDPNMappings(lidOnly.map(a => ({ pn: a.id, lid: a.lid })))
                    }
                    const mapped = results.list
                        .filter(a => !!a.contact)
                        .map(({ contact, id, lid, pn }) => ({ jid: id, exists: !!contact, ...(lid ? { lid } : {}), ...(pn ? { pn } : {}) }))
                    output.push(...mapped)
                }
            } catch (err) {
                logger?.error?.({ err }, 'Error querying phone presence via USync')
            }
        }

        if (lidQuery.users.length > 0) {
            try {
                const lidResults = await executeQuery(lidQuery)
                if (lidResults?.list) {
                    const mappings = []
                    for (const entry of lidResults.list) {
                        if (!entry || entry.error) continue
                        const lid = entry.lid || (entry.id && WABinary_1.isLidUser(entry.id) ? entry.id : undefined)
                        if (!lid) continue
                        let pn = entry.pn || (entry.id && WABinary_1.isJidUser(entry.id) ? entry.id : undefined)
                        if (!pn && signalRepository?.lidMapping?.getPNForLID) {
                            try {
                                const mappedPn = await signalRepository.lidMapping.getPNForLID(lid)
                                if (mappedPn && WABinary_1.isJidUser(mappedPn)) {
                                    pn = WABinary_1.jidNormalizedUser(mappedPn)
                                }
                            } catch { }
                        }
                        if (lid && pn) {
                            mappings.push({ pn, lid })
                        }
                        output.push({
                            jid: pn || lid,
                            exists: true,
                            lid,
                            ...(pn ? { pn } : {})
                        })
                    }
                    if (mappings.length > 0 && signalRepository?.lidMapping?.storeLIDPNMappings) {
                        await signalRepository.lidMapping.storeLIDPNMappings(mappings)
                    }
                }
            } catch (err) {
                logger?.error?.({ err }, 'Error querying LID presence via USync')
            }
        }

        if (usernames.length > 0) {
            try {
                const usernameResults = await executeQuery(usernameQuery)
                if (usernameResults?.list) {
                    const mappings = []
                    for (let i = 0; i < usernameResults.list.length; i++) {
                        const entry = usernameResults.list[i]
                        const uname = usernames[i] || entry?.username
                        if (!entry || entry.error || (!entry.id && !entry.lid && !entry.pn)) {
                            continue
                        }
                        let lid = entry.lid || (entry.id && WABinary_1.isLidUser(entry.id) ? entry.id : undefined)
                        let pn = entry.pn || (entry.id && WABinary_1.isJidUser(entry.id) ? entry.id : undefined)

                        if (lid && !pn) {
                            if (signalRepository?.lidMapping?.getPNForLID) {
                                try {
                                    const mappedPn = await signalRepository.lidMapping.getPNForLID(lid)
                                    if (mappedPn && WABinary_1.isJidUser(mappedPn)) {
                                        pn = WABinary_1.jidNormalizedUser(mappedPn)
                                    }
                                } catch { }
                            }
                            if (!pn) {
                                try {
                                    const qLid = new WAUSync_1.USyncQuery().withContactProtocol().withLIDProtocol().withUser(new WAUSync_1.USyncUser().withId(lid).withLid(lid))
                                    const lidRes = (await executeQuery(qLid))?.list?.[0]
                                    const foundPn = lidRes?.pn || (lidRes?.id && WABinary_1.isJidUser(lidRes.id) ? lidRes.id : undefined)
                                    if (foundPn && WABinary_1.isJidUser(foundPn)) {
                                        pn = WABinary_1.jidNormalizedUser(foundPn)
                                    }
                                } catch { }
                            }
                        }

                        if (lid && pn) {
                            mappings.push({ pn, lid })
                        }

                        output.push({
                            jid: pn || lid || entry.id,
                            exists: !entry.error && (!!entry.contact || !!entry.id || !!lid),
                            ...(lid ? { lid } : {}),
                            ...(pn ? { pn } : {}),
                            ...(uname ? { username: uname } : {})
                        })
                    }
                    if (mappings.length > 0 && signalRepository?.lidMapping?.storeLIDPNMappings) {
                        await signalRepository.lidMapping.storeLIDPNMappings(mappings)
                    }
                }
            } catch (err) {
                logger?.error?.({ err }, 'Error querying username presence via USync')
            }
        }

        return output
    }

    const ws = new Client_1.WebSocketClient(url, config)

    ws.connect()
    const ev = Utils_1.makeEventBuffer(logger)

    /** ephemeral key pair used to encrypt/decrypt communication. Unique for each connection */
    const ephemeralKeyPair = Utils_1.Curve.generateKeyPair()

    /** WA noise protocol wrapper */
    const noise = Utils_1.makeNoiseHandler({
        keyPair: ephemeralKeyPair,
        NOISE_HEADER: Defaults_1.NOISE_WA_HEADER,
        logger,
        routingInfo: authState?.creds?.routingInfo,
        certificateRoot: config.noiseCertificateRoot
    })

    const { creds } = authState

    // add transaction capability
    const keys = Utils_1.addTransactionCapability(authState.keys, logger, transactionOpts)
    // tells the pairs the store reports as saved from the ones others emit, which still have to be saved
    const savedLidMappings = new WeakSet()
    const onLidMappingUpdate = (mapping) => {
        savedLidMappings.add(mapping)
        ev.emit('lid-mapping.update', mapping)
    }
    const signalRepository = makeSignalRepository({ creds, keys }, onWhatsApp, logger, onLidMappingUpdate)
    ev.on('lid-mapping.update', async (mapping) => {
        if (savedLidMappings.delete(mapping)) return
        const { lid, pn } = mapping || {}
        try {
            await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }], { emit: false })
        } catch (err) {
            logger.warn({ lid, pn, err }, 'Failed to store LID-PN mapping')
        }
    })

    let lastDateRecv
    let epoch = 1
    let keepAliveReq
    let qrTimer
    /** re-renders the pairing QR on screen, set while a QR flow is live on this connection */
    let refreshPairingQR
    /** true between the offline_preview and the offline end marker of the current connection */
    let offlineCatchUpActive = false
    /** offline stanzas received since the last offline_batch request */
    let offlineStanzasSinceRequest = 0
    let offlineBatchTimer

    /**
     * CONNECTION STABILITY: Track consecutive keepalive ping failures.
     * If pings fail repeatedly, the connection is likely dead even if
     * the WebSocket hasn't fired a 'close' event yet.
     */
    let consecutivePingFailures = 0
    const MAX_PING_FAILURES = 3

    const sendPromise = util_1.promisify(ws.send)

    /** send a raw buffer */
    const sendRawMessage = async (data) => {
        if (!ws.isOpen) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        const bytes = noise.encodeFrame(data)
        await Utils_1.promiseTimeout(connectTimeoutMs, async (resolve, reject) => {
            try {
                await sendPromise.call(ws, bytes)
                resolve()
            }
            catch (error) {
                reject(error)
            }
        })
    }

    /** send a binary node */
    const sendNode = (frame) => {
        if (logger.level === 'trace') {
            logger.trace({ xml: WABinary_1.binaryNodeToString(frame), msg: 'xml send' })
        }

        const buff = WABinary_1.encodeBinaryNode(frame)

        return sendRawMessage(buff)
    }

    /** log & process any unexpected errors */
    const onUnexpectedError = (err, msg) => {
        logger.error({ err }, `unexpected error in '${msg}'`)
    }

    /** await the next incoming message */
    const awaitNextMessage = async (sendMsg) => {
        if (!ws.isOpen) {
            throw new boom_1.Boom('Connection Closed', {
                statusCode: Types_1.DisconnectReason.connectionClosed
            })
        }

        let onOpen
        let onClose
        let onAbort

        const result = Utils_1.promiseTimeout(connectTimeoutMs, (resolve, reject) => {
            onOpen = resolve
            onClose = mapWebSocketError(reject)
            onAbort = err => reject(err || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
            pendingWaiterAborts.add(onAbort)
            ws.on('frame', onOpen)
            ws.on('close', onClose)
            ws.on('error', onClose)
        }).finally(() => {
            pendingWaiterAborts.delete(onAbort)
            ws.off('frame', onOpen)
            ws.off('close', onClose)
            ws.off('error', onClose)
        })

        if (sendMsg) {
            sendRawMessage(sendMsg).catch(onClose)
        }

        return result
    }

    /** connection handshake */
    const validateConnection = async () => {
        let helloMsg = {
            clientHello: { ephemeral: ephemeralKeyPair.public }
        }

        helloMsg = WAProto_1.proto.HandshakeMessage.fromObject(helloMsg)
        logger.info({ browser, helloMsg }, 'connected to WA')

        const init = WAProto_1.proto.HandshakeMessage.encode(helloMsg).finish()
        const result = await awaitNextMessage(init)
        const handshake = WAProto_1.proto.HandshakeMessage.decode(result)

        logger.trace({ handshake }, 'handshake recv from WA')

        const keyEnc = await noise.processHandshake(handshake, creds.noiseKey)
        let node

        // Interrupted phone-code pairing (#3104): a pairing code with no
        // account/signal identities was never linked, so re-register
        // instead of trying to log in.
        const pendingPairing = !!creds.pairingCode && !creds.account && !creds.signalIdentities?.length
        if (!creds.me || pendingPairing) {
            node = Utils_1.generateRegistrationNode(creds, config)
            logger.info({ node }, 'not logged in, attempting registration...')
        }

        else {
            node = Utils_1.generateLoginNode(creds.me.id, config)
            logger.info({ node }, 'logging in...')
        }
        const payloadEnc = noise.encrypt(WAProto_1.proto.ClientPayload.encode(node).finish())

        await sendRawMessage(WAProto_1.proto.HandshakeMessage.encode({
            clientFinish: {
                static: keyEnc,
                payload: payloadEnc,
            },
        }).finish())
        noise.finishInit()
        startKeepAliveRequest()
    }

    const getAvailablePreKeysOnServer = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                id: generateMessageTag(),
                xmlns: 'encrypt',
                type: 'get',
                to: WABinary_1.S_WHATSAPP_NET
            },
            content: [
                { tag: 'count', attrs: {} }
            ]
        })

        const countChild = WABinary_1.getBinaryNodeChild(result, 'count')

        return +countChild.attrs.value
    }

    // Pre-key upload state management
    let uploadPreKeysPromise = null
    let lastUploadTime = 0

    /** generates and uploads a set of pre-keys to the server */
    const uploadPreKeys = async (count = Defaults_1.INITIAL_PREKEY_COUNT, retryCount = 0) => {
        // Check minimum interval (except for retries)
        if (retryCount === 0) {
            const timeSinceLastUpload = Date.now() - lastUploadTime
            if (timeSinceLastUpload < Defaults_1.MIN_UPLOAD_INTERVAL) {
                logger.debug(`Skipping upload, only ${timeSinceLastUpload}ms since last upload`)
                return
            }
        }

        // Prevent multiple concurrent uploads
        if (uploadPreKeysPromise) {
            logger.debug('Pre-key upload already in progress, waiting for completion')
            return uploadPreKeysPromise
        }

        const uploadLogic = async () => {
            logger.info({ count, retryCount }, 'uploading pre-keys')

            // Generate and save pre-keys atomically (prevents ID collisions on retry)
            let uploadedUpdate
            const node = await keys.transaction(async () => {
                logger.debug({ requestedCount: count }, 'generating pre-keys with requested count')
                const result = await Utils_1.getNextPreKeysNode({ creds, keys }, count)
                uploadedUpdate = result.uploadedUpdate

                // Advance nextPreKeyId immediately so generated ids are
                // never reused, but do NOT mark the batch uploaded yet:
                // that used to happen here, so a failed upload + retry
                // burned a fresh batch and never re-sent the failed one.
                ev.emit('creds.update', result.update)

                return result.node
            }, creds?.me?.id || 'upload-pre-keys')

            // Upload to server (outside transaction; on failure the same
            // still-unuploaded batch is re-offered by the retry).
            // The retry must loop here, not recurse into uploadPreKeys:
            // uploadPreKeysPromise is still set while this runs, so the
            // recursive call returned that very promise and the upload
            // deadlocked on itself until the 30s timeout fired.
            for (let attempt = retryCount; ; attempt++) {
                try {
                    await query(node)
                    if (uploadedUpdate) {
                        ev.emit('creds.update', uploadedUpdate)
                    }
                    logger.info({ count }, 'uploaded pre-keys successfully')
                    lastUploadTime = Date.now()
                    return
                }
                catch (uploadError) {
                    logger.error({ uploadError, count }, 'Failed to upload pre-keys to server')
                    // Exponential backoff retry (max 3 retries)
                    if (attempt >= 3) {
                        throw uploadError
                    }
                    const backoffDelay = Math.min(1000 * Math.pow(2, attempt), 10000)
                    logger.info(`Retrying pre-key upload in ${backoffDelay}ms`)
                    await new Promise(resolve => setTimeout(resolve, backoffDelay))
                }
            }
        }

        // Add timeout protection (#3343: clear the timer once the upload
        // ends, it otherwise keeps the pending node and its keys in memory)
        let uploadTimer
        uploadPreKeysPromise = Promise.race([
            uploadLogic(),
            new Promise((_, reject) => {
                uploadTimer = setTimeout(() => reject(new boom_1.Boom('Pre-key upload timeout', { statusCode: 408 })), Defaults_1.UPLOAD_TIMEOUT)
            })
        ])
        try {
            await uploadPreKeysPromise
        }
        finally {
            clearTimeout(uploadTimer)
            uploadPreKeysPromise = null
        }
    }

    const verifyCurrentPreKeyExists = async () => {
        const currentPreKeyId = creds.nextPreKeyId - 1
        if (currentPreKeyId <= 0) {
            return { exists: false, currentPreKeyId: 0 }
        }
        const preKeys = await keys.get('pre-key', [currentPreKeyId.toString()])
        const exists = !!preKeys[currentPreKeyId.toString()]
        return { exists, currentPreKeyId }
    }

    const uploadPreKeysToServerIfRequired = async () => {
        try {
            const preKeyCount = await getAvailablePreKeysOnServer()
            const { exists: currentPreKeyExists, currentPreKeyId } = await verifyCurrentPreKeyExists()

            logger.info(`${preKeyCount} pre-keys found on server`)
            logger.info(`Current prekey ID: ${currentPreKeyId}, exists in storage: ${currentPreKeyExists}`)

            const lowServerCount = preKeyCount <= Defaults_1.MIN_PREKEY_COUNT
            const missingCurrentPreKey = !currentPreKeyExists && currentPreKeyId > 0
            const shouldUpload = lowServerCount || missingCurrentPreKey

            if (shouldUpload) {
                const reasons = []
                if (lowServerCount)
                    reasons.push(`server count low (${preKeyCount})`)
                if (missingCurrentPreKey)
                    reasons.push(`current prekey ${currentPreKeyId} missing from storage`)
                logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`)
                await uploadPreKeys()
            }
            else {
                logger.info(`PreKey validation passed - Server: ${preKeyCount}, Current prekey ${currentPreKeyId} exists`)
            }
        }
        catch (error) {
            logger.error({ error }, 'Failed to check/upload pre-keys during initialization')
            // Don't throw - allow connection to continue even if pre-key check fails
        }
    }

    const logListenerError = (err, event) => {
        logger.error({ err, event: String(event) }, 'error in handling received frame')
    }

    ws.onListenerError = logListenerError

    /**
     * Emits one event for a frame. A listener that throws is logged, so it can't stop
     * the frame from reaching the other events, or take down the process.
     * Rejections from async listeners are logged through ws.onListenerError.
     */
    const emitFrameEvent = (event, frame) => {
        try {
            return ws.emit(event, frame)
        } catch (err) {
            logListenerError(err, event)
            return true
        }
    }

    const handleFrame = (frame) => {
        // reset ping timeout
        lastDateRecv = new Date()

        if (!(frame instanceof Uint8Array)) {
            noteOfflineStanza(frame)
        }

        let anyTriggered = false
        anyTriggered = emitFrameEvent('frame', frame)
        // if it's a binary node
        if (!(frame instanceof Uint8Array)) {
            const msgId = frame.attrs.id
            if (logger.level === 'trace') {
                logger.trace({ xml: WABinary_1.binaryNodeToString(frame), msg: 'recv xml' })
            }
            /* Check if this is a response to a message we sent */
            anyTriggered = emitFrameEvent(`${Defaults_1.DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered
            /* Check if this is a response to a message we are expecting */
            const l0 = frame.tag
            const l1 = frame.attrs || {}
            const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : ''
            for (const key of Object.keys(l1)) {
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered
            }
            anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered
            anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered
            if (!anyTriggered && logger.level === 'debug') {
                logger.debug({ unhandled: true, msgId, fromMe: false, frame }, 'communication recv')
            }
        }
    }

    const onMessageReceived = async (data) => {
        try {
            await noise.decodeFrame(data, frame => {
                // A listener that throws on one malformed stanza must not take down the process
                // (this promise has no other handler) or drop the other frames in this chunk.
                try {
                    handleFrame(frame)
                } catch (err) {
                    logger.error(
                        { err, tag: frame instanceof Uint8Array ? undefined : frame.tag },
                        'error in handling received frame'
                    )
                }
            })
        } catch (err) {
            // the encrypted stream can't be read past this point
            logger.error({ err }, 'error in decoding frame')
            void end(err)
        }
    }

    /** These events were already acked, so the server won't send them again on the next connection */
    const releaseBufferedEvents = () => {
        didStartBuffer = false
        try {
            ev.flush()
        }
        catch (err) {
            // a listener threw; the close still has to be reported
            logger.error({ err }, 'error in releasing buffered events')
        }
    }

    const end = (error) => {
        if (closed) {
            logger.trace({ trace: error?.stack }, 'connection already closed')
            return
        }

        closed = true

        logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed')

        // CONNECTION STABILITY: Use clearTimeout since keepAliveReq is now a
        // recursive setTimeout handle, not a setInterval handle.
        clearTimeout(keepAliveReq)
        clearTimeout(qrTimer)
        // the QR on screen belonged to this connection; the next one gets its own from pair-device
        refreshPairingQR = undefined
        stopOfflineCatchUp()

        // CONNECTION STABILITY: Reset failure counter so it doesn't carry over.
        consecutivePingFailures = 0

        // settle every waiter before the listeners they rely on are removed below
        abortPendingWaiters(error)

        /**
         * CONNECTION STABILITY: Remove ALL listeners from the WebSocket,
         * not just 'close', 'open', 'message'. CB: prefixed listeners hold
         * closures over the entire socket scope and prevent garbage collection.
         */
        ws.removeAllListeners()

        // Flush pending buffered events before closing; a throwing listener must not block the close event below.
        releaseBufferedEvents()

        /**
         * CONNECTION STABILITY: Race ws.close() against a 5s timeout to prevent
         * hanging indefinitely if the underlying TCP socket is stuck.
         */
        if (!ws.isClosed && !ws.isClosing) {
            Promise.race([
                (async () => { try { await ws.close() } catch { } })(),
                new Promise(resolve => setTimeout(resolve, 5000).unref?.())
            ])
        }

        connectionStatus = 'close'
        ev.emit('connection.update', {
            connection: 'close',
            lastDisconnect: {
                error,
                date: new Date()
            }
        })

        // CONNECTION STABILITY: Release noise handler encryption buffers and state.
        noise.destroy()

        // CONNECTION STABILITY: Remove all ev.on() listeners to allow GC.
        ev.removeAllListeners()
    }

    const waitForSocketOpen = async () => {
        if (ws.isOpen) {
            return
        }

        if (closed || ws.isClosed || ws.isClosing) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        let onOpen
        let onClose
        let onAbort

        await new Promise((resolve, reject) => {
            onOpen = () => resolve(undefined)
            onClose = mapWebSocketError(reject)
            onAbort = err => reject(err || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
            pendingWaiterAborts.add(onAbort)
            ws.on('open', onOpen)
            ws.on('close', onClose)
            ws.on('error', onClose)
        }).finally(() => {
            pendingWaiterAborts.delete(onAbort)
            ws.off('open', onOpen)
            ws.off('close', onClose)
            ws.off('error', onClose)
        })
    }

    /**
     * CONNECTION STABILITY: Keepalive uses recursive setTimeout instead of
     * setInterval to prevent overlapping pings. Tracks consecutive failures
     * and terminates after MAX_PING_FAILURES, which detects dead connections
     * even when the OS-level TCP socket hasn't timed out yet.
     */
    const startKeepAliveRequest = () => {
        const scheduleNextPing = () => {
            keepAliveReq = setTimeout(async () => {
                if (closed) {
                    return
                }

                if (!lastDateRecv) {
                    lastDateRecv = new Date()
                }

                const diff = Date.now() - lastDateRecv.getTime()

                /*
                 * If silent for more than 2x the keepalive interval, the
                 * connection is almost certainly dead. Hard timeout catches
                 * cases where pings never even get sent (event loop blocked).
                 */
                if (diff > keepAliveIntervalMs * 2 + 5000) {
                    logger.warn({ diff, keepAliveIntervalMs }, 'connection silent for too long')
                    void end(new boom_1.Boom('Connection was lost', { statusCode: Types_1.DisconnectReason.connectionLost }))
                    return
                }

                if (ws.isOpen) {
                    try {
                        await query({
                            tag: 'iq',
                            attrs: {
                                id: generateMessageTag(),
                                to: WABinary_1.S_WHATSAPP_NET,
                                type: 'get',
                                xmlns: 'w:p',
                            },
                            content: [{ tag: 'ping', attrs: {} }]
                        })
                        // Ping succeeded — reset failure counter
                        consecutivePingFailures = 0
                    } catch (err) {
                        consecutivePingFailures++
                        logger.error(
                            { trace: err.stack, consecutivePingFailures, maxFailures: MAX_PING_FAILURES },
                            'error in sending keep alive'
                        )

                        if (consecutivePingFailures >= MAX_PING_FAILURES) {
                            logger.warn('max ping failures reached, terminating connection')
                            void end(
                                new boom_1.Boom('Connection was lost (ping failures)', {
                                    statusCode: Types_1.DisconnectReason.connectionLost
                                })
                            )
                            return
                        }
                    }
                } else {
                    logger.warn('keep alive called when WS not open')
                }

                // Schedule next ping only if connection is still alive
                if (!closed) {
                    scheduleNextPing()
                }
            }, keepAliveIntervalMs)
        }

        scheduleNextPing()
    }

    /** i have no idea why this exists. pls enlighten me */
    const sendPassiveIq = (tag) => (query({
        tag: 'iq',
        attrs: {
            to: WABinary_1.S_WHATSAPP_NET,
            xmlns: 'passive',
            type: 'set',
        },
        content: [
            { tag, attrs: {} }
        ]
    }))

    /** logout & invalidate connection */
    const logout = async (msg) => {
        const jid = authState.creds.me?.id

        if (jid) {
            await sendNode({
                tag: 'iq',
                attrs: {
                    to: WABinary_1.S_WHATSAPP_NET,
                    type: 'set',
                    id: generateMessageTag(),
                    xmlns: 'md'
                },
                content: [
                    {
                        tag: 'remove-companion-device',
                        attrs: {
                            jid,
                            reason: 'user_initiated'
                        }
                    }
                ]
            })
        }

        end(new boom_1.Boom(msg || 'Intentional Logout', { statusCode: Types_1.DisconnectReason.loggedOut }))
    }

    const requestPairingCode = async (phoneNumber, code) => {
        if (typeof phoneNumber !== 'string' || !/^\d{6,15}$/.test(phoneNumber)) {
            throw new TypeError('phoneNumber must be a country-code-prefixed number containing digits only')
        }
        if (authState.creds.registered) {
            throw new boom_1.Boom('This session is already registered', { statusCode: Types_1.DisconnectReason.loggedOut })
        }

        const pairingCode = code == null
            ? Utils_1.bytesToCrockford(crypto_1.randomBytes(5))
            : String(code).trim().toUpperCase()
        if (pairingCode.length !== 8) {
            throw new TypeError('Custom pairing code must be exactly 8 characters')
        }

        await waitForSocketOpen()

        const previous = { me: authState.creds.me, pairingCode: authState.creds.pairingCode }
        const me = { id: WABinary_1.jidEncode(phoneNumber, 's.whatsapp.net'), name: 'MidSoune' }
        authState.creds.pairingCode = pairingCode
        authState.creds.me = me
        ev.emit('creds.update', authState.creds)

        // companion_hello is an RPC in WA Web (WASmaxMdCompanionHelloRPC): wait for the reply,
        // so a refused request (bad-request, rate-overlimit, ...) rejects instead of returning a code that can never link
        try {
            await sendCompanionHello(me.id, pairingCode)
        }
        catch (error) {
            // without this, the next connection would see creds.me and log in with credentials that were never registered.
            // Leave the creds alone if a later call has replaced them.
            if (authState.creds.pairingCode === pairingCode && authState.creds.me === me) {
                authState.creds.pairingCode = previous.pairingCode
                authState.creds.me = previous.me
                ev.emit('creds.update', authState.creds)
            }
            throw error
        }

        return pairingCode
    }

    const sendCompanionHello = async (jid, pairingCode) => {
        const isAndroidBrowser = Utils_1.isAndroidBrowser(browser)
        // WhatsApp bad-requests a companion_platform_display carrying a
        // custom app name (#3129): keep only known names/OSes, else fall back.
        const knownOs = ['Mac OS', 'Windows', 'Ubuntu'].includes(browser[0]) ? browser[0] : 'Mac OS'
        const knownName = browser[1] === 'Desktop' || Object.prototype.hasOwnProperty.call({
            Chrome: 1, Edge: 1, Firefox: 1, IE: 1, Opera: 1, Safari: 1
        }, browser[1]) ? browser[1] : 'Chrome'
        let companionPlatformId
        if (isAndroidBrowser) {
            companionPlatformId = '1'
        }
        else if (Utils_1.isIosBrowser(browser)) {
            companionPlatformId = '6'
        }
        else if (knownName === 'Desktop') {
            companionPlatformId = knownOs === 'Windows' ? '8' : '7'
        }
        else {
            companionPlatformId = ({
                Chrome: '1',
                Edge: '2',
                Firefox: '3',
                IE: '4',
                Opera: '5',
                Safari: '6'
            }[knownName] || '1')
        }

        return query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                id: generateMessageTag(),
                xmlns: 'md'
            },
            content: [
                {
                    tag: 'link_code_companion_reg',
                    attrs: {
                        jid,
                        stage: 'companion_hello',
                        // eslint-disable-next-line camelcase
                        should_show_push_notification: 'true'
                    },
                    content: [
                        {
                            tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
                            attrs: {},
                            content: await generatePairingKey(pairingCode)
                        },
                        {
                            tag: 'companion_server_auth_key_pub',
                            attrs: {},
                            content: authState.creds.noiseKey.public
                        },
                        {
                            tag: 'companion_platform_id',
                            attrs: {},
                            content: companionPlatformId
                        },
                        {
                            tag: 'companion_platform_display',
                            attrs: {},
                            content: isAndroidBrowser
                                ? `Chrome (Android ${browser[0]})`
                                : Utils_1.isIosBrowser(browser)
                                    ? 'Safari (Mac OS)'
                                    : `${knownName} (${knownOs})`
                        },
                        {
                            tag: 'link_code_pairing_nonce',
                            attrs: {},
                            content: Buffer.alloc(1)
                        }
                    ]
                }
            ]
        })
    }

    async function generatePairingKey(pairingCode) {
        const salt = crypto_1.randomBytes(32)
        const randomIv = crypto_1.randomBytes(16)
        const key = await Utils_1.derivePairingCodeKey(pairingCode, salt)
        const ciphered = Utils_1.aesEncryptCTR(authState.creds.pairingEphemeralKeyPair.public, key, randomIv)

        return Buffer.concat([salt, randomIv, ciphered])
    }

    const sendWAMBuffer = (wamBuffer) => {
        return query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                id: generateMessageTag(),
                xmlns: 'w:stats'
            },
            content: [
                {
                    tag: 'add',
                    attrs: {},
                    content: wamBuffer
                }
            ]
        })
    }

    ws.on('message', onMessageReceived)

    ws.on('open', async () => {
        try {
            await validateConnection()
        }
        catch (err) {
            logger.error({ err }, 'error in validating connection')
            end(err)
        }
    })

    ws.on('error', mapWebSocketError(end))

    ws.on('close', () => end(new boom_1.Boom('Connection Terminated', { statusCode: Types_1.DisconnectReason.connectionClosed })))

    // the server terminated the connection
    ws.on('CB:xmlstreamend', () => end(new boom_1.Boom('Connection Terminated by Server', { statusCode: Types_1.DisconnectReason.connectionClosed })))

    // Answer server-initiated pings (WAWebHandleStanzaCommon / WASmaxPingsServerPingRPC).
    // Unanswered server pings cause <stream:error><ping/></stream:error> kicks.
    ws.on('CB:iq,xmlns:urn:xmpp:ping', async (stanza) => {
        if (stanza.attrs.type !== 'get') {
            return
        }

        await sendNode({
            tag: 'iq',
            attrs: {
                to: stanza.attrs.from || WABinary_1.S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id || generateMessageTag()
            }
        }).catch(err => {
            logger.warn({ err, id: stanza.attrs.id }, 'failed to reply to server ping')
        })
    })

    // QR gen
    ws.on('CB:iq,type:set,pair-device', async (stanza) => {
        const iq = {
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'result',
                id: stanza.attrs.id,
            }
        }

        await sendNode(iq)

        const pairDeviceNode = WABinary_1.getBinaryNodeChild(stanza, 'pair-device')
        const refNodes = WABinary_1.getBinaryNodeChildren(pairDeviceNode, 'ref')
        const noiseKeyB64 = Buffer.from(creds.noiseKey.public).toString('base64')
        const identityKeyB64 = Buffer.from(creds.signedIdentityKey.public).toString('base64')

        let currentRef
        // the adv secret is read per render: companion_reg_refresh rotates it while a QR is shown
        const renderQR = (ref) => {
            const qr = [ref, noiseKeyB64, identityKeyB64, creds.advSecretKey].join(',')
            ev.emit('connection.update', { qr })
        }

        refreshPairingQR = () => {
            if (currentRef && ws.isOpen) {
                renderQR(currentRef)
            }
        }

        let qrMs = qrTimeout || 60000 // time to let a QR live

        const genPairQR = () => {
            if (!ws.isOpen) {
                return
            }

            const refNode = refNodes.shift()

            if (!refNode) {
                end(new boom_1.Boom('QR refs attempts ended', { statusCode: Types_1.DisconnectReason.timedOut }))
                return
            }

            currentRef = refNode.content.toString('utf-8')
            // set before the QR goes out: a listener may close the socket, which clears this timer
            qrTimer = setTimeout(genPairQR, qrMs)
            qrMs = qrTimeout || 20000 // shorter subsequent qrs
            renderQR(currentRef)
        }

        genPairQR()
    })

    // The server retires the registration material of an unpaired companion. WA Web
    // (WAWebHandleCompanionReqRefreshNotification) accepts it with a companion_reg_refresh or
    // pair-device-rotate-qr child, generates a new adv secret and re-renders the QR from it.
    // The ref on screen has not expired, so it is shown again rather than spending the next one.
    ws.on('CB:notification,type:companion_reg_refresh', (node) => {
        if (!WABinary_1.getBinaryNodeChild(node, 'companion_reg_refresh') && !WABinary_1.getBinaryNodeChild(node, 'pair-device-rotate-qr')) {
            logger.warn({ attrs: node.attrs }, 'companion_reg_refresh without an expected child, ignoring')
            return
        }

        // a paired session, or a pending pairing-code link, is verified against the current secret
        if (creds.me) {
            logger.debug('ignoring companion_reg_refresh: pairing already completed or in progress')
            return
        }

        creds.advSecretKey = crypto_1.randomBytes(32).toString('base64')
        ev.emit('creds.update', { advSecretKey: creds.advSecretKey })
        logger.info('rotated adv secret on companion_reg_refresh')
        refreshPairingQR?.()
    })

    // device paired for the first time
    // if device pairs successfully, the server asks to restart the connection
    ws.on('CB:iq,,pair-success', async (stanza) => {
        logger.debug('pair success recv')
        try {
            const { reply, creds: updatedCreds } = Utils_1.configureSuccessfulPairing(stanza, creds)
            logger.info({ me: updatedCreds.me, platform: updatedCreds.platform }, 'pairing configured successfully, expect to restart the connection...')

            ev.emit('creds.update', updatedCreds)
            ev.emit('connection.update', { isNewLogin: true, qr: undefined })

            await sendNode(reply)
        }

        catch (error) {
            logger.info({ trace: error.stack }, 'error in pairing')
            end(error)
        }
    })

    // login complete
    ws.on('CB:success', async (node) => {
        try {
            await uploadPreKeysToServerIfRequired()
            await sendPassiveIq('active')
        }
        catch (err) {
            logger.warn({ err }, 'failed to send initial passive iq');
        }
        if (closed) {
            // this connection ended while the login steps above were running
            return
        }

        logger.info('opened connection to WA')
        clearTimeout(qrTimer); // will never happen in all likelyhood -- but just in case WA sends success on first try
        ev.emit('creds.update', { me: { ...authState.creds.me, lid: node.attrs.lid } })
        connectionStatus = 'open'
        ev.emit('connection.update', { connection: 'open' })
        if (node.attrs.lid && authState.creds.me?.id) {
            const myLID = node.attrs.lid
            process.nextTick(async () => {
                try {
                    const myPN = authState.creds.me.id

                    // Store our own LID-PN mapping
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }])

                    // Create LID session for ourselves (whatsmeow pattern)
                    await signalRepository.migrateSession([myPN], myLID)
                    logger.info({ myPN, myLID }, 'Own LID session created successfully')
                }
                catch (error) {
                    logger.error({ error, lid: myLID }, 'Failed to create own LID session')
                }
            })
        }
    })

    ws.on('CB:stream:error', (node) => {
        logger.error({ node }, 'stream errored out')
        const { reason, statusCode } = Utils_1.getErrorCodeFromStreamError(node)

        end(new boom_1.Boom(`Stream Errored (${reason})`, { statusCode, data: node }))
    })

    // stream fail, possible logout
    ws.on('CB:failure', (node) => {
        const reason = +(node.attrs.reason || 500)

        end(new boom_1.Boom('Connection Failure', { statusCode: reason, data: node.attrs }))
    })

    ws.on('CB:ib,,downgrade_webclient', () => {
        end(new boom_1.Boom('Multi-device beta not joined', { statusCode: Types_1.DisconnectReason.multideviceMismatch }))
    })

    /**
     * The server delivers the offline catch-up one batch per offline_batch request and
     * holds the rest, live stanzas included, until asked again. WA Web
     * (WAWebOfflineHandler) asks for the next batch as soon as the previous one
     * has arrived, so keep asking until the offline end marker comes.
     */
    const requestOfflineBatch = async () => {
        offlineStanzasSinceRequest = 0
        try {
            await sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: Defaults_1.OFFLINE_BATCH_SIZE.toString() } }]
            })
        }
        catch (error) {
            logger.warn({ error }, 'failed to request offline batch')
            // the server holds everything after the current batch until it is asked again,
            // so a lost request would stall the catch-up while the socket stays open
            if (offlineCatchUpActive && !closed && ws.isOpen) {
                clearTimeout(offlineBatchTimer)
                offlineBatchTimer = setTimeout(() => {
                    offlineBatchTimer = undefined
                    if (offlineCatchUpActive && !closed) {
                        void requestOfflineBatch()
                    }
                }, Defaults_1.OFFLINE_BATCH_DEBOUNCE_MS)
            }
        }
    }

    const stopOfflineCatchUp = () => {
        offlineCatchUpActive = false
        offlineStanzasSinceRequest = 0
        clearTimeout(offlineBatchTimer)
        offlineBatchTimer = undefined
    }

    /** counts a stanza of the offline catch-up and asks for the next batch once the current one stops arriving */
    const noteOfflineStanza = (frame) => {
        if (!offlineCatchUpActive || frame.attrs?.offline === undefined) {
            return
        }
        offlineStanzasSinceRequest += 1
        clearTimeout(offlineBatchTimer)
        offlineBatchTimer = setTimeout(() => {
            offlineBatchTimer = undefined
            if (closed || !offlineCatchUpActive || !offlineStanzasSinceRequest) {
                return
            }
            logger.debug({ received: offlineStanzasSinceRequest }, 'requesting next offline batch')
            void requestOfflineBatch()
        }, Defaults_1.OFFLINE_BATCH_DEBOUNCE_MS)
    }

    ws.on('CB:ib,,offline_preview', async (node) => {
        logger.info({ attrs: WABinary_1.getBinaryNodeChild(node, 'offline_preview')?.attrs }, 'offline preview received')

        stopOfflineCatchUp()
        offlineCatchUpActive = true
        await requestOfflineBatch()
    })

    ws.on('CB:ib,,edge_routing', (node) => {
        const edgeRoutingNode = WABinary_1.getBinaryNodeChild(node, 'edge_routing')
        const routingInfo = WABinary_1.getBinaryNodeChild(edgeRoutingNode, 'routing_info')

        if (routingInfo?.content) {
            authState.creds.routingInfo = Buffer.from(routingInfo?.content)
            ev.emit('creds.update', authState.creds)
        }
    })

    process.nextTick(() => {
        if (closed) {
            return
        }

        if (creds.me?.id) {
            // start buffering important events
            // if we're logged in
            ev.buffer()
            didStartBuffer = true
        }

        connectionStatus = 'connecting'
        ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined })
    })

    // called when all offline notifs are handled
    ws.on('CB:ib,,offline', (node) => {
        stopOfflineCatchUp()
        const child = WABinary_1.getBinaryNodeChild(node, 'offline')
        const offlineNotifs = +(child?.attrs.count || 0)

        logger.info(`handled ${offlineNotifs} offline messages/notifications`)

        if (didStartBuffer) {
            didStartBuffer = false
            ev.flush()
            logger.trace('flushed events for initial buffer')
        }

        ev.emit('connection.update', { receivedPendingNotifications: true })
    })

    // update credentials when required
    ev.on('creds.update', update => {
        const name = update.me?.name

        // if name has just been received
        // most creds updates carry no name; a nameless <presence/> reads as
        // "available" and would override markOnlineOnConnect: false
        if (name && creds.me?.name !== name) {
            logger.debug({ name }, 'updated pushName')

            sendNode({
                tag: 'presence',
                attrs: { name }
            }).catch(err => {
                logger.warn({ trace: err.stack }, 'error in sending presence update on name change')
            })
        }

        Object.assign(creds, update)
    })

    if (printQRInTerminal) {
        Utils_1.printQRIfNecessaryListener(ev, logger)
    }

    /**
     * Fetches your account's standing when it comes to restrictions.
     * @returns Returns the state of the restrictions.
     */
    const fetchAccountReachoutTimelock = async () => {
        const queryResult = await mex_1.executeWMexQuery(
            {},
            Types_1.QueryIds.REACHOUT_TIMELOCK,
            Types_1.XWAPaths.xwa2_fetch_account_reachout_timelock,
            query,
            generateMessageTag
        )
        const result = {
            isActive: !!queryResult?.is_active,
            timeEnforcementEnds:
                queryResult?.time_enforcement_ends && queryResult?.time_enforcement_ends !== '0'
                    ? new Date(parseInt(queryResult.time_enforcement_ends, 10) * 1000)
                    : undefined,
            enforcementType: queryResult?.enforcement_type ?? Types_1.ReachoutTimelockEnforcementType.DEFAULT
        }
        // WAWebMexFetchReachoutTimelockJob treats an empty answer as an error, so don't report it as a lifted restriction
        if (queryResult) {
            ev.emit('connection.update', { reachoutTimeLock: result })
        }

        return result
    }

    const sock = {
        type: 'md',
        ws,
        ev,
        authState: { creds, keys },
        signalRepository,
        get user() {
            return authState.creds.me
        },
        decodeJid,
        /**
         * CONNECTION STABILITY: Expose connection health metrics so
         * consumers can implement their own health checks or monitoring.
         */
        get connectionHealth() {
            return {
                lastMessageReceived: lastDateRecv,
                consecutivePingFailures
            }
        },
        generateMessageTag,
        query,
        waitForMessage,
        waitForSocketOpen,
        sendRawMessage,
        sendNode,
        logout,
        end,
        onUnexpectedError,
        uploadPreKeys,
        uploadPreKeysToServerIfRequired,
        requestPairingCode,
        /** Current connection state ('connecting' | 'open' | 'close') — baileys-voip reads it. */
        getStatus: () => connectionStatus,
        /** Waits for the connection to WA to reach a state */
        waitForConnectionUpdate: Utils_1.bindWaitForConnectionUpdate(ev),
        sendWAMBuffer,
        executeUSyncQuery,
        onWhatsApp,
        fetchAccountReachoutTimelock,
        logger
    }

    return sock
}

/**
 * map the websocket error to the right type
 * so it can be retried by the caller
 * */
function mapWebSocketError(handler) {
    return (error) => {
        handler(new boom_1.Boom(`WebSocket Error (${error?.message})`, { statusCode: Utils_1.getCodeFromWSError(error), data: error }))
    }
}

module.exports = {
    makeSocket
}