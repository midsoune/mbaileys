const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const { MEDIA_PATH_MAP } = require('../lib/Defaults')

test('media_conn types from REPORT-3 are in MEDIA_PATH_MAP', () => {
    for (const type of ['newsletter-music-artwork','newsletter','product','profile','thumbnail-image','thumbnail-video','thumbnail-gif','thumbnail-profile','gif','ptt']) {
        assert.ok(MEDIA_PATH_MAP[type], type)
    }
})

test('stickers privacy category and blacklist merge exist', () => {
    const chats = fs.readFileSync(require.resolve('../lib/Socket/chats.js'), 'utf8')
    assert.match(chats, /stickers: 'stickers'/)
    assert.match(chats, /updateStickersPrivacy/)
    assert.match(chats, /settings\.blacklists/)
})
