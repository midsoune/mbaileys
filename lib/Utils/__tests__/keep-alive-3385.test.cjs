"use strict"
// Original #3385: keep healthy connections after the process stood still,
// and let only the check's own ping decide after a pause. Ported clock
// tests, adapted to the fork (fake transport + fake noise, end() instead
// of onConnectionEnd). The original blocked-process worker test is not
// ported; the clock's pause() covers the same logic deterministically.
// Run: node --test lib/Utils/__tests__/keep-alive-3385.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const path = require('node:path')

const silent = { level: 'silent', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// fake noise: frames are already binary nodes, the first one greets
const { proto } = require('../../../WAProto')
const noisePath = path.join(__dirname, '../noise-handler.js')
require.cache[noisePath] = {
    id: noisePath, filename: noisePath, loaded: true,
    exports: {
        verifyNoiseCertificateChain: () => {},
        makeNoiseHandler: () => {
            let isGreeted = false
            let isFinished = false
            return {
                get isFinished() { return isFinished },
                encodeFrame: (data) => data,
                encrypt: (data) => data,
                processHandshake: () => new Uint8Array(),
                finishInit: () => { isFinished = true },
                destroy: () => {},
                decodeFrame: async (data, onFrame) => {
                    if (!isGreeted) {
                        isGreeted = true
                        return onFrame(proto.HandshakeMessage.encode({ serverHello: {} }).finish())
                    }
                    return onFrame(data)
                }
            }
        }
    }
}

// fake transport: makeSocket must not touch the network
let fakeWs
class FakeWebSocketClient extends EventEmitter {
    constructor() {
        super()
        this.isOpen = false
        this.isClosed = false
        this.isClosing = false
        this.hasFailed = false
        this.onSend = undefined
        fakeWs = this
    }
    connect() {}
    async close() { this.isClosed = true; this.isOpen = false }
    send(data, cb) {
        this.onSend?.(data, cb)
        return true
    }
}
const clientPath = require.resolve('../../Socket/Client')
require.cache[clientPath] = {
    id: clientPath, filename: clientPath, loaded: true,
    exports: { WebSocketClient: FakeWebSocketClient }
}
delete require.cache[path.join(__dirname, '../../Socket/socket.js')]
const { makeSocket } = require('../../Socket/socket')
const { decodeBinaryNode } = require('../../WABinary')
const { initAuthCreds } = require('../auth-utils')
const { DEFAULT_CONNECTION_CONFIG } = require('../../Defaults')
const { DisconnectReason } = require('../../Types')

/** Replaces the timers and the date. `pause` moves the time without running timers, as when the process stands still */
const useClock = () => {
    const real = { Date, setTimeout, setInterval, clearTimeout, clearInterval }
    const timers = new Map()
    let now = Date.now()
    const start = now
    class ClockDate extends Date {
        constructor(value) {
            super(value ?? now)
        }
        static now() {
            return now
        }
    }
    const add = (run, ms, isRepeating) => {
        const every = Math.max(1, ms || 0)
        const timer = { unref: () => timer, ref: () => timer, hasRef: () => true }
        timers.set(timer, { at: now + every, every: isRepeating ? every : undefined, run })
        return timer
    }
    // a timer from before the clock is a real one
    const clear = (timer) => {
        if (timer && !timers.delete(timer)) real.clearTimeout(timer)
    }
    Object.assign(globalThis, {
        Date: ClockDate,
        setTimeout: (run, ms, ...args) => add(() => run(...args), ms, false),
        setInterval: (run, ms, ...args) => add(() => run(...args), ms, true),
        clearTimeout: clear,
        clearInterval: clear
    })
    const settle = async () => {
        for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
    }
    return {
        /** Milliseconds since the clock was made */
        elapsed: () => now - start,
        hasInterval: (ms) => [...timers.values()].some(({ every }) => every === ms),
        pause: (ms) => { now += ms },
        run: async (ms) => {
            const end = now + ms
            await settle()
            for (;;) {
                const [next] = [...timers].filter(([, { at }]) => at <= end).sort(([, a], [, b]) => a.at - b.at)
                if (!next) break
                const [timer, { at, every, run }] = next
                now = Math.max(now, at)
                if (every) timers.set(timer, { at: now + every, every, run })
                else timers.delete(timer)
                run()
                await settle()
            }
            now = end
        },
        restore: () => Object.assign(globalThis, real)
    }
}

const interval = 30_000

/** Opens a connection at 0 ms. The pings that `answers` says no to are only collected, as is the write callback */
const start = async (config, answers) => {
    const creds = initAuthCreds()
    creds.me = { id: '15550000001:1@s.whatsapp.net', name: 'Test User' }
    creds.registered = true
    const sock = makeSocket({
        ...DEFAULT_CONNECTION_CONFIG,
        ...config,
        logger: silent,
        browser: 'chrome',
        auth: { creds, keys: { get: async () => ({}), set: async () => {} } },
        makeSignalRepository: () => ({
            lidMapping: {
                storeLIDPNMappings: async () => {},
                getLIDForPN: async () => null,
                getPNForLID: async () => null
            }
        })
    })
    const ws = fakeWs
    ws.isOpen = true
    const clock = useClock()
    const pings = []
    let closedAt
    let closeError
    sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
        if (connection !== 'close') return
        closedAt = clock.elapsed()
        closeError = lastDisconnect?.error
    })
    const deliver = (node) => ws.emit('message', node)
    const answer = (ping) =>
        deliver({ tag: 'iq', attrs: { from: 's.whatsapp.net', type: 'result', id: pings[ping - 1].id } })
    const talk = () => deliver({ tag: 'presence', attrs: { from: '15550000002@s.whatsapp.net' } })
    let onPing
    ws.onSend = (data, cb) => {
        // handshake frames are not binary nodes; a ping is an iq with xmlns w:p
        decodeBinaryNode(Buffer.from(data)).then((node) => {
            if (node?.attrs?.xmlns !== 'w:p') return cb?.()
            pings.push({ id: node.attrs.id, sentAt: clock.elapsed() })
            if (onPing) onPing(() => cb?.())
            else cb?.()
            if (answers(pings.length)) answer(pings.length)
        }, () => cb?.())
    }
    ws.emit('open')
    ws.emit('message', Buffer.alloc(1)) // the fake noise answers with the server hello
    // the login has steps that take no time by the clock
    for (let i = 0; i < 100 && !clock.hasInterval(config.keepAliveIntervalMs); i++) await clock.run(0)
    assert.ok(clock.hasInterval(config.keepAliveIntervalMs), 'keep-alive started')
    talk()
    await clock.run(0)
    return {
        clock, pings, answer, talk,
        getClosedAt: () => closedAt,
        getError: () => closeError,
        holdWrites: (listener) => { onPing = listener },
        end: async () => {
            clock.restore()
            sock.end(new Error('done'))
        }
    }
}

