"use strict"
// #3335 media upload error classification (axios adaptation) and
// #3257 catalog GraphQL reads. Live-untested: catalog needs a Business
// account, upload classification needs a real media connection.
// Run: node --test --test-force-exit lib/Utils/__tests__/upload-3335-catalog-3257.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { EventEmitter } = require('events')
const Module = require('module')

const silent = { level: 'info', trace() {}, debug() {}, info() {}, warn() {}, error() {}, child() { return silent } }

// ---- #3335: classification + backoff + fbid parsing (pure) ----
const {
    getWAUploadToServer,
    classifyMediaUploadError,
    mediaUploadBackoffMs,
    parseMediaUploadResponse
} = require('../messages-media')

test('3335: 401 refreshes, other 4xx/507 stop, network/5xx try next host', () => {
    assert.equal(classifyMediaUploadError(401), 'auth')
    for (const status of [400, 403, 404, 413, 415, 429, 507]) {
        assert.equal(classifyMediaUploadError(status), 'stop', String(status))
    }
    for (const status of [500, 502, 503, undefined]) {
        assert.equal(classifyMediaUploadError(status), 'next-host', String(status))
    }
})

test('3335: backoff is 1s, 2s, 4s, then capped at 4s', () => {
    assert.deepEqual([1, 2, 3, 4, 5].map(mediaUploadBackoffMs), [1000, 2000, 4000, 4000, 4000])
})

test('3335: fbid number token is quoted losslessly, lookalikes untouched', () => {
    const parsed = parseMediaUploadResponse('{"fbid":1234567890123456789,"note":"\\"fbid\\":42","nested":{"fbid":42}}')
    assert.equal(parsed.fbid, '1234567890123456789')
    assert.equal(parsed.note, '"fbid":42')
    assert.equal(parsed.nested.fbid, 42)
    assert.equal(parseMediaUploadResponse('not json'), 'not json')
})

// ---- #3335: upload loop with mocked axios ----
const axios = require('axios')
const realPost = axios.post
const tmpFile = path.join(os.tmpdir(), 'mbaileys-upload-3335-' + process.pid)
fs.writeFileSync(tmpFile, 'x'.repeat(64))
process.on('exit', () => { try { fs.unlinkSync(tmpFile) } catch {} })

const httpError = (status) => Object.assign(new Error('Request failed with status code ' + status), {
    isAxiosError: true,
    response: { status, data: {} }
})
const okBody = (data) => ({ data })

// hosts are custom (caller's own), so example hostnames pass validation;
// refreshMediaConn records force-refreshes and rotates the auth token
const makeUpload = (postImpl, hostnames = ['a.example.com', 'b.example.com']) => {
    const calls = []
    const refreshes = []
    axios.post = async (url, stream, config) => {
        stream.destroy()
        calls.push(url)
        return postImpl(calls.length, url, config)
    }
    const upload = getWAUploadToServer(
        { customUploadHosts: hostnames.map(hostname => ({ hostname })), logger: silent, options: {} },
        async (force) => {
            refreshes.push(force)
            return { auth: force ? 'auth-2' : 'auth-1', hosts: [] }
        }
    )
    return { upload, calls, refreshes }
}
const uploadImage = (upload) => upload(tmpFile, { mediaType: 'image', fileEncSha256B64: Buffer.alloc(32).toString('base64') })

test('3335: 413/415/403/507 stop immediately, second host never tried', async () => {
    try {
        for (const status of [413, 415, 403, 507]) {
            const { upload, calls } = makeUpload(() => { throw httpError(status) })
            await assert.rejects(() => uploadImage(upload), (err) => err.output.statusCode === status && err.data.status === status)
            assert.equal(calls.length, 1, String(status))
        }
    }
    finally {
        axios.post = realPost
    }
})

