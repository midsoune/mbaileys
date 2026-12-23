require('../../..')

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { generateWAMessageContent } = require('../messages')

// 1x1 jpeg
const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
    'base64'
)
const options = {
    upload: async () => ({ url: 'https://example.com/media', directPath: '/v/test' })
}
const gen = annotation => generateWAMessageContent({ image: jpeg, annotation }, options)

describe('media annotation variants', () => {
    test('url annotation link sticker shape', async () => {
        const m = await gen({ url: 'https://example.com/product-1', title: 'Open' })
        const [a] = m.imageMessage.interactiveAnnotations
        assert.equal(a.tapAction.tapUrl, 'https://example.com/product-1')
        assert.equal(a.tapAction.title, 'Open')
        assert.equal(a.statusLinkType, 1) // RASTERIZED_LINK_PREVIEW
        assert.equal(a.shouldSkipConfirmation, undefined)
        assert.deepEqual(a.polygonVertices, [
            { x: 0.25, y: 0.4 }, { x: 0.75, y: 0.4 }, { x: 0.75, y: 0.6 }, { x: 0.25, y: 0.6 }
        ])
    })

    test('url annotation without title omits title', async () => {
        const m = await gen({ url: 'https://example.com/product-1' })
        const [a] = m.imageMessage.interactiveAnnotations
        assert.equal(a.tapAction.title, undefined)
        assert.equal(a.statusLinkType, 1)
    })

    test('location annotation', async () => {
        const m = await gen({ location: { latitude: 33.5731, longitude: -7.5898, name: 'Casablanca' } })
        const [a] = m.imageMessage.annotations
        assert.equal(a.location.degreesLatitude, 33.5731)
        assert.equal(a.location.degreesLongitude, -7.5898)
        assert.equal(a.location.name, 'Casablanca')
    })

    test('newsletter annotation still works', async () => {
        const m = await gen({
            newsletterJid: '120363000000000000@newsletter',
            serverMessageId: 123,
            newsletterName: 'Channel name'
        })
        const [a] = m.imageMessage.annotations
        assert.equal(a.newsletter.newsletterJid, '120363000000000000@newsletter')
        assert.equal(a.newsletter.serverMessageId, 123)
    })

    test('accessibilityText alone sets label, no action', async () => {
        const m = await gen({ accessibilityText: 'A test image' })
        const [a] = m.imageMessage.annotations
        assert.equal(m.imageMessage.accessibilityLabel, 'A test image')
        assert.equal(a.tapAction, undefined)
        assert.equal(a.newsletter, undefined)
        assert.equal(a.location, undefined)
    })

    test('custom polygon and invalid shapes', async () => {
        const polygonVertices = [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.1 }, { x: 0.5, y: 0.5 }]
        const m = await gen({ url: 'https://example.com', polygonVertices })
        assert.deepEqual(m.imageMessage.interactiveAnnotations[0].polygonVertices, polygonVertices)
        await assert.rejects(gen({ url: 'not a url' }), /valid URL/)
        await assert.rejects(gen({ location: { latitude: 999, longitude: 0 } }), /latitude/)
        await assert.rejects(gen({}), /requires url, location, newsletterJid, or accessibilityText/)
    })

    test('url annotation embeddedAction + statusLinkType variants', async () => {
        for (const statusLinkType of [1, 2]) {
            const m = await gen({ url: 'https://example.com', statusLinkType, embeddedAction: true })
            const [a] = m.imageMessage.interactiveAnnotations
            assert.equal(a.statusLinkType, statusLinkType)
            assert.equal(a.embeddedAction, true)
        }
    })
})
