"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const crypto_1 = require("crypto")
const url_1 = require("url")
const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const Client_1 = require("./Client")
const WAUSync_1 = require("../WAUSync")
const mex_1 = require("./mex")
const { LiveMap } = require("../Utils/live-map")
const { makeLibSignalRepository } = require("../Signal/libsignal")
const { storesMemberPairs } = require("../Signal/lid-mapping")
const { watchSessions } = require("../Utils/member-pairs")
const { flushEvents } = require("../Utils/flush-events")
const { MAX_USED_MESSAGE_WAIT_MS, registerReceiver, waitForDelivery, notifyDelivered } = require("../Utils/inbound-delivery")
const { AsyncLocalStorage } = require("async_hooks")

// #3595: pairing restarts the connection, often on a new socket. Only that exact device
// identity object proves this is the first login after pairing.
const newlyPairedDevices = new WeakSet()

// How long the server has to answer a keep-alive ping, on top of the interval (#3385)
const KEEP_ALIVE_ANSWER_MS = 5_000

// A keep-alive timer that is later than this shows that the process stood still or was asleep
const KEEP_ALIVE_LATE_MS = 1_000

// After a pause, how long each turn of the event loop is in which the answer is waited for
const KEEP_ALIVE_TURN_MS = 1_000

// Over how long the sockets of a process spread their checks after a pause
const KEEP_ALIVE_SPREAD_MS = 1_000

// How long each step of a login may take before the connection opens without it (#3450).
// WAWebPassiveModeManager goes on after this time too, even if a task still runs.
const LOGIN_STEP_TIMEOUT_MS = 60_000

