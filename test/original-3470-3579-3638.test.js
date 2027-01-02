'use strict'
// Original #3470 (webview link button), #3579 (raw protobuf send with upload inside the proto)
// and #3638 (flattened WhatsApp Flow answers in getInteractiveResponse).
const { test } = require('node:test')
const assert = require('node:assert/strict')
const m = require('../lib')

const JID = '212600000000@s.whatsapp.net'
const mockUpload = (calls) => async (filePath, opts) => {
    calls?.push(opts)
    return { mediaUrl: 'https://mmg.example/x', directPath: '/v/t62/x' }
}
const TINY_JPEG = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
    'base64')

test('#3470 webview: true is an alias of useWebview on link buttons', async () => {
    for (const flag of [{ webview: true }, { useWebview: true }]) {
        const shorthand = await m.generateWAMessageContent({
            text: 't',
            nativeFlow: [{ text: 'Site', url: 'https://example.com', ...flag }]
        })
        const params = JSON.parse(shorthand.interactiveMessage.nativeFlowMessage.buttons[0].buttonParamsJson)
        assert.equal(params.webview_interaction, true)

        const typed = m.buildNativeFlowButton({ type: 'cta_url', text: 'Site', url: 'https://example.com', ...flag })
        assert.equal(JSON.parse(typed.buttonParamsJson).webview_interaction, true)
    }
    const plain = m.buildNativeFlowButton({ type: 'cta_url', text: 'Site', url: 'https://example.com' })
    assert.equal('webview_interaction' in JSON.parse(plain.buttonParamsJson), false)
})

const flowMessage = (responseMessage, name = 'galaxy_message') => ({
    message: {
        interactiveResponseMessage: {
            body: { text: 'done' },
            nativeFlowResponseMessage: {
                name,
                version: 1,
                paramsJson: JSON.stringify({
                    wa_flow_response_params: {
                        flow_id: '123',
                        flow_name: 'booking',
                        title: 'Booking',
                        response_message: typeof responseMessage === 'string'
                            ? responseMessage
                            : JSON.stringify(responseMessage)
                    }
                })
            }
        }
    }
})

test('#3638 getInteractiveResponse flattens Flow answers (v2 screens)', () => {
    const res = m.getInteractiveResponse(flowMessage({
        version: 2,
        screens: [
            {
                id: 'screen_1',
                components: [
                    { name: 'name', type: 'TextInput', label: 'Name', value: 'Mid' },
                    { name: 'secret', type: 'TextInput', label: { en: 'Secret' }, value: 'x', sensitive: true },
                    { name: 'broken', label: 'no type', value: 1 }
                ]
            },
            {
                id: 'screen_2',
                components: [{ name: 'name', type: 'TextInput', label: 'Name again', value: 'Last' }]
            }
        ]
    }))
    assert.equal(res.type, 'native_flow')
    assert.equal(res.name, 'galaxy_message')
    assert.equal(res.text, 'done')
    assert.equal(res.flowResponse.flowId, '123')
    assert.equal(res.flowResponse.flowName, 'booking')
    assert.equal(res.flowResponse.title, 'Booking')
    assert.deepEqual(res.flowResponse.answers, { name: 'Last', secret: 'x' })
    assert.deepEqual(res.flowResponse.fields.map(f => [f.screenId, f.name, f.isSensitive]), [
        ['screen_1', 'name', false],
        ['screen_1', 'secret', true],
        ['screen_2', 'name', false]
    ])
    assert.deepEqual(res.flowResponse.fields[1].label, { en: 'Secret' })
})

test('#3638 getInteractiveResponse flattens Flow answers (v1 response)', () => {
    const res = m.getInteractiveResponse(flowMessage({
        response: [{ id: 's1', components: [{ name: 'choice', type: 'RadioButtonsGroup', value: 'a' }] }]
    }))
    assert.deepEqual(res.flowResponse.answers, { choice: 'a' })
    assert.equal(res.flowResponse.fields[0].label, '')
})

test('#3638 malformed or non-Flow answers keep the old shape', () => {
    assert.equal(m.getInteractiveResponse(flowMessage('not json')).flowResponse, undefined)
    assert.equal(m.getInteractiveResponse(flowMessage({ version: 2 })).flowResponse, undefined)
    const other = m.getInteractiveResponse(flowMessage(
        { version: 2, screens: [{ id: 's', components: [{ name: 'a', type: 'TextInput', value: 1 }] }] },
        'quick_reply'))
    assert.equal(other.flowResponse, undefined)
})

