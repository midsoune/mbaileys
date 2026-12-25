require('../../..')

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('events')
const { generateRichAIResponseContent } = require('../message-composer')
const { generateWAMessageContent } = require('../messages')
const { MessageSecurityStore, findUnknownReceiptIds } = require('../message-security')
const { parseNewsletterLiveUpdate } = require('../newsletter-live-update-utils')
const { makeStatusActionMethods } = require('../../Socket/status-actions')
const { makeInMemoryStore } = require('../../Store/make-in-memory-store')

describe('ported rich response and event features', () => {
    test('generates MusicMessage and poll-option addition payloads', async () => {
        const music = await generateWAMessageContent({
            music: { songUri: 'https://example.com/song.mp3' }
        }, {})
        assert.equal(music.musicMessage.songUri, 'https://example.com/song.mp3')

        const pollAddition = await generateWAMessageContent({
            pollAddOption: {
                pollCreationMessageKey: {
                    remoteJid: 'chat@s.whatsapp.net',
                    id: 'poll-1'
                },
                option: 'Maybe'
            }
        }, {})
        assert.equal(pollAddition.pollAddOptionMessage.addOption.optionName, 'Maybe')

        // regression: the `option: '…'` shape above (accepted by
        // modern-messages.js) used to throw here; the older shapes must
        // keep working too, and a missing option must still be rejected
        const key = { remoteJid: 'chat@s.whatsapp.net', id: 'poll-1' }
        for (const pollAddOption of [
            { pollCreationMessageKey: key, optionName: 'Maybe' },
            { pollCreationMessageKey: key, option: { optionName: 'Maybe' } },
            { pollCreationMessageKey: key, addOption: { optionName: 'Maybe' } }
        ]) {
            const generated = await generateWAMessageContent({ pollAddOption }, {})
            assert.equal(generated.pollAddOptionMessage.addOption.optionName, 'Maybe')
            assert.equal(generated.pollAddOptionMessage.pollCreationMessageKey.id, 'poll-1')
        }
        await assert.rejects(
            generateWAMessageContent({ pollAddOption: { pollCreationMessageKey: key } }, {}),
            /pollAddOption requires/
        )
    })

    test('composes ordered text and table sections into a rich response', () => {
        const generated = generateRichAIResponseContent({
            sections: [
                { type: 'text', value: 'Summary' },
                { type: 'table', value: { headers: ['Item'], rows: [['Tea']] } }
            ]
        })
        // no Meta AI bot attribution by default: plain richResponseMessage
        assert.equal(generated.message.botForwardedMessage, undefined)
        const richResponse = generated.message.richResponseMessage

        assert.deepEqual(richResponse.submessages.map(section => section.messageType), [2, 4])
        assert.ok(richResponse.unifiedResponse)
    })

    test('encodes grid, inline image, dynamic media, map, and carousel sections', () => {
        const { proto } = require('../../..')
        const generated = generateRichAIResponseContent({
            sections: [
                { type: 'gridImage', value: { imageUrls: ['https://example.com/a.jpg', 'https://example.com/b.jpg'] } },
                { type: 'inlineImage', value: { url: 'https://example.com/a.jpg', alignment: 'CENTER' } },
                { type: 'dynamic', value: { url: 'https://example.com/a.gif', mediaType: 'GIF', loopCount: 2 } },
                { type: 'map', value: { centerLatitude: 1, centerLongitude: 2 } },
                { type: 'contentItems', value: { items: [{ reelItem: { title: 'Video' } }] } }
            ]
        })

        assert.equal(proto.Message.verify(generated.message), null)
        assert.equal(generated.message.richResponseMessage.submessages.length, 5)
    })

    test('parses newsletter live-update metadata', () => {
        const node = {
            tag: 'newsletter',
            content: [{
                tag: 'live_updates',
                attrs: {},
                content: [{
                    tag: 'messages',
                    attrs: {},
                    content: [{
                        tag: 'message',
                        attrs: { server_id: '12' },
                        content: [{
                            tag: 'reactions',
                            attrs: {},
                            content: [{ tag: 'reaction', attrs: { code: '👍', count: '3' } }]
                        }]
                    }]
                }]
            }]
        }

        assert.deepEqual(parseNewsletterLiveUpdate(node, '123@newsletter'), {
            newsletter: '123@newsletter',
            messages: [{ serverId: 12, reactions: [{ code: '👍', count: 3 }] }]
        })
    })

    test('reports only unknown outgoing receipt IDs and checks known edit authors', async () => {
        const persisted = {}
        const keys = {
            get: async (type, ids) => ({ [ids[0]]: persisted[ids[0]] }),
            set: async value => Object.assign(persisted, value)
        }
        const store = new MessageSecurityStore(keys, { warn() {} })

        await store.recordSent('sent-1', 'chat@s.whatsapp.net', 'me@s.whatsapp.net')
        assert.deepEqual(await findUnknownReceiptIds(['sent-1', 'unknown'], store), ['unknown'])

        await store.rememberMessage({
            key: { id: 'original', remoteJid: 'chat@s.whatsapp.net', participant: 'author@s.whatsapp.net' },
            message: { conversation: 'hello' }
        }, { id: 'me@s.whatsapp.net' })
        assert.equal(await store.checkEditAuthorization('original', {
            key: { remoteJid: 'chat@s.whatsapp.net', participant: 'author@s.whatsapp.net' }
        }, { id: 'me@s.whatsapp.net' }), true)
        assert.equal(await store.checkEditAuthorization('original', {
            key: { remoteJid: 'chat@s.whatsapp.net', participant: 'other@s.whatsapp.net' }
        }, { id: 'me@s.whatsapp.net' }), false)

        await store.flush()
    })

    test('matches a status author against every configured filter', async () => {
        const ev = new EventEmitter()
        let received = false
        const methods = makeStatusActionMethods({
            socket: { sendMessage() {}, readMessages() {} },
            ev,
            authState: { creds: { me: { id: 'me@s.whatsapp.net' } } },
            lidMapping: {},
            logger: { debug() {}, error() {} }
        })
        methods.onStatusMessage(() => { received = true }, {
            from: ['wrong@s.whatsapp.net', 'author@s.whatsapp.net']
        })

        ev.emit('messages.upsert', {
            messages: [{
                key: { remoteJid: 'status@broadcast', participant: 'author@s.whatsapp.net', id: 'status-1' },
                message: { imageMessage: {} }
            }],
            type: 'notify'
        })
        await new Promise(resolve => setImmediate(resolve))

        assert.equal(received, true)
    })

    test('normalizes message JIDs for event storage, lookup, deletion, and restore', async () => {
        const logger = { debug() {}, error() {} }
        const rawJid = '123456:3@s.whatsapp.net'
        const normalizedJid = '123456@s.whatsapp.net'
        const message = {
            key: { remoteJid: rawJid, id: 'message-1' },
            message: { conversation: 'hello' },
            messageTimestamp: 1
        }
        const ev = new EventEmitter()
        const store = makeInMemoryStore({ logger })
        store.bind(ev)

        ev.emit('messages.upsert', { messages: [message], type: 'notify' })
        assert.equal((await store.loadMessage(normalizedJid, 'message-1')).message.conversation, 'hello')
        assert.equal((await store.mostRecentMessage(normalizedJid)).key.id, 'message-1')
        assert.equal((await store.loadMessages(normalizedJid, 1)).length, 1)

        ev.emit('messages.delete', {
            keys: [{ remoteJid: '123456:7@s.whatsapp.net', id: 'message-1' }]
        })
        assert.equal(await store.loadMessage(normalizedJid, 'message-1'), undefined)

        const restoredStore = makeInMemoryStore({ logger })
        restoredStore.fromJSON({
            chats: [],
            contacts: {},
            labels: {},
            labelAssociations: [],
            messages: { [rawJid]: [message] }
        })
        assert.equal((await restoredStore.loadMessage(normalizedJid, 'message-1')).message.conversation, 'hello')
    })
})
