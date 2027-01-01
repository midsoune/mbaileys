'use strict'
// #3679: the real WebSocket close code/reason must survive into
// lastDisconnect.error instead of a generic 500/428. ws emits 'error'
// ('Connection Closed') just before 'close', and validateConnection
// rejects with that error, so ending on it first used to win the race.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { WebSocketServer } = require('ws')

const makeWASocket = require('../lib/index.js').default
const { useMultiFileAuthState } = require('../lib/index.js')

const logger = { level: 'silent', debug() {}, info() {}, warn() {}, error() {}, trace() {}, child() { return this } }

async function closeUpdate(url) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbaileys-3679-'))
    const { state } = await useMultiFileAuthState(dir)
    const sock = makeWASocket({
        auth: state,
        waWebSocketUrl: url,
        allowInsecureWebSocket: true,
        logger,
        connectTimeoutMs: 5000
    })
    try {
        return await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('no close update')), 8000)
            sock.ev.on('connection.update', update => {
                if (update.connection === 'close') {
                    clearTimeout(timer)
                    resolve(update)
                }
            })
        })
    }
    finally {
        fs.rmSync(dir, { recursive: true, force: true })
    }
}

async function withWsServer(onConnection, run) {
    const wss = new WebSocketServer({ port: 0 })
    await new Promise(resolve => wss.on('listening', resolve))
    wss.on('connection', onConnection)
    try {
        return await run(`ws://127.0.0.1:${wss.address().port}`)
    }
    finally {
        wss.close()
    }
}

test('#3679: server close 1012 becomes 515 restartRequired with code/reason kept', async () => {
    const update = await withWsServer(
        ws => ws.close(1012, 'service restart'),
        url => closeUpdate(url)
    )
    const error = update.lastDisconnect.error
    assert.strictEqual(error.output.statusCode, 515)
    assert.strictEqual(error.data.wsCloseCode, 1012)
    assert.strictEqual(error.data.wsCloseReason, 'service restart')
    // #3694 names carry the same values
    assert.strictEqual(error.data.wsCode, 1012)
    assert.strictEqual(error.data.wsReason, 'service restart')
    assert.strictEqual(error.data.wsCloseKind, 'service-restart')
})

test('#3679: abnormal drop keeps wsCloseCode 1006', async () => {
    const update = await withWsServer(
        ws => ws.terminate(),
        url => closeUpdate(url)
    )
    const error = update.lastDisconnect.error
    assert.strictEqual(error.output.statusCode, 408)
    assert.strictEqual(error.data.wsCloseCode, 1006)
    assert.strictEqual(error.data.wsCloseKind, 'abnormal')
})

test('#3679: handshake 403 is not flattened to 408 by the following 1006', async () => {
    const server = http.createServer((req, res) => { res.writeHead(403); res.end() })
    server.on('upgrade', (req, socket) => {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
    })
    await new Promise(resolve => server.listen(0, resolve))
    try {
        const update = await closeUpdate(`ws://127.0.0.1:${server.address().port}`)
        const error = update.lastDisconnect.error
        assert.strictEqual(error.output.statusCode, 403)
        assert.strictEqual(error.data.wsCloseCode, 1006)
        assert.match(error.data.wsError, /403/)
    }
    finally {
        server.close()
    }
})