// Connects to WA servers and performs: - simple queries (no retry mechanism, wait for connection establishment) - listen
// to messages and emit events - query phone connection
const makeSocket = (config) => {
    const { waWebSocketUrl, connectTimeoutMs, logger, auth: authState, printQRInTerminal, defaultQueryTimeoutMs, transactionOpts, qrTimeout, makeSignalRepository } = config
    // #3437: sanitize keep-alive interval (undefined/NaN/negative used to flood pings)
    // F25: floor as well as ceiling -- 1ms keepAlive was a ping flood
    const keepAliveIntervalMs = Number.isFinite(config.keepAliveIntervalMs) && config.keepAliveIntervalMs > 0 ? Math.min(Math.max(config.keepAliveIntervalMs, 5000), 2 ** 31 - 1) : 30000
    // 'chrome' | 'android' | 'iphone'; android follows creds.platform (smba = Business).
    const requested = typeof config.browser === 'string' ? config.browser.trim().toLowerCase() : ''
    const browser = authState?.creds?.registered || requested === 'iphone' || requested === 'ios'
        ? Utils_1.resolveBrowser(config.browser, authState?.creds?.platform, config.isBusiness)
        : Utils_1.resolveBrowser('chrome')

    // Current connection state for sock.getStatus() ('connecting' | 'open' | 'close').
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
    // #3544: creds.update listeners must not inherit a key transaction's context
    const emitOutsideTransaction = AsyncLocalStorage.snapshot()
    let reportedOfflineEnd = false

    // callbacks to abort in-flight waiters (waitForMessage, waitForSocketOpen, awaitNextMessage) when the connection ends;
    // end() removes every ws listener, so 'close'/'error' alone would leave them hanging
    const pendingWaiterAborts = new LiveMap()

    const abortPendingWaiters = (error) => {
        for (const abort of [...pendingWaiterAborts.keys()]) {
            abort(error)
        }
    }

    // Wait for a message with a certain tag to be received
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
                    connectionError ??= (typeof err !== 'number' && err) || new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
                    reject(connectionError)
                }
                onAbort = () => {
                    reject(new boom_1.Boom('Query Cancelled', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                }
                pendingWaiterAborts.set(onErr, true)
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

    // send a query, and wait for its response. auto-generates message ID if not provided
    const query = async (node, timeoutMs, signal) => {
        if (!node.attrs.id) {
            node.attrs.id = generateMessageTag()
        }

        const msgId = node.attrs.id
        const controller = new AbortController()
        if (signal) {
            if (signal.aborted) controller.abort()
            else signal.addEventListener('abort', () => controller.abort(), { once: true })
        }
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
                content: [...(user.tcToken ? [{ tag: 'tctoken', attrs: {}, content: user.tcToken }] : []), ...usyncQuery.protocols.map(a => a.getUserElement(user)).filter(a => a !== null)]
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
        // #3648: privacy tokens on lookup when the server enables web_usync_privacy_hints (40287)
        const lookupFlag = sock?.serverProps?.privacyTokenOnLookup ??
            ['1', 'true'].includes(String(authState.creds?.serverProps?.values?.['40287'] ?? ''))
        const lookupJids = items.filter(i => typeof i === 'string' && i.includes('@')).map(i => WABinary_1.jidNormalizedUser(i.trim()))
        const lookupTokens = lookupFlag && lookupJids.length
            ? await Utils_1.readTcTokens({ authState, signalRepository, serverProps: sock?.serverProps }, lookupJids, logger)
            : undefined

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
                    lidQuery.withUser(new WAUSync_1.USyncUser().withId(trimmed).withLid(trimmed).withTcToken(lookupTokens?.get(WABinary_1.jidNormalizedUser(trimmed))))
                } else {
                    if (!contactEnabled) {
                        contactEnabled = true
                        usyncQuery.withContactProtocol()
                    }
                    const phone = `+${trimmed.replace('+', '').split('@')[0]?.split(':')[0]}`
                    usyncQuery.withUser(new WAUSync_1.USyncUser().withPhone(phone).withTcToken(lookupTokens?.get(WABinary_1.jidNormalizedUser(trimmed.includes('@') ? trimmed : `${phone.slice(1)}@s.whatsapp.net`))))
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
                        await learnLIDMappings(lidOnly.map(a => ({ pn: a.id, lid: a.lid })))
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
                        await learnLIDMappings(mappings)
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
                        await learnLIDMappings(mappings)
                    }
                }
            } catch (err) {
                logger?.error?.({ err }, 'Error querying username presence via USync')
            }
        }

        return output
    }

    const ws = new Client_1.WebSocketClient(url, config)
    const { emit: ownEmit } = ws

    // F8: a connect() rejection (bad URL, constructor throw) must become a connection.update close via end(), not an
    // unhandled rejection.
    let cancelDeliveryWait
    const startConnect = () => ws.connect().catch(err => { try { void end(err) } catch { logger.error({ err }, 'error connecting websocket') } })
    // #3591: replacement socket waits for previous delivery with same creds
    cancelDeliveryWait = waitForDelivery(authState?.creds, null, () => { cancelDeliveryWait = undefined; if (!closed) startConnect() })
    if (!cancelDeliveryWait) startConnect()
    const ev = Utils_1.makeEventBuffer(logger)

    // Count held-event work synchronously (#3414): end() reports the close at once when nothing is held, and only waits when
    // a message that is still being processed must reach the app first.
    let heldEventCount = 0
    if (typeof ev.hold === 'function') {
        const holdEvents = ev.hold.bind(ev)
        ev.hold = () => {
            heldEventCount++
            const release = holdEvents()
            let released = false
            return () => {
                if (released) {
                    return
                }
                released = true
                heldEventCount = Math.max(0, heldEventCount - 1)
                release()
                notifyDelivered(deliveryReceiver)
            }
        }
    }

    const deliveryReceiver = { hasPending: () => heldEventCount > 0, waiters: undefined }
    const unregisterReceiver = registerReceiver(authState?.creds, deliveryReceiver)
    // ephemeral key pair used to encrypt/decrypt communication. Unique for each connection
    const ephemeralKeyPair = Utils_1.Curve.generateKeyPair()

    // WA noise protocol wrapper
    const noise = Utils_1.makeNoiseHandler({
        keyPair: ephemeralKeyPair,
        NOISE_HEADER: Defaults_1.NOISE_WA_HEADER,
        logger,
        routingInfo: authState?.creds?.routingInfo,
        certificateRoot: config.noiseCertificateRoot
    })

    const { creds } = authState

    const keys = Utils_1.addTransactionCapability(authState.keys, logger, transactionOpts)
    // tells the pairs the store reports as saved from the ones others emit, which still have to be saved
    const savedLidMappings = new WeakSet()
    const onLidMappingUpdate = (mapping) => {
        savedLidMappings.add(mapping)
        ev.emit('lid-mapping.update', mapping)
    }
    const signalRepository = makeSignalRepository({ creds, keys }, onWhatsApp, logger, onLidMappingUpdate, {
        strictIdentity: config.strictIdentity === true,
        onIdentityChange: (change) => ev.emit('identity.changed', change)
    })
    const { pnsWithSession: preflight, migrateSession: migrate } = signalRepository

    const storeExternalMapping = async (lid, pn) => {
        try {
            await signalRepository.lidMapping.storeLIDPNMappings([{ lid, pn }], { emit: false })
        } catch (err) {
            logger.warn({ err, lid, pn }, 'Failed to store LID-PN mapping')
        }
    }

    ev.on('lid-mapping.update', (mapping) => {
        if (savedLidMappings.delete(mapping)) return
        const { lid, pn } = mapping || {}
        void storeExternalMapping(lid, pn)
    })

    // #3444: saves the pairs a reply or notification carried, moving each new
    // contact's session to its LID first (#3397). Moving a session needs its
    // own commit before exposing the new alias.
    const moveSessions = async (newPairs, confirmDevices = true) => {
        const { lidMapping } = signalRepository
        let moved = false
        const newPns = newPairs.map(({ pn }) => pn)
        // a group can have thousands of members, few of them with a session
        const toMigrate = new Set(
            newPns.length ? ((await signalRepository.pnsWithSession?.(newPns, { confirmDevices })) ?? newPns) : []
        )
        for (const { lid, pn } of newPairs) {
            if (!toMigrate.has(pn)) continue
            const { migrated } = await signalRepository.migrateSession([pn], lid)
            // Saved right after the move, as the moved session is only found through its pair. An outer
            // transaction would let a concurrent decrypt overwrite the session (see relayMessage).
            if (migrated) {
                moved = true
                await lidMapping.storeLIDPNMappings([{ lid, pn }]).catch(err => {
                    // the store after the loop tries this pair again
                    logger.warn({ err, lid, pn }, 'failed to store the LID mapping of a migrated session')
                })
            }
        }
        return moved
    }

    const saveAndMove = async (pairs) => {
        const { lidMapping } = signalRepository
        if (pairs.length > 2 && storesMemberPairs(lidMapping)) {
            const fresh =
                makeSignalRepository === makeLibSignalRepository &&
                signalRepository.pnsWithSession === preflight &&
                signalRepository.migrateSession === migrate
            return lidMapping.storeLIDPNMappings(pairs, { moveSessions, fresh })
        }
        // A custom repository may implement neither batching nor a session preflight.
        const known = lidMapping.getLIDsForPNs
            ? await lidMapping.getLIDsForPNs(pairs.map(({ pn }) => pn), { useUSync: false })
            : (await Promise.all(pairs.map(async ({ pn }) => {
                const lid = await lidMapping.getLIDForPN(pn, { useUSync: false }).catch(() => null)
                return lid ? { pn, lid } : undefined
            }))).filter(Boolean)
        const lidUsers = new Map(known?.map(({ pn, lid }) => [WABinary_1.jidDecode(pn)?.user, WABinary_1.jidDecode(lid)?.user]))
        // received messages only migrate the session of a pair that isn't saved yet
        const newPairs = pairs.filter(({ lid, pn }) => lidUsers.get(WABinary_1.jidDecode(pn)?.user) !== WABinary_1.jidDecode(lid)?.user)
        await moveSessions(newPairs, false)
        await lidMapping.storeLIDPNMappings(pairs)
    }

    /** the numbers with a saved pair whose session still has to move to the LID */
    const unmoved = new Set()

    const savePairsNow = async (pairs) => {
        const changed = await watchSessions(keys, () => saveAndMove(pairs))
        if (!changed.size && !unmoved.size) return
        // A message may have saved a session under a number after the check and before the pair was there. If it is still
        // being saved, the move waits for it. A move that fails is tried again with the next list that has the number.
        const pns = new Set(pairs.map(({ pn }) => pn))
        for (const pn of pns) if (changed.has(WABinary_1.jidDecode(pn)?.user ?? '')) unmoved.add(pn)
        const moves = [...pns]
            .filter(pn => unmoved.has(pn))
            .map(async pn => {
                const lid = await signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false })
                if (lid) await signalRepository.migrateSession([pn], lid)
                unmoved.delete(pn)
            })
        // All at once, so one that fails doesn't keep the others from moving. The list waits for all of them, as a
        // transaction around it would lose what is moved after its end.
        for (const move of await Promise.allSettled(moves)) if (move.status === 'rejected') throw move.reason
    }

    // A later list must see the aliases committed by the previous list. Never put
    // session migration inside the mapping transaction.
    let savingPairs
    const savePairs = async (pairs) => {
        if (!pairs?.length) return
        // A caller already in a transaction may hold a lock an earlier save needs.
        if (keys.isInTransaction()) return savePairsNow(pairs)
        const save = () => savePairsNow(pairs)
        const pending = savingPairs ? savingPairs.then(save, save) : save()
        savingPairs = pending
        try {
            await pending
        } finally {
            if (savingPairs === pending) savingPairs = undefined
        }
    }

    const learnLIDMappings = savePairs

    // when the last frame arrived, by Date.now() (#3448); framesReceived tells two frames in one millisecond apart
    let lastDateRecv
    let framesReceived = 0
    let epoch = 1
    let keepAliveReq
    const pingTimers = new Set()
    // bumped on every (re)start, so timers of an older keep-alive run cannot end the connection
    let keepAliveGeneration = 0
    let qrTimer
    // re-renders the pairing QR on screen, set while a QR flow is live on this connection
    let refreshPairingQR
    // true between the offline_preview and the offline end marker of the current connection
    let offlineCatchUpActive = false
    // offline stanzas received since the last offline_batch request
    let offlineStanzasSinceRequest = 0
    let offlineBatchTimer

    // consecutive keep-alive failures, exposed via connectionHealth; reset by any ping answer
    let consecutivePingFailures = 0

    // A failed write means the connection is gone: keep the error, add the status callers check (#3373).
    const toConnectionClosedError = (err) => {
        const statusCode = Types_1.DisconnectReason.connectionClosed
        if (boom_1.isBoom?.(err)) {
            return err
        }
        return err instanceof Error
            ? boom_1.boomify(err, { statusCode })
            : new boom_1.Boom('Connection Closed', { statusCode, data: err })
    }

    // send a raw buffer
    const sendRawInternal = async (data, isHandshake = false) => {
        // #3551: a raw send during the handshake corrupts login; only the handshake itself may send
        if (!isHandshake && !noise.isFinished) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }
        if (!ws.isOpen) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        const bytes = noise.encodeFrame(data)
        // #3503: no stack is kept for a write that succeeds (promiseTimeout captured one on every call); the timeout error is
        // created after the wait, where its stack still names the waiting callers.
        let timer
        try {
            const written = await new Promise((resolve, reject) => {
                const wait = Number(connectTimeoutMs)
                if (Number.isFinite(wait) && wait > 0) {
                    timer = setTimeout(() => resolve(false), Math.min(wait, 2147483647))
                }
                ws.send(bytes, err => {
                    if (err) {
                        reject(toConnectionClosedError(err))
                    }
                    else if (ws.hasFailed) {
                        // the system took the bytes, but the connection was already lost
                        reject(new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed }))
                    }
                    else {
                        resolve(true)
                    }
                })
            })
            if (!written) {
                throw new boom_1.Boom('Timed Out', {
                    statusCode: Types_1.DisconnectReason.timedOut,
                    data: { stack: new Error('the write did not finish in time').stack }
                })
            }
        }
        finally {
            clearTimeout(timer)
        }
    }

    // send a binary node
    const sendNode = async (frame) => {
        // before the handshake finishes encodeFrame would send the node
        // unencrypted and report success while WhatsApp drops it (#3389)
        if (logger.level === 'trace') {
            // F24: tag only -- the full stanza carries message content,
            // JIDs and pairing material into any debug log
            logger.trace({ tag: frame?.tag, msg: 'xml send' })
        }
        if (!noise.isFinished) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }

        const buff = WABinary_1.encodeBinaryNode(frame)

        return sendRawInternal(buff)
    }

    // log & process any unexpected errors
    const onUnexpectedError = (err, msg) => {
        logger.error({ err }, `unexpected error in '${msg}'`)
    }

    // await the next incoming message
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
            pendingWaiterAborts.set(onAbort, true)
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
            sendRawInternal(sendMsg, true).catch(onClose)
        }

        return result
    }

    const validateConnection = async () => {
        let helloMsg = {
            clientHello: { ephemeral: ephemeralKeyPair.public }
        }

        helloMsg = WAProto_1.proto.HandshakeMessage.fromObject(helloMsg)
        logger.info({ browser }, 'connected to WA')

        const init = WAProto_1.proto.HandshakeMessage.encode(helloMsg).finish()
        const result = await awaitNextMessage(init)
        const handshake = WAProto_1.proto.HandshakeMessage.decode(result)

        logger.trace('handshake recv from WA')

        const keyEnc = await noise.processHandshake(handshake, creds.noiseKey)
        let node

        // Interrupted phone-code pairing (#3104): a pairing code with no account/signal identities was never linked, so
        // re-register instead of trying to log in.
        const pendingPairing = !!creds.pairingCode && !creds.account && !creds.signalIdentities?.length
        if (!creds.me || pendingPairing) {
            node = Utils_1.generateRegistrationNode(creds, config)
            logger.info('not logged in, attempting registration...')
        }

        else {
            node = Utils_1.generateLoginNode(creds.me.id, config)
            logger.info('logging in...')
        }
        const payloadEnc = noise.encrypt(WAProto_1.proto.ClientPayload.encode(node).finish())

        await sendRawInternal(WAProto_1.proto.HandshakeMessage.encode({
            clientFinish: {
                static: keyEnc,
                payload: payloadEnc,
            },
        }).finish(), true)
        await noise.finishInit()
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

    // #3450: an upload belongs to its connection. This fork's socket is single-connection and
    // terminal, so `closed` is the generation: after end() the old upload sends nothing more and
    // a new socket makes its own check instead of waiting for it.
    const currentConnection = () => (closed ? undefined : 1)

    let preKeyCheckTimer

    // Each upload without a confirmation leaves a batch in the store, so the uploads Baileys
    // starts by itself wait after one (#3450); if this connection lasts that long, it checks the
    // keys again. If the server was only busy there is nothing to wait for, but the next try
    // should not follow at once.
    const checkPreKeysLater = () => {
        // the next login looks at the pause again, and a timer would keep the process alive
        if (currentConnection() === undefined) return
        const wait = Utils_1.getPreKeyUploadWait(creds) || Utils_1.MIN_PREKEY_UPLOAD_PAUSE_SECONDS
        clearTimeout(preKeyCheckTimer)
        preKeyCheckTimer = setTimeout(() => {
            uploadPreKeysToServerIfRequired()
                .then(() => digestKeyBundle())
                .catch(err => logger.warn({ err }, 'failed to check the pre-keys again'))
        }, wait * 1000)
        preKeyCheckTimer.unref?.()
    }

    // The upload that runs now. It stops when its connection ends or another upload starts.
    let preKeyUpload

    // the upload that others can wait for, so not one of an ended connection or past its time limit
    const joinablePreKeyUpload = () =>
        preKeyUpload && !closed && !preKeyUpload.timedOut ? preKeyUpload : undefined

    // Generates and uploads a batch of one-time pre-keys. Only one upload runs at a time: a call
    // made while one is in flight waits for it instead of starting another. An explicit call is
    // never held back by the unconfirmed-upload pause; its confirmation ends the pause (#3450).
    const uploadPreKeys = async (count = Defaults_1.INITIAL_PREKEY_COUNT) => {
        await (joinablePreKeyUpload()?.promise ?? startPreKeyUpload(count))
    }

    // Starts an upload, or a repair (#3397), which leaves the IDs behind that the server may
    // know with other keys. A repair is tried again only while its connection and the signed
    // key it sent are current.
    const startPreKeyUpload = async (count, isRepair = false) => {
        if (closed) {
            throw new boom_1.Boom('Connection Closed', { statusCode: Types_1.DisconnectReason.connectionClosed })
        }
        // WAWebHandlePreKeyLow remembers it too: when this upload is interrupted, the next login
        // has to repeat it. Keys an earlier release left unconfirmed count as uploaded, like in
        // WAWebUploadPreKeysJob (#3450).
        if (!creds.pendingPreKeyUpload) {
            ev.emit('creds.update', {
                pendingPreKeyUpload: {},
                firstUnuploadedPreKeyId: creds.nextPreKeyId
            })
        }
        const upload = { promise: Promise.resolve(), timedOut: false }
        preKeyUpload = upload
        const isCurrent = () => preKeyUpload === upload && !closed
        // the store can take longer than the connection lasts, and the next login makes its own check
        const assertCurrent = () => {
            if (!isCurrent()) {
                throw new boom_1.Boom('connection changed or another pre-key upload started', {
                    statusCode: Types_1.DisconnectReason.connectionClosed
                })
            }
        }

        const makeNode = () =>
            keys.transaction(async () => {
                logger.debug({ requestedCount: count }, 'generating pre-keys with requested count')
                // In this transaction, so no other allocation can put nextPreKeyId back. The node is made from the live creds, as the
                // signed key can change while the keys are made.
                assertCurrent()
                if (isRepair) {
                    // #3413: a waiting batch with a missing key (its save failed) can't be sent again whole, so the repair starts at a
                    // random ID like the others
                    const { nextPreKeyId, firstUnuploadedPreKeyId: first } = creds
                    const waiting = nextPreKeyId - first >= count
                        ? await Utils_1.getPreKeys(keys, first, first + count)
                        : {}
                    assertCurrent()
                    const firstUnuploadedPreKeyId = Object.keys(waiting).length === count ? first : nextPreKeyId
                    emitOutsideTransaction(() => ev.emit('creds.update', Utils_1.reserveRepairPreKeyIds({ ...creds, firstUnuploadedPreKeyId }, count)))
                }
                const result = await Utils_1.getNextPreKeysNode({ creds, keys }, count)
                assertCurrent()
                // Advance nextPreKeyId immediately so generated ids are never reused.
                emitOutsideTransaction(() => ev.emit('creds.update', result.update))
                return result
            }, creds?.me?.id || 'upload-pre-keys')

        const makeAndSend = async () => {
            for (let retryCount = 0; ; retryCount++) {
                assertCurrent()
                const { node, uploadedUpdate } = await makeNode()
                // the next login makes its own check
                if (!ws.isOpen) {
                    throw new boom_1.Boom('socket closed mid-upload, deferring to reconnect', {
                        statusCode: Types_1.DisconnectReason.connectionClosed
                    })
                }
                assertCurrent()
                logger.info({ count, retryCount, isRepair }, 'uploading pre-keys')
                // the signed key can have changed since the node was made, while the keys were saved
                const { signedPreKey, firstUnuploadedPreKeyId, pendingPreKeyUpload } = creds
                const isSentKeyCurrent = () => isCurrent() && creds.signedPreKey === signedPreKey
                // WAWebUploadPreKeysJob counts the keys as uploaded before it sends them too, so
                // without an answer the next upload makes new ones instead of re-offering a batch
                // the server may already hold (#3450). A retry receipt can have moved the ID
                // further in the meantime; never move it back.
                const sentAt = Utils_1.unixTimestampSeconds()
                const sentUpdate = {
                    firstUnuploadedPreKeyId: Math.max(
                        firstUnuploadedPreKeyId,
                        uploadedUpdate?.firstUnuploadedPreKeyId ?? firstUnuploadedPreKeyId
                    ),
                    pendingPreKeyUpload: { since: (pendingPreKeyUpload && pendingPreKeyUpload.since) || sentAt, sentAt }
                }
                ev.emit('creds.update', sentUpdate)
                try {
                    const content = node.content.map(child =>
                        child.tag === 'skey' ? Utils_1.xmppSignedPreKey(signedPreKey) : child
                    )
                    await query({ ...node, content })
                    logger.info({ count }, 'uploaded pre-keys successfully')
                    // a newer upload is still waiting for its own confirmation: only the newest
                    // upload's confirmation clears the pending mark and the pause
                    if (preKeyUpload === upload) {
                        clearTimeout(preKeyCheckTimer)
                        ev.emit('creds.update', {
                            pendingPreKeyUpload: false,
                            // a repair is done only if the server confirmed the keys that are current now
                            ...(isRepair && isSentKeyCurrent() && {
                                lastPreKeyRepairTimestamp: Utils_1.unixTimestampSeconds()
                            })
                        })
                    }
                    return
                }
                catch (uploadError) {
                    logger.error({ uploadError: String(uploadError), count }, 'Failed to upload pre-keys to server')
                    // The server was too busy to look at the keys (429/503 in the iq error), so
                    // they stay for the next try; after any other failure they don't (#3450).
                    const code = uploadError?.data
                    if ((code !== 429 && code !== 503) || !isCurrent()) throw uploadError
                    if (creds.firstUnuploadedPreKeyId === sentUpdate.firstUnuploadedPreKeyId) {
                        ev.emit('creds.update', {
                            firstUnuploadedPreKeyId,
                            pendingPreKeyUpload: pendingPreKeyUpload && { ...pendingPreKeyUpload }
                        })
                    }
                    if (retryCount >= 3 || upload.timedOut) throw uploadError
                    const backoffDelay = 1000 * Math.pow(2, retryCount)
                    logger.info(`Retrying pre-key upload in ${backoffDelay}ms`)
                    await new Promise(resolve => setTimeout(resolve, backoffDelay))
                    // a repair of an earlier signed key would send an old bundle
                    if (upload.timedOut || (isRepair && !isSentKeyCurrent())) throw uploadError
                }
            }
        }

        // Timeout protection: it ends the wait and the retries, but when the store is slow the
        // keys are still sent once it is done, and the pending mark covers the lost confirmation.
        let uploadTimer
        const work = makeAndSend()
            .catch(err => {
                if (isCurrent()) checkPreKeysLater()
                throw err
            })
            .finally(() => {
                clearTimeout(uploadTimer)
                if (preKeyUpload === upload) preKeyUpload = undefined
            })
        const timeout = new Promise((_, reject) => {
            uploadTimer = setTimeout(() => {
                upload.timedOut = true
                reject(new boom_1.Boom('Pre-key upload timeout', { statusCode: 408 }))
            }, Defaults_1.UPLOAD_TIMEOUT)
            uploadTimer.unref?.()
        })
        upload.promise = Promise.race([work, timeout])
        await upload.promise
    }

    // uploads a batch of its own: one already on its way was made before the mismatch was known.
    // Never held back by an earlier connection's upload; the unconfirmed pause defers it (#3450).
    const repairPreKeys = async (isStillNeeded) => {
        for (let running; (running = joinablePreKeyUpload()); ) await running.promise.catch(() => {})
        if (!isStillNeeded()) return
        if (Utils_1.getPreKeyUploadWait(creds)) checkPreKeysLater()
        else await startPreKeyUpload(Defaults_1.INITIAL_PREKEY_COUNT, true)
    }

    // Compares the keys the server holds for this device with ours, and
    // uploads new ones when they differ (#3397)
    const digestKeyBundle = Utils_1.makePreKeyDigestCheck({
        creds,
        saveCreds: update => ev.emit('creds.update', update),
        keys,
        logger,
        query,
        repairPreKeys,
        getConnection: currentConnection
    })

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
        // even if there are enough keys now: a server request is ignored during the pause,
        // so the keys are checked again when it ends (#3450)
        if (Utils_1.getPreKeyUploadWait(creds)) checkPreKeysLater()
        try {
            // #3595: a just-paired device has no keys on the server yet, so its first login
            // uploads directly without asking for the count (WAWebRegisterPassiveTasks).
            // Only the account object of that pairing allows this, and only once; a restored
            // account (different object) or already-allocated pre-keys ask for the count.
            const firstUpload = !!creds.account &&
                newlyPairedDevices.delete(creds.account) &&
                creds.nextPreKeyId === 1 &&
                creds.firstUnuploadedPreKeyId === 1
            const preKeyCount = firstUpload ? 0 : await getAvailablePreKeysOnServer()
            // #3439: a low count already requires upload; only consult the
            // local current pre-key when its absence could change that.
            const lowServerCount = preKeyCount <= Defaults_1.MIN_PREKEY_COUNT
            // The server can ask for keys while it has more than the minimum, so an upload it
            // didn't confirm is repeated once it has less than half a batch. If it has more,
            // only the confirmation got lost (#3450).
            const isUploadMissing = !!creds.pendingPreKeyUpload && preKeyCount < Defaults_1.INITIAL_PREKEY_COUNT / 2
            let missingCurrentPreKey = false
            let currentPreKeyId = 0
            if (!lowServerCount && !isUploadMissing) {
                const { exists: currentPreKeyExists, currentPreKeyId: verifiedPreKeyId } = await verifyCurrentPreKeyExists()
                currentPreKeyId = verifiedPreKeyId
                missingCurrentPreKey = !currentPreKeyExists && currentPreKeyId > 0
                logger.info(`Current prekey ID: ${currentPreKeyId}, exists in storage: ${currentPreKeyExists}`)
            }
            logger.info(`${preKeyCount} pre-keys found on server`)
            const shouldUpload = lowServerCount || missingCurrentPreKey || isUploadMissing

            if (shouldUpload) {
                const reasons = []
                if (lowServerCount)
                    reasons.push(`server count low (${preKeyCount})`)
                if (missingCurrentPreKey)
                    reasons.push(`current prekey ${currentPreKeyId} missing from storage`)
                if (isUploadMissing)
                    reasons.push('an earlier upload was not confirmed')
                if (closed) return
                if (Utils_1.getPreKeyUploadWait(creds)) {
                    logger.info({ preKeyCount }, 'the last pre-key upload got no confirmation, waiting before the next one')
                    return
                }
                logger.info(`Uploading PreKeys due to: ${reasons.join(', ')}`)
                await uploadPreKeys()
            }
            else {
                logger.info(`PreKey validation passed - Server: ${preKeyCount}`)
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

    // Emits one event for a frame. A listener that throws is logged, so it can't stop the frame from reaching the other
    // events, or take down the process.
    const emitFrameEvent = (event, frame) => {
        try {
            return ws.emit(event, frame)
        } catch (err) {
            logListenerError(err, event)
            return true
        }
    }

    const handleFrame = (frame) => {
        lastDateRecv = Date.now()
        framesReceived++

        if (!(frame instanceof Uint8Array)) {
            noteOfflineStanza(frame)
        }

        let anyTriggered = false
        anyTriggered = emitFrameEvent('frame', frame)
        // if it's a binary node
        if (!(frame instanceof Uint8Array)) {
            const msgId = frame.attrs.id
            if (logger.level === 'trace') {
                logger.trace({ tag: frame.tag, msg: 'recv xml' })
            }
            // Check if this is a response to a message we sent
            anyTriggered = emitFrameEvent(`${Defaults_1.DEF_TAG_PREFIX}${msgId}`, frame) || anyTriggered
            // Check if this is a response to a message we are expecting
            const l0 = frame.tag
            const l1 = frame.attrs || {}
            const l2 = Array.isArray(frame.content) ? frame.content[0]?.tag : ''
            // Most attributes interest no listener, and making three names for each costs more than all the rest here.
            // A bot that replaced `ws.emit` may look for any name there, or hold frames back, so it still gets every one. (#3448)
            let watched = ws.emit === ownEmit ? Client_1.getWatchedAttributes(l0) : undefined
            for (const key of watched?.size === 0 ? [] : Object.keys(l1)) {
                // with one of these in it, a listener's name doesn't tell where the attribute ends
                if (watched && !watched.has(key) && !key.includes(':') && !key.includes(',')) continue
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]},${l2}`, frame) || anyTriggered
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}:${l1[key]}`, frame) || anyTriggered
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},${key}`, frame) || anyTriggered
                // one of these listeners can have replaced `ws.emit`, or added one too many to remember
                if (ws.emit !== ownEmit || Client_1.isEveryNameWatched) watched = undefined
            }
            if (!watched || watched.has('')) {
                anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0},,${l2}`, frame) || anyTriggered
            }
            anyTriggered = emitFrameEvent(`${Defaults_1.DEF_CALLBACK_PREFIX}${l0}`, frame) || anyTriggered
            if (!anyTriggered && logger.level === 'debug') {
                logger.debug({ unhandled: true, msgId, fromMe: false, tag: frame.tag }, 'communication recv')
            }
        }
    }

    const onMessageReceived = async (data) => {
        const wasClosed = closed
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
            // the frame can be from a connection that has ended meanwhile, which says nothing about the current one (#3522)
            if (!wasClosed && !closed) void end(err)
        }
    }

    // These events were already acked, so the server won't send them again on the next connection
    const releaseBufferedEvents = () => {
        didStartBuffer = false
        try {
            flushEvents(ev, logger)
        }
        catch (err) {
            // a listener threw; the close still has to be reported
            logger.error({ err }, 'error in releasing buffered events')
        }
    }

    // The one in-flight end() (H4): a second call while the websocket is still closing returns this same promise instead of
    // resolving early, and the first error wins.
    let endPromise

    const end = (error) => {
        if (endPromise) {
            logger.trace({ trace: error?.stack }, 'connection already closed')
            return endPromise
        }

        closed = true
        cancelDeliveryWait?.(); cancelDeliveryWait = undefined
        let resolveEnd
        endPromise = new Promise(resolve => { resolveEnd = resolve })

        logger.info({ trace: error?.stack }, error ? 'connection errored' : 'connection closed')

        // keepAliveReq is the ping interval, or a check-after-pause timeout
        clearInterval(keepAliveReq)
        clearTimeout(keepAliveReq)
        // F25: ping timeout timers were untracked and kept the process
        // (and a dead socket's closures) alive after end()
        for (const timer of pingTimers) clearTimeout(timer)
        pingTimers.clear()
        clearTimeout(qrTimer)
        clearTimeout(preKeyCheckTimer)
        // the QR on screen belonged to this connection; the next one gets its own from pair-device
        refreshPairingQR = undefined
        stopOfflineCatchUp()

        // CONNECTION STABILITY: Reset failure counter so it doesn't carry over.
        consecutivePingFailures = 0

        // settle every waiter before the listeners they rely on are removed below
        abortPendingWaiters(error)

        // CONNECTION STABILITY: Remove ALL listeners from the WebSocket, not just 'close', 'open', 'message'. CB: prefixed
        // listeners hold closures over the entire socket scope and prevent garbage collection.
        ws.removeAllListeners()

        // Flush pending buffered events before closing; a throwing listener must not block the close event below.
        releaseBufferedEvents()

        // Start closing the websocket now (so a reconnect on the same client sees CLOSING and queues behind it), and await it in
        // the returned promise, raced against 5s so a stuck TCP socket cannot hang end() forever (H4).
        const wsClosed = (async () => {
            let timer
            try {
                await Promise.race([
                    ws.close(),
                    new Promise(resolve => {
                        timer = setTimeout(resolve, 5000)
                        timer.unref?.()
                    })
                ])
            }
            catch { }
            finally {
                clearTimeout(timer)
            }
        })()

        const emitClose = () => {
            connectionStatus = 'close'
            try {
                ev.emit('connection.update', {
                    connection: 'close',
                    lastDisconnect: {
                        error,
                        date: new Date()
                    }
                })
            }
            catch (err) {
                // a throwing listener must not stop the teardown below
                logger.error({ err }, 'error in connection.update close listener')
            }
        }

        ;(async () => {
            try {
                // #3414: a message still being processed reaches the app before the close is reported; the close waits up to 2s for it.
                // With nothing held the close is reported synchronously, in the same turn as end() (#3317/#3397).
                if (heldEventCount > 0) {
                    await ev.waitForHeldEvents?.(MAX_USED_MESSAGE_WAIT_MS)
                }
                emitClose()
                await wsClosed
            }
            catch (err) {
                logger.error({ err }, 'error while ending connection')
            }
            finally {
                try {
                    // CONNECTION STABILITY: Release noise handler encryption buffers and state.
                    noise.destroy()
                }
                catch { }
                try {
                    // CONNECTION STABILITY: Remove all ev.on() listeners to allow GC.
                    // (Delayed by the event buffer itself while holds remain.)
                    ev.removeAllListeners()
                }
                catch { }
                unregisterReceiver()
                notifyDelivered(deliveryReceiver)
                resolveEnd()
            }
        })()

        // Synchronous close report when nothing is held: the async block
        // above runs synchronously up to emitClose() in that case.
        return endPromise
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
            pendingWaiterAborts.set(onAbort, true)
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

    // Keep-alive (#3385): a ping is answered within the interval plus KEEP_ALIVE_ANSWER_MS, and silence past that ends the
    // connection — unless the process stood still (blocked event loop, sleep), which a late timer shows.
    const startKeepAliveRequest = () => {
        clearInterval(keepAliveReq)
        const generation = ++keepAliveGeneration
        const isCurrent = () => generation === keepAliveGeneration && !closed
        let lastTick = Date.now()
        let pausedAt = -Infinity
        let isChecking = false

        // Whether the process stood still or was asleep until now or just before. A late timer shows it
        const wasPaused = (dueAt) => {
            const now = Date.now()
            if (now - dueAt > KEEP_ALIVE_LATE_MS) pausedAt = now
            return now - pausedAt < KEEP_ALIVE_ANSWER_MS
        }

        const endLostConnection = (reason) => {
            if (!isCurrent()) return
            consecutivePingFailures++
            logger.error({ trace: reason instanceof Error ? reason.stack : reason }, 'keep alive failed')
            void end(new boom_1.Boom('Connection was lost', { statusCode: Types_1.DisconnectReason.connectionLost }))
        }

        // Resolves with any reply, even an error one, as that shows the connection works. So this doesn't use query()
        const sendPing = async (signal) => {
            const id = generateMessageTag()
            const answer = waitForMessageInternal(id, 0, signal)
            const writeDueAt = Date.now() + (connectTimeoutMs || Infinity)
            let isAnswered = false
            sendNode({
                tag: 'iq',
                attrs: { id, to: WABinary_1.S_WHATSAPP_NET, type: 'get', xmlns: 'w:p' },
                content: [{ tag: 'ping', attrs: {} }]
            }).catch(err => {
                // after a pause the write can look too slow only because its callback has not run yet
                const isTimeout = err instanceof boom_1.Boom && err.output.statusCode === Types_1.DisconnectReason.timedOut
                if (!isTimeout || !(isAnswered || wasPaused(writeDueAt))) endLostConnection(err)
            })
            await answer
            isAnswered = true
            consecutivePingFailures = 0
        }

        const pingWithTimeout = () => {
            const timeoutMs = keepAliveIntervalMs + KEEP_ALIVE_ANSWER_MS
            const dueAt = Date.now() + timeoutMs
            const recvAtStart = framesReceived
            const controller = new AbortController()
            let timer = setTimeout(() => {
                pingTimers.delete(timer)
                const isAfterPause = wasPaused(dueAt)
                // one more turn of the event loop, as the answer may have arrived without being read yet
                timer = setTimeout(() => {
                    pingTimers.delete(timer)
                    controller.abort()
                    if (isChecking || !isCurrent()) return
                    // #3437: any inbound frame since the ping proves the connection lives
                    if (framesReceived !== recvAtStart) { consecutivePingFailures = 0; return }
                    if (isAfterPause) checkAfterPause()
                    else endLostConnection('no answer to a ping')
                }, 1)
                pingTimers.add(timer)
            }, timeoutMs)
            pingTimers.add(timer)
            sendPing(controller.signal)
                .catch(err => {
                    if (!controller.signal.aborted) endLostConnection(err)
                })
                .finally(() => { clearTimeout(timer); pingTimers.delete(timer) })
        }

        // When the process stood still, timers run before what has arrived is read, and the server may have had no ping to
        // answer. So this reads first and then sends a ping of its own, whose answer is the only one that counts.
        const checkAfterPause = () => {
            isChecking = true
            clearInterval(keepAliveReq)
            let turn = 0
            let lastSeen
            const next = () => {
                if (!isCurrent()) return
                if (turn === 0) {
                    lastSeen = framesReceived
                    sendPing().then(() => isCurrent() && startKeepAliveRequest(), endLostConnection)
                }

                const waitMs = (framesReceived === lastSeen ? 0 : keepAliveIntervalMs) + KEEP_ALIVE_ANSWER_MS
                const turns = Math.ceil(waitMs / KEEP_ALIVE_TURN_MS)
                if (turn > turns) return endLostConnection('no answer to a ping after a pause')

                turn++
                // the last turn is short: it only reads what came while the process stood still in the one before
                keepAliveReq = setTimeout(next, turn > turns ? 1 : KEEP_ALIVE_TURN_MS)
            }

            keepAliveReq = setTimeout(next, Math.random() * KEEP_ALIVE_SPREAD_MS)
        }

        keepAliveReq = setInterval(() => {
            const lastSeen = (lastDateRecv ??= Date.now())
            const framesAtTick = framesReceived
            const isAfterPause = wasPaused(lastTick + keepAliveIntervalMs)
            lastTick = Date.now()
            // check if it's been a suspicious amount of time since the server responded with our last seen it could be that the
            // network is down
            if (lastTick - lastSeen > keepAliveIntervalMs + KEEP_ALIVE_ANSWER_MS) {
                if (isAfterPause) return checkAfterPause()
                // even a short pause can leave something unread. Pings that are already sent keep their time
                setTimeout(() => {
                    if (!isChecking && framesReceived === framesAtTick) endLostConnection('nothing received')
                }, 1)
            } else if (ws.isOpen) {
                pingWithTimeout()
            } else {
                logger.warn('keep alive called when WS not open')
            }
        }, keepAliveIntervalMs)
    }

    // a caller can turn the time limit of requests off, but a login must go on without an answer (#3450)
    const atMost = (ms) => Math.min(defaultQueryTimeoutMs || Infinity, ms)

    // i have no idea why this exists. pls enlighten me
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
    }, atMost(LOGIN_STEP_TIMEOUT_MS)))

    // logout & invalidate connection
    const logout = async (msg) => {
        const jid = authState.creds.me?.id

        try {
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
        }
        finally {
            // H4: end locally as loggedOut even when the unlink stanza could not be sent; that send error still propagates, so the
            // caller knows the server may not have unlinked the device.
            await end(new boom_1.Boom(msg || 'Intentional Logout', { statusCode: Types_1.DisconnectReason.loggedOut }))
        }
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

    // #3679: ws often emits 'error' ('Connection Closed') just before 'close', and validateConnection rejects with that
    // same error; ending on it first lost the real close code/reason and reported a generic 500/428 (e.g. a 1012
    // service restart never became 515 restartRequired). Give 'close' a brief window to arrive and win; if none
    // comes, end with the error as before.
    let pendingWsError
    let pendingWsErrorTimer
    const endAfterWsCloseGrace = (error, isRawWsError = false) => {
        if (pendingWsErrorTimer) {
            return
        }
        if (isRawWsError) {
            pendingWsError = error
        }
        pendingWsErrorTimer = setTimeout(() => {
            if (isRawWsError) {
                mapWebSocketError(end)(error)
            }
            else {
                end(error)
            }
        }, 100)
        pendingWsErrorTimer.unref?.()
    }

    ws.on('open', async () => {
        try {
            await validateConnection()
        }
        catch (err) {
            logger.error({ err }, 'error in validating connection')
            // a transport failure here is the ws error racing the close frame; a specific failure (auth etc.) ends now
            if (/WebSocket Error|Connection Closed/.test(err?.message || '')) {
                endAfterWsCloseGrace(err)
            }
            else {
                end(err)
            }
        }
    })

    ws.on('error', error => endAfterWsCloseGrace(error, true))

    ws.on('close', (code, reason) => {
        clearTimeout(pendingWsErrorTimer)
        const closeReason = reason?.toString() || undefined
        let { statusCode, wsCloseKind } = disconnectReasonForWsClose(code)
        // An abnormal 1006 carries no information of its own: keep a specific error status (e.g. handshake 403)
        // instead of flattening it to 408, while still recording the close code/reason below.
        const errorStatus = pendingWsError ? Utils_1.getCodeFromWSError(pendingWsError) : undefined
        if (code === 1006 && errorStatus && errorStatus !== 500) {
            statusCode = errorStatus
        }
        logger.warn({ wsCloseCode: code, wsCloseReason: closeReason, wsCloseKind, statusCode }, 'websocket closed')
        void end(new boom_1.Boom('Connection Terminated', {
            statusCode,
            data: {
                wsCloseCode: code,
                wsCloseReason: closeReason,
                // #3694 names, same values
                wsCode: code,
                wsReason: closeReason,
                wsCloseKind,
                ...(pendingWsError ? { wsError: pendingWsError.message } : {})
            }
        }))
    })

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
            // #3624: a throwing listener must not stop the QR from rotating
            try { ev.emit('connection.update', { qr }) }
            catch (error) { logger.error({ error }, 'a listener failed on QR update') }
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

    // The server retires the registration material of an unpaired companion.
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

            if (updatedCreds.account) newlyPairedDevices.add(updatedCreds.account)
            ev.emit('creds.update', updatedCreds)
            ev.emit('connection.update', { isNewLogin: true, qr: undefined })

            await sendNode(reply)
        }

        catch (error) {
            logger.info({ trace: error.stack }, 'error in pairing')
            end(error)
        }
    })

    ws.on('CB:success', async (node) => {
        try {
            // `active` starts delivery, which can use up and add pre-keys, so the check comes
            // first; if the store or server takes too long it goes on while the connection
            // opens (#3450), still bound to this connection.
            await Utils_1.promiseTimeout(LOGIN_STEP_TIMEOUT_MS, (resolve, reject) => {
                uploadPreKeysToServerIfRequired().then(resolve, reject)
            }).catch(err => logger.warn({ err }, 'pre-key check is still running, opening without it'))
            if (closed) return
            // #3489: frame is queued synchronously; don't wait a full RTT
            // for its answer before emitting open.
            sendPassiveIq('active').catch(err => logger.warn({ err }, 'failed to send initial passive iq'))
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
        // #3595: only save the LID when the server gives a new or changed one, so every
        // reconnect does not make the app re-save creds for nothing.
        if (node.attrs.lid !== authState.creds.me?.lid) {
            // #3624: a throwing listener must not stop the login
            try { ev.emit('creds.update', { me: { ...authState.creds.me, lid: node.attrs.lid } }) }
            catch (error) { logger.error({ error }, 'a listener failed on creds update during login') }
        }
        if (closed) return
        connectionStatus = 'open'
        try { ev.emit('connection.update', { connection: 'open' }) }
        catch (error) { logger.error({ error }, 'a listener failed on open update') }
        if (closed) return
        // Validate our key-bundle against the server (#3397). The
        // connection is open already, so nothing waits for it.
        digestKeyBundle().catch(err => {
            logger.warn({ err }, 'failed to run digest after login')
        })
        if (node.attrs.lid && authState.creds.me?.id) {
            const myLID = node.attrs.lid
            process.nextTick(async () => {
                try {
                    const myPN = authState.creds.me.id

                    // Store our own LID-PN mapping
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid: myLID, pn: myPN }])

                    // Create LID session for ourselves (whatsmeow pattern)
                    await signalRepository.migrateSession([myPN], myLID)
                    logger.info('Own LID session created successfully')
                }
                catch (error) {
                    logger.error({ error }, 'Failed to create own LID session')
                }
            })
        }
    })

    ws.on('CB:stream:error', (node) => {
        logger.error({ tag: node?.tag, attrs: node?.attrs }, 'stream errored out')
        const { reason, statusCode } = Utils_1.getErrorCodeFromStreamError(node)

        end(new boom_1.Boom(`Stream Errored (${reason})`, { statusCode, data: node }))
    })

    // stream fail, possible logout
    ws.on('CB:failure', (node) => {
        const reason = +(node.attrs.reason || 500)

        try {
            // explains the numeric code of lastDisconnect.error (#3397)
            ev.emit('connection.update', { loginFailure: Utils_1.parseLoginFailure(node) })
        } finally {
            // also when a listener throws
            end(new boom_1.Boom('Connection Failure', { statusCode: reason, data: node.attrs }))
        }
    })

    ws.on('CB:ib,,downgrade_webclient', () => {
        end(new boom_1.Boom('Multi-device beta not joined', { statusCode: Types_1.DisconnectReason.multideviceMismatch }))
    })

    // The server delivers the offline catch-up one batch per offline_batch request and holds the rest, live stanzas
    // included, until asked again.
    let offlineBatchFailures = 0
    const requestOfflineBatch = async () => {
        offlineStanzasSinceRequest = 0
        try {
            await sendNode({
                tag: 'ib',
                attrs: {},
                content: [{ tag: 'offline_batch', attrs: { count: Defaults_1.OFFLINE_BATCH_SIZE.toString() } }]
            })
            offlineBatchFailures = 0
        }
        catch (error) {
            logger.warn({ error }, 'failed to request offline batch')
            // the server holds everything after the current batch until it is asked again, so a lost request would stall the
            // catch-up while the socket stays open.
            if (offlineCatchUpActive && !closed && ws.isOpen) {
                const backoffMs = Math.min(
                    Defaults_1.OFFLINE_BATCH_DEBOUNCE_MS * 2 ** offlineBatchFailures, 30000)
                offlineBatchFailures += 1
                clearTimeout(offlineBatchTimer)
                offlineBatchTimer = setTimeout(() => {
                    offlineBatchTimer = undefined
                    if (offlineCatchUpActive && !closed) {
                        void requestOfflineBatch()
                    }
                }, backoffMs + Math.random() * 250)
                offlineBatchTimer.unref?.()
            }
        }
    }

    const stopOfflineCatchUp = () => {
        offlineBatchFailures = 0
        offlineCatchUpActive = false
        offlineStanzasSinceRequest = 0
        clearTimeout(offlineBatchTimer)
        offlineBatchTimer = undefined
    }

    // counts a stanza of the offline catch-up and asks for the next batch once the current one stops arriving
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
        try { ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined }) }
        catch (error) { logger.error({ error }, 'a listener failed on connecting update') }
    })

    // called when all offline notifs are handled
    ws.on('CB:ib,,offline', (node) => {
        stopOfflineCatchUp()
        const child = WABinary_1.getBinaryNodeChild(node, 'offline')
        const offlineNotifs = +(child?.attrs.count || 0)

        logger.info(`handled ${offlineNotifs} offline messages/notifications`)

        if (didStartBuffer) {
            didStartBuffer = false
            flushEvents(ev, logger)
            logger.trace('flushed events for initial buffer')
        }

        if (closed || reportedOfflineEnd) return
        reportedOfflineEnd = true
        const report = () => {
            if (closed) return
            ev.emit('connection.update', { receivedPendingNotifications: true })
        }
        // #3577: the first login needs this update to start waiting for history.
        // A reconnect can drain its waiting queue first.
        if (!creds.accountSyncCounter || !ws.emit('offline-end', report)) report()
    })

    // #3642: the availability last announced, which a name change must not alter
    let isOnline = config.markOnlineOnConnect
    ev.on('connection.update', update => {
        isOnline = update.isOnline ?? isOnline
    })

    // update credentials when required
    ev.on('creds.update', update => {
        const name = update.me?.name

        // if name has just been received most creds updates carry no name; a nameless <presence/> reads as "available" and would
        // override markOnlineOnConnect: false
        if (name && creds.me?.name !== name) {
            logger.debug({ name }, 'updated pushName')

            sendNode({
                tag: 'presence',
                // #3642: a presence without a type counts as available, so the name alone put the account online
                attrs: { type: isOnline ? 'available' : 'unavailable', name: name.replace(/@/g, '') }
            }).catch(err => {
                logger.warn({ trace: err.stack }, 'error in sending presence update on name change')
            })
        }

        const { accountSettings } = creds
        Object.assign(creds, update)
        // a synced setting comes alone, and must not remove the others
        // (unarchiveChats wiped the default disappearing timer, #3397)
        if (update.accountSettings) creds.accountSettings = { ...accountSettings, ...update.accountSettings }
    })

    if (printQRInTerminal) {
        Utils_1.printQRIfNecessaryListener(ev, logger)
    }

    // Fetches your account's standing when it comes to restrictions.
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
        // CONNECTION STABILITY: Expose connection health metrics so consumers can implement their own health checks or
        // monitoring.
        get connectionHealth() {
            return {
                lastMessageReceived: lastDateRecv === undefined ? undefined : new Date(lastDateRecv),
                consecutivePingFailures
            }
        },
        generateMessageTag,
        query,
        waitForMessage,
        waitForSocketOpen,
        sendRawMessage: (data) => sendRawInternal(data),
        sendNode,
        logout,
        end,
        onUnexpectedError,
        uploadPreKeys,
        uploadPreKeysToServerIfRequired,
        digestKeyBundle,
        learnLIDMappings,
        requestPairingCode,
        // Current connection state ('connecting' | 'open' | 'close') — baileys-voip reads it.
        getStatus: () => connectionStatus,
        // Waits for the connection to WA to reach a state
        waitForConnectionUpdate: Utils_1.bindWaitForConnectionUpdate(ev),
        sendWAMBuffer,
        executeUSyncQuery,
        onWhatsApp,
        fetchAccountReachoutTimelock,
        logger
    }

    return sock
}