test('#3385 ends a silent connection at the second ping when nothing stood still', async () => {
    const { clock, getClosedAt, getError, end } = await start({ keepAliveIntervalMs: interval }, () => false)
    try {
        await clock.run(120_000)
        assert.equal(getClosedAt(), 60_001)
        assert.equal(getError()?.message, 'Connection was lost')
        assert.equal(getError()?.output?.statusCode, DisconnectReason.connectionLost)
    } finally {
        await end()
    }
})

test('#3385 keeps the time of a ping when another frame arrives at the last moment', async () => {
    const { clock, talk, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => false)
    try {
        await clock.run(60_000)
        assert.equal(getClosedAt(), undefined)
        talk()
        await clock.run(60_000)
        assert.equal(getClosedAt(), 65_001)
    } finally {
        await end()
    }
})

test('#3385 takes the answer to the ping of the check after a second pause', async () => {
    const { clock, pings, answer, getClosedAt, end } = await start({ keepAliveIntervalMs: 100 }, (ping) => ping !== 1)
    try {
        clock.pause(5_400)
        await clock.run(1_000)
        assert.equal(pings.length, 1)
        clock.pause(5_400)
        await clock.run(20)
        answer(1)
        await clock.run(30_000)
        assert.equal(getClosedAt(), undefined)
        assert.ok(pings.length > 100)
    } finally {
        await end()
    }
})

for (const [when, readAfter, latest] of [
    // the check starts within a second and gives a silent server 5
    ['before', 10, 62_000 + 6_001],
    // the server still talks while the ping is unanswered, so it gets the 35 seconds of any ping
    ['after', 1_500, 62_000 + 36_001]
]) {
    test(`#3385 does not take an old answer that is read ${when} the ping of the check`, async () => {
        const { clock, answer, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => false)
        try {
            await clock.run(30_010)
            clock.pause(31_990)
            await clock.run(readAfter)
            answer(1)
            await clock.run(120_000)
            assert.ok(getClosedAt() > 62_000 + 5_000, `closed at ${getClosedAt()}`)
            assert.ok(getClosedAt() <= latest, `closed at ${getClosedAt()}`)
        } finally {
            await end()
        }
    })
}

test('#3385 does not take a write for stuck whose callback had to wait for the process', async () => {
    const { clock, holdWrites, getClosedAt, end } = await start({ keepAliveIntervalMs: interval }, () => true)
    try {
        let written
        holdWrites((callback) => { written = callback })
        await clock.run(30_000)
        assert.ok(written, 'ping write is held')
        holdWrites((callback) => callback())
        clock.pause(25_000)
        await clock.run(10)
        written()
        await clock.run(120_000)
        assert.equal(getClosedAt(), undefined)
    } finally {
        await end()
    }
})

test('#3385 ends the connection when a ping can not be written', async () => {
    const { clock, holdWrites, getClosedAt, end } = await start(
        { keepAliveIntervalMs: interval, connectTimeoutMs: 20_000 },
        () => false
    )
    try {
        holdWrites(() => {})
        await clock.run(120_000)
        assert.equal(getClosedAt(), 50_000)
    } finally {
        await end()
    }
})