test('3335: 401 refreshes the media connection once and retries the same host', async () => {
    try {
        const { upload, calls, refreshes } = makeUpload((n) => {
            if (n === 1) throw httpError(401)
            return okBody({ url: 'https://a.example.com/x', direct_path: '/v/x' })
        })
        const result = await uploadImage(upload)
        assert.equal(result.directPath, '/v/x')
        assert.equal(calls.length, 2)
        assert.ok(calls[0].includes('auth=auth-1'))
        assert.ok(calls[1].includes('auth=auth-2'))
        assert.ok(calls[1].startsWith('https://a.example.com/'))
        assert.deepEqual(refreshes, [false, true])
    }
    finally {
        axios.post = realPost
    }
})

test('3335: network error and 5xx move to the next host', async () => {
    try {
        const net = makeUpload((n) => {
            if (n === 1) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
            return okBody({ url: 'https://b.example.com/x', direct_path: '/v/y' })
        })
        assert.equal((await uploadImage(net.upload)).directPath, '/v/y')
        assert.ok(net.calls[1].startsWith('https://b.example.com/'))

        const five = makeUpload((n) => { throw httpError(n === 1 ? 500 : 503) })
        await assert.rejects(() => uploadImage(five.upload), (err) => err.output.statusCode === 503 && err.data.failures.length === 2)
        assert.equal(five.calls.length, 2)
    }
    finally {
        axios.post = realPost
    }
})

test('3335: a 200 without both url and direct_path refreshes once, then next host', async () => {
    try {
        const { upload, calls, refreshes } = makeUpload((n) => n === 1
            ? okBody({ url: 'https://a.example.com/x' })
            : okBody({ url: 'https://b.example.com/x', direct_path: '/v/z' }))
        assert.equal((await uploadImage(upload)).directPath, '/v/z')
        assert.equal(calls.length, 2)
        assert.ok(calls[1].startsWith('https://b.example.com/'))
        assert.ok(calls[1].includes('auth=auth-2'))
        assert.deepEqual(refreshes, [false, true])
    }
    finally {
        axios.post = realPost
    }
})

test('3335: cover-photo receipt succeeds without url/direct_path, fbid is a string', async () => {
    try {
        const { upload } = makeUpload(() => okBody({ fbid: '1234567890123456789', meta_hmac: 'hmac', ts: 1700000000 }))
        const result = await upload(tmpFile, { mediaType: 'biz-cover-photo', fileEncSha256B64: Buffer.alloc(32).toString('base64') })
        assert.equal(result.fbid, '1234567890123456789')
        assert.equal(typeof result.fbid, 'string')
        assert.equal(result.meta_hmac, 'hmac')
    }
    finally {
        axios.post = realPost
    }
})

// ---- #3257: catalog GraphQL ----
const { QueryIds } = require('../../Types/Newsletter')
const { parseOrderDetailsGraphQL, parseProductGraphQL } = require('../business')
const { WHATSAPP_CATALOG_GRAPHQL_ENDPOINT, FACEBOOK_GRAPHQL_ENDPOINT } = require('../../Socket/business-graphql')

test('3257: query ids match upstream WA Web operations', () => {
    assert.equal(QueryIds.CATALOG_FETCH_OWN, '9957894520961099')
    assert.equal(QueryIds.CATALOG_COLLECTIONS_FETCH_OWN, '9687699931342731')
    assert.equal(QueryIds.ORDER_GET, '40795156080097952')
})

test('3257: order details parser and ISHIDDEN_TRUE/TRUE handling', () => {
    const details = parseOrderDetailsGraphQL({
        order: {
            price_details: { total_amount: '20000', currency: 'INR' },
            products: [{ id: 'p1', name: 'Loaf', price: '10000', currency: 'INR', quantity: 2, media: { images: [{ request_image_url: 'https://img/p1' }] } }]
        }
    })
    assert.deepEqual(details, {
        price: { total: 20, currency: 'INR' },
        products: [{ id: 'p1', name: 'Loaf', imageUrl: 'https://img/p1', price: 10, currency: 'INR', quantity: 2 }]
    })
    assert.throws(() => parseOrderDetailsGraphQL({ order: null }), (err) => err.output.statusCode === 500)
    assert.equal(parseProductGraphQL({ id: '1', is_hidden: 'ISHIDDEN_TRUE' }).isHidden, true)
    assert.equal(parseProductGraphQL({ id: '1', is_hidden: 'TRUE' }).isHidden, true)
    assert.equal(parseProductGraphQL({ id: '1', is_hidden: 'ISHIDDEN_FALSE' }).isHidden, false)
})

