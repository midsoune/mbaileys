const { test } = require('node:test')
const assert = require('node:assert/strict')
const expect = (actual) => ({
    toBe: (e) => assert.equal(actual, e),
    toEqual: (e) => assert.deepEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e)),
    not: { toContain: (e) => assert.ok(!String(actual).includes(e)) },
    resolves: { toEqual: async (e) => assert.deepEqual(await actual, e) }
})
const { EventEmitter } = require('events')

const silent = { level: 'silent', child: () => silent, trace() {}, debug() {}, info() {}, warn() {}, error() {} }

const makeSock = replies => {
    const ev = new EventEmitter()
    ev.createBufferedFunction = work => async (...args) => work(...args)
    ev.buffer = () => {}
    ev.flush = () => {}
    const queries = []
    const queue = [...replies]
    const query = async node => {
        queries.push(node)
        const reply = queue.shift()
        if (!reply) throw new Error('unexpected query')
        if (reply instanceof Error) throw reply
        return reply
    }
    const socketPath = require.resolve('../../Socket/socket')
    const chatsPath = require.resolve('../../Socket/chats')
    require.cache[socketPath] = {
        exports: {
            makeSocket: () => ({
                ev,
                ws: new EventEmitter(),
                authState: { creds: { me: { id: '212669005128@s.whatsapp.net' } }, keys: {} },
                generateMessageTag: () => 'tag',
                sendNode: async () => {},
                query,
                signalRepository: { lidMapping: {} },
                onUnexpectedError: err => { throw err }
            })
        }
    }
    delete require.cache[chatsPath]
    const { makeChatsSocket } = require('../../Socket/chats')
    const sock = makeChatsSocket({
        logger: silent,
        appStateMacVerification: { snapshot: false, patch: false },
        shouldIgnoreJid: () => false,
        shouldSyncHistoryMessage: () => false,
        options: {},
        emitOwnEvents: true
    })
    return { sock, queries }
}

const reply = attrs => ({
    tag: 'iq',
    attrs: { type: 'result' },
    content: [{ tag: 'gdpr', attrs }]
})

test('GDPR report helpers send captured WA Web shapes', async () => {
    const { sock, queries } = makeSock([
        reply({ action: 'request' }),
        reply({ action: 'status', report_status: 'none' }),
        reply({ action: 'request', report_type: 'newsletters' }),
        reply({ action: 'status', report_type: 'newsletters', report_status: 'pending' })
    ])

    assert.deepStrictEqual(await sock.requestAccountReport(), { action: 'request' })
    assert.deepStrictEqual(await sock.getAccountReportStatus(), { action: 'status', report_status: 'none' })
    assert.deepStrictEqual(await sock.requestNewsletterReport(), { action: 'request', report_type: 'newsletters' })
    assert.deepStrictEqual(await sock.getNewsletterReportStatus(), { action: 'status', report_type: 'newsletters', report_status: 'pending' })

    assert.deepStrictEqual(queries.map(q => [q.attrs.xmlns, q.attrs.type, q.content[0].tag, q.content[0].attrs]), [
        ['urn:xmpp:whatsapp:account', 'get', 'gdpr', { action: 'request' }],
        ['urn:xmpp:whatsapp:account', 'get', 'gdpr', { action: 'status' }],
        ['urn:xmpp:whatsapp:account', 'get', 'gdpr', { action: 'request', report_type: 'newsletters' }],
        ['urn:xmpp:whatsapp:account', 'get', 'gdpr', { action: 'status', report_type: 'newsletters' }]
    ])
})

test('GDPR status returns {} when server sends no gdpr node', async () => {
    const { sock } = makeSock([{ tag: 'iq', attrs: { type: 'result' }, content: [] }])
    assert.deepStrictEqual(await sock.getAccountReportStatus(), {})
})

test('GDPR status maps live 404 item-not-found to none', async () => {
    const err = Object.assign(new Error('item-not-found'), { data: 404 })
    const { sock } = makeSock([err, err])
    assert.deepStrictEqual(await sock.getAccountReportStatus(), { status: 'none' })
    assert.deepStrictEqual(await sock.getNewsletterReportStatus(), { status: 'none', report_type: 'newsletters' })
})
