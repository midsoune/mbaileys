'use strict'
// Original #3645 presence LID/lastSeen/group count, #3646 serverProps + tc token lifetime.
const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { isTcTokenExpired, canDeleteTcToken, shouldSendNewTcToken, DEFAULT_TC_TOKEN_LIFETIME } = require('../lib/Utils/tc-token-utils')
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')

const WEEK = 604800
const now = Math.floor(Date.now() / 1000)
const weeksAgo = (weeks) => (Math.floor(now / WEEK) - weeks) * WEEK

test('#3646 token counts the periods the server sent (26 weeks)', () => {
    const lifetime = { duration: WEEK, buckets: 26 }
    assert.equal(isTcTokenExpired(weeksAgo(25), lifetime, now), false)
    assert.equal(isTcTokenExpired(weeksAgo(25) - 1, lifetime, now), true)
    // default stays 4 weeks, and the old numeric "now" argument still works
    assert.deepEqual(DEFAULT_TC_TOKEN_LIFETIME, { duration: WEEK, buckets: 4 })
    assert.equal(isTcTokenExpired(weeksAgo(3), now), false)
    assert.equal(isTcTokenExpired(weeksAgo(4), now), true)
})

test('#3646 nothing younger than 26 weeks is deleted before the server told the lifetime', () => {
    assert.equal(canDeleteTcToken(weeksAgo(25), undefined, now), false)
    assert.equal(canDeleteTcToken(weeksAgo(26), undefined, now), true)
    assert.equal(canDeleteTcToken(weeksAgo(4), { duration: WEEK, buckets: 4 }, now), true)
})

test('#3646 one period is capped at 180 days, new token once per server period', () => {
    const max = 15552000
    const start = Math.floor(now / max) * max
    assert.equal(isTcTokenExpired(start, { duration: max * 10, buckets: 1 }, now), false)
    assert.equal(isTcTokenExpired(start - 1, { duration: max * 10, buckets: 1 }, now), true)
    const day = 86400
    const yesterday = (Math.floor(now / day) - 1) * day
    assert.equal(shouldSendNewTcToken(yesterday, { duration: day, buckets: 4 }, now), true)
    assert.equal(shouldSendNewTcToken(now, { duration: day, buckets: 4 }, now), false)
    assert.equal(shouldSendNewTcToken(undefined), true)
})

test('#3645 presence subscribes to the LID, lastSeen/group count guards', () => {
    const chats = read('lib/Socket/chats.js')
    assert.match(chats, /getLIDForPN\(normalizedToJid\)/)
    assert.match(chats, /to: lid \? WABinary_1\.jidNormalizedUser\(lid\)/)
    assert.match(chats, /lastSeen: \/\^\\d\+\$\/\.test\(attrs\.last/)
    assert.match(chats, /groupOnlineCount: attrs\.count \? \+attrs\.count : WABinary_1\.isJidGroup\(originalJid\)/)
})

test('#3646 serverProps saved in creds and restored at start', () => {
    const chats = read('lib/Socket/chats.js')
    assert.match(chats, /savedServerProps\(authState\.creds\)/)
    assert.match(chats, /hash: saved \? saved\.hash : ''/)
    assert.match(chats, /serverProps: \{ hash, values \}/)
    assert.match(chats, /tcTokenLifetime = lifetime\('865', '909'\)/)
    assert.match(chats, /tcTokenSentLifetime = lifetime\('996', '997'\)/)
    assert.match(read('lib/Utils/auth-utils.js'), /serverProps: undefined/)
})