// business socket with messages-recv stubbed out
let stubSock
const origLoad = Module._load
Module._load = function (request, ...rest) {
    if (request === './messages-recv') {
        return { makeMessagesRecvSocket: () => stubSock }
    }
    return origLoad.call(this, request, ...rest)
}
const { makeBusinessSocket } = require('../../Socket/business')
Module._load = origLoad

const ME_PN = '5511888888888@s.whatsapp.net'
const ME_LID = '147261644390421@lid'
const OTHER = '5511999999999@s.whatsapp.net'
const product = {
    id: '7000000000000001',
    retailer_id: 'SKU-01',
    is_hidden: 'ISHIDDEN_FALSE',
    name: 'Product Title',
    description: 'Description',
    url: null,
    currency: 'INR',
    price: '10000',
    status_info: { status: 'APPROVED', can_appeal: 'false' },
    media: { images: [{ id: '1', original_image_url: 'https://o', request_image_url: 'https://r' }] }
}
const graphResponse = (body, status = 200) => ({ ok: status < 300, status, statusText: '', json: async () => body })

const makeSock = ({ queryImpl, fetchImpl, config = {} }) => {
    const ws = new EventEmitter()
    stubSock = {
        authState: { creds: { me: { id: '5511888888888:3@s.whatsapp.net', lid: '147261644390421:3@lid' } } },
        ws,
        query: queryImpl || (async () => { throw new Error('unexpected query') }),
        waUploadToServer: async () => ({ mediaUrl: '', directPath: '' })
    }
    const fetchCalls = []
    const realFetch = globalThis.fetch
    globalThis.fetch = async (url, init) => {
        fetchCalls.push({ url, init, body: JSON.parse(init.body) })
        return fetchImpl(fetchCalls.length, url, init)
    }
    const sock = makeBusinessSocket({ logger: silent, catalogGraphQLAccessToken: 'catalog-token', ...config })
    return { sock, ws, fetchCalls, restore: () => { globalThis.fetch = realFetch } }
}
// serves the silent-nonce + access-token IQs for own-catalog queries
const serveToken = (ws) => async (node) => {
    if (node.attrs.smax_id === '118') {
        ws.emit('CB:notification,type:business,wa_ad_account_nonce', {
            tag: 'notification', attrs: {},
            content: [{ tag: 'wa_ad_account_nonce', attrs: {}, content: Buffer.from('nonce-1') }]
        })
        return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'result', attrs: { status: 'Success' } }] }
    }
    if (node.attrs.smax_id === '104') {
        return {
            tag: 'iq', attrs: { type: 'result' },
            content: [
                { tag: 'access_token', attrs: {}, content: Buffer.from('ad-token') },
                { tag: 'business_person', attrs: { id: 'person-1' } }
            ]
        }
    }
    throw new Error('unexpected query ' + JSON.stringify(node.attrs))
}