// Map a websocket close code to a DisconnectReason (H3). Previously every close was reported as 428 connectionClosed, so
// a clean server close, a server restart and a dropped network were indistinguishable to reconnect logic (the…
function disconnectReasonForWsClose(code) {
    switch (code) {
        case 1000:
            return { statusCode: Types_1.DisconnectReason.connectionClosed, wsCloseKind: 'normal' }
        case 1012:
            return { statusCode: Types_1.DisconnectReason.restartRequired, wsCloseKind: 'service-restart' }
        case 1001:
            return { statusCode: Types_1.DisconnectReason.unavailableService, wsCloseKind: 'going-away' }
        case 1011:
        case 1014:
            return { statusCode: Types_1.DisconnectReason.unavailableService, wsCloseKind: 'server-error' }
        case 1013:
            return { statusCode: Types_1.DisconnectReason.unavailableService, wsCloseKind: 'try-again-later' }
        default:
            return typeof code === 'number' && code >= 4000
                ? { statusCode: Types_1.DisconnectReason.connectionClosed, wsCloseKind: 'application' }
                : { statusCode: Types_1.DisconnectReason.connectionLost, wsCloseKind: 'abnormal' }
    }
}

// map the websocket error to the right type so it can be retried by the caller
function mapWebSocketError(handler) {
    return (error) => {
        handler(new boom_1.Boom(`WebSocket Error (${error?.message})`, { statusCode: Utils_1.getCodeFromWSError(error), data: error }))
    }
}

module.exports = {
    makeSocket
}