test('#3579 raw envelope uploads media inside the proto (interactive header)', async () => {
    const calls = []
    const content = {
        raw: {
            interactiveMessage: {
                header: {
                    imageMessage: {
                        upload: Buffer.from('fakejpeg'),
                        caption: 'hi',
                        url: 'https://old.example/stale',
                        width: 10,
                        height: 10,
                        jpegThumbnail: Buffer.from([1, 2])
                    }
                },
                body: { text: 'Hi' },
                nativeFlowMessage: {
                    buttons: [{ name: 'cta_url', buttonParamsJson: '{"display_text":"S","url":"https://example.com","webview_interaction":true}' }],
                    messageVersion: 1
                }
            }
        }
    }
    const out = await m.generateWAMessageContent(content, { upload: mockUpload(calls), jid: JID })
    const header = out.interactiveMessage.header
    assert.equal(header.hasMediaAttachment, true)
    assert.equal(header.imageMessage.url, 'https://mmg.example/x')
    assert.equal(header.imageMessage.directPath, '/v/t62/x')
    assert.equal(header.imageMessage.caption, 'hi')
    assert.ok(header.imageMessage.mediaKey?.length)
    assert.ok(header.imageMessage.fileSha256?.length)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].mediaType, 'image')
    // the caller's object is not changed
    assert.ok(Buffer.isBuffer(content.raw.interactiveMessage.header.imageMessage.upload))
    assert.equal(content.raw.interactiveMessage.header.hasMediaAttachment, undefined)
})

test('#3579 raw: true still works and uploads a document', async () => {
    const out = await m.generateWAMessageContent(
        { raw: true, documentMessage: { upload: Buffer.from('pdf'), fileName: 'a.pdf', mimetype: 'application/pdf', caption: 'c' } },
        { upload: mockUpload(), jid: JID })
    assert.equal(out.documentMessage.fileName, 'a.pdf')
    assert.equal(out.documentMessage.caption, 'c')
    assert.equal(out.documentMessage.directPath, '/v/t62/x')
    assert.ok(out.documentMessage.mediaKey?.length)
})

test('#3579 raw without upload is sent as it is', async () => {
    const out = await m.generateWAMessageContent({ raw: { conversation: 'hi' } })
    assert.equal(out.conversation, 'hi')
    const legacy = await m.generateWAMessageContent({ raw: true, conversation: 'hi' })
    assert.equal(legacy.conversation, 'hi')
})

test('#3579 view-once wrapper strips the thumbnail and wins over viewOnce: false', async () => {
    const out = await m.generateWAMessageContent(
        { raw: { viewOnceMessage: { message: { imageMessage: { upload: Buffer.from('img'), viewOnce: false, width: 5, height: 5, jpegThumbnail: Buffer.from([9]) } } } } },
        { upload: mockUpload(), jid: JID })
    const image = out.viewOnceMessage.message.imageMessage
    assert.equal(image.url, 'https://mmg.example/x')
    assert.ok(!image.jpegThumbnail?.length)
})

test('#3579 jpegThumbnail: { upload } makes the thumbnail from an image', async () => {
    const out = await m.generateWAMessageContent(
        { raw: { extendedTextMessage: { text: 'x', jpegThumbnail: { upload: TINY_JPEG } } } },
        { upload: mockUpload(), jid: JID })
    assert.ok(out.extendedTextMessage.jpegThumbnail?.length > 0)

    const warnings = []
    const failed = await m.generateWAMessageContent(
        { raw: { extendedTextMessage: { text: 'x', jpegThumbnail: { upload: Buffer.from('notajpeg') } } } },
        { upload: mockUpload(), jid: JID, logger: { warn: (...args) => warnings.push(args) } })
    assert.ok(!failed.extendedTextMessage.jpegThumbnail?.length)
    assert.equal(warnings.length, 1)
})

test('#3579 raw upload validation happens before any upload', async () => {
    const calls = []
    await assert.rejects(
        m.generateWAMessageContent(
            { raw: { extendedTextMessage: { text: 'x', upload: Buffer.from('y') } } },
            { upload: mockUpload(calls), jid: JID }),
        (err) => err.output?.statusCode === 400)
    await assert.rejects(
        m.generateWAMessageContent({ raw: { imageMessage: { upload: Buffer.from('y') } } }),
        (err) => err.output?.statusCode === 400)
    await assert.rejects(
        m.generateWAMessageContent(
            { raw: { interactiveMessage: { header: { imageMessage: { upload: Buffer.from('a') }, videoMessage: { upload: Buffer.from('b') } }, body: { text: 'x' } } } },
            { upload: mockUpload(calls), jid: JID }),
        (err) => err.output?.statusCode === 400)
    await assert.rejects(
        m.generateWAMessageContent({ raw: { conversation: 'hi' }, text: 'helper' }),
        (err) => err.output?.statusCode === 400)
    assert.equal(calls.length, 0)
})