test('3257: getCatalog for another business uses graph.whatsapp.com/graphql/catalog', async () => {
    const { sock, fetchCalls, restore } = makeSock({
        fetchImpl: () => graphResponse({ data: { xwa_product_catalog_get_product_catalog: { product_catalog: { products: [product], paging: { after: 'cursor-2' } } } } })
    })
    try {
        const result = await sock.getCatalog({ jid: OTHER, limit: 50, cursor: 'cursor-1' })
        assert.equal(fetchCalls.length, 1)
        assert.equal(fetchCalls[0].url, WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
        assert.equal(fetchCalls[0].init.headers['X-WA-Device-ID'], undefined)
        assert.equal(fetchCalls[0].body.access_token, 'catalog-token')
        assert.equal(fetchCalls[0].body.doc_id, QueryIds.CATALOG)
        assert.equal(fetchCalls[0].body.lang, 'en_US')
        assert.deepEqual(fetchCalls[0].body.variables.request.product_catalog, {
            width: '100', height: '100', limit: '50', after: 'cursor-1',
            jid: OTHER, allow_shop_source: 'ALLOWSHOPSOURCE_FALSE'
        })
        assert.equal(result.nextPageCursor, 'cursor-2')
        assert.equal(result.products[0].isHidden, false)
    }
    finally { restore() }
})

test('3257: getCatalog for own account (PN or LID) uses Facebook GraphQL with the ad token', async () => {
    for (const jid of [undefined, ME_PN, ME_LID]) {
        let ctx
        ctx = makeSock({
            queryImpl: (node) => serveToken(ctx.ws)(node),
            fetchImpl: () => graphResponse({ data: { xfb_whatsapp_catalog: { product_catalog: { products: [{ ...product, is_hidden: 'TRUE' }], paging: { after: 'next-1' } } } } })
        })
        try {
            const result = await ctx.sock.getCatalog({ jid, limit: 25 })
            assert.equal(ctx.fetchCalls.length, 1)
            assert.equal(ctx.fetchCalls[0].url, FACEBOOK_GRAPHQL_ENDPOINT)
            assert.equal(ctx.fetchCalls[0].init.headers['X-WA-Device-ID'], '3')
            assert.equal(ctx.fetchCalls[0].body.access_token, 'ad-token')
            assert.equal(ctx.fetchCalls[0].body.doc_id, QueryIds.CATALOG_FETCH_OWN)
            assert.equal(ctx.fetchCalls[0].body.locale, 'en_US')
            assert.deepEqual(ctx.fetchCalls[0].body.variables.request, {
                product_catalog: { width: '100', height: '100', limit: '25', jid: ME_LID, allow_shop_source: false },
                platform: 'WEB'
            })
            assert.equal(result.products[0].isHidden, true)
        }
        finally { ctx.restore() }
    }
})

test('3257: getCollections maps the no-collections error code to an empty list', async () => {
    const { sock, fetchCalls, restore } = makeSock({
        fetchImpl: () => graphResponse({ errors: [{ code: 2498052, message: 'no collections' }] })
    })
    try {
        assert.deepEqual(await sock.getCollections(OTHER), { collections: [] })
        assert.equal(fetchCalls[0].body.doc_id, QueryIds.CATALOG_COLLECTIONS)
    }
    finally { restore() }
})

test('3257: getOrderDetails with sellerJid uses catalog GraphQL, without keeps legacy IQ', async () => {
    const queries = []
    const { sock, fetchCalls, restore } = makeSock({
        queryImpl: async (node) => {
            queries.push(node)
            return {
                tag: 'iq', attrs: { type: 'result' },
                content: [{
                    tag: 'order', attrs: { id: 'order-1' },
                    content: [
                        { tag: 'price', attrs: {}, content: [
                            { tag: 'total', attrs: {}, content: Buffer.from('15000') },
                            { tag: 'currency', attrs: {}, content: Buffer.from('USD') }
                        ] },
                        { tag: 'product', attrs: {}, content: [
                            { tag: 'id', attrs: {}, content: Buffer.from('p1') },
                            { tag: 'name', attrs: {}, content: Buffer.from('Loaf') },
                            { tag: 'price', attrs: {}, content: Buffer.from('15000') },
                            { tag: 'currency', attrs: {}, content: Buffer.from('USD') },
                            { tag: 'quantity', attrs: {}, content: Buffer.from('1') },
                            { tag: 'image', attrs: {}, content: [{ tag: 'url', attrs: {}, content: Buffer.from('https://img') }] }
                        ] }
                    ]
                }]
            }
        },
        fetchImpl: () => graphResponse({
            data: { xwa_checkout_get_order_info: { order: {
                price_details: { total_amount: 20000, currency: 'INR' },
                products: [{ id: 'p1', name: 'Sourdough', price: '10000', currency: 'INR', quantity: 2, media: { images: [{ request_image_url: 'https://img/p1' }] } }]
            } } }
        })
    })
    try {
        const details = await sock.getOrderDetails('order-1', 'tok-b64', '5511999999999:0@s.whatsapp.net')
        assert.equal(queries.length, 0)
        assert.equal(fetchCalls[0].url, WHATSAPP_CATALOG_GRAPHQL_ENDPOINT)
        assert.equal(fetchCalls[0].body.doc_id, QueryIds.ORDER_GET)
        assert.deepEqual(fetchCalls[0].body.variables.request.order, {
            jid: OTHER,
            token: { sensitive_string_value: 'tok-b64' },
            id: 'order-1',
            image_dimensions: { width: 100, height: 100 }
        })
        assert.deepEqual(details.price, { total: 20, currency: 'INR' })

        const legacy = await sock.getOrderDetails('order-1', 'tok-b64')
        assert.equal(queries.length, 1)
        assert.equal(queries[0].attrs.smax_id, '5')
        assert.deepEqual(legacy.price, { total: 15000, currency: 'USD' })
    }
    finally { restore() }
})

test('3257: public catalog query without a configured token fails clearly', async () => {
    const saved = process.env.WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN
    delete process.env.WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN
    const { sock, fetchCalls, restore } = makeSock({
        config: { catalogGraphQLAccessToken: undefined },
        fetchImpl: () => graphResponse({ data: {} })
    })
    try {
        await assert.rejects(() => sock.getCatalog({ jid: OTHER }), /catalogGraphQLAccessToken/)
        assert.equal(fetchCalls.length, 0)
    }
    finally {
        restore()
        if (saved !== undefined) process.env.WHATSAPP_CATALOG_GRAPHQL_ACCESS_TOKEN = saved
    }
})


test('catalog productCreate/productUpdate send url + retailer_id code and parse them back', async () => {
    let ctx
    const created = { ...product, id: 'p-created', url: 'https://example.com/product-1', retailer_id: 'TEST-1', price: '1000', currency: 'MAD' }
    const updated = { ...created, url: 'https://example.com/product-2', retailer_id: 'TEST-2', price: '2000' }
    ctx = makeSock({
        queryImpl: (node) => serveToken(ctx.ws)(node),
        fetchImpl: (n) => graphResponse({ data: n === 1
            ? { xfb_whatsapp_catalog_add_product: { product: created } }
            : { xfb_whatsapp_catalog_edit_product: { product: updated } } })
    })
    try {
        const input = {
            name: 'Test product',
            description: 'Description',
            images: [{ url: 'https://media.whatsapp.net/product.jpg' }],
            price: 1,
            currency: 'MAD',
            url: 'https://example.com/product-1',
            code: 'TEST-1'
        }
        const createResult = await ctx.sock.productCreate(input)
        assert.equal(ctx.fetchCalls[0].body.doc_id, QueryIds.CATALOG_ADD_PRODUCT)
        assert.deepEqual(ctx.fetchCalls[0].body.variables.input.product.product_info, {
            name: 'Test product',
            media: { image: [{ url: 'https://media.whatsapp.net/product.jpg' }] },
            is_hidden: false,
            description: 'Description',
            url: 'https://example.com/product-1',
            retailer_id: 'TEST-1',
            currency: 'MAD',
            price: '1000'
        })
        assert.equal(createResult.url, 'https://example.com/product-1')
        assert.equal(createResult.retailerId, 'TEST-1')
        assert.equal(createResult.code, 'TEST-1')
        assert.equal(createResult.price, 1)

        const updateResult = await ctx.sock.productUpdate('p-created', {
            ...input,
            price: 2,
            url: 'https://example.com/product-2',
            retailerId: undefined,
            code: 'TEST-2'
        })
        assert.equal(ctx.fetchCalls[1].body.doc_id, QueryIds.CATALOG_EDIT_PRODUCT)
        assert.equal(ctx.fetchCalls[1].body.variables.input.product.product_id, 'p-created')
        assert.equal(ctx.fetchCalls[1].body.variables.input.product.product_info.url, 'https://example.com/product-2')
        assert.equal(ctx.fetchCalls[1].body.variables.input.product.product_info.retailer_id, 'TEST-2')
        assert.equal(ctx.fetchCalls[1].body.variables.input.product.product_info.price, '2000')
        assert.equal(updateResult.url, 'https://example.com/product-2')
        assert.equal(updateResult.code, 'TEST-2')
        assert.equal(updateResult.price, 2)
    }
    finally { ctx.restore() }
})
