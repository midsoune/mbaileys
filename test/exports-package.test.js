'use strict'
// Public-surface and packaging contracts (F18/F19/F20/F28). These fail
// when a barrel gains a clashing name, index.d.ts drifts from the runtime
// exports, workflows lose the lockfile, or README claims drift again.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.join(__dirname, '..')
const m = require('../lib')
const pkg = require('../package.json')

test('core exports exist and DisconnectReason contract holds', () => {
    for (const name of ['makeWASocket', 'default', 'proto', 'useMultiFileAuthState',
        'CFC', 'CFCBuilder', 'AIRich', 'A2UI', 'sendA2UIWidget', 'Button', 'Carousel',
        'extractAudioStickerMessage', 'LabelAssociationType', 'RichSubMessageType',
        'isValidJid', 'isUserJid', 'logger']) {
        assert.ok(name in m, name)
    }
    assert.equal(m.default, m.makeWASocket)
    assert.deepEqual({ ...m.DisconnectReason }, {
        connectionClosed: 428, connectionLost: 408, connectionReplaced: 440,
        timedOut: 408, loggedOut: 401, badSession: 500, restartRequired: 515,
        multideviceMismatch: 411, forbidden: 403, unavailableService: 503
    })
})

test('no name clashes between barrels (same reference is allowed)', () => {
    const barrels = {
        WAProto: require('../WAProto'), Utils: require('../lib/Utils'),
        Types: require('../lib/Types'), Store: require('../lib/Store'),
        Defaults: require('../lib/Defaults'), WABinary: require('../lib/WABinary'),
        WAM: require('../lib/WAM'), WAUSync: require('../lib/WAUSync')
    }
    const seen = new Map()
    const clashes = []
    for (const [name, mod] of Object.entries(barrels)) {
        for (const key of Object.keys(mod)) {
            if (key === 'default') continue
            if (seen.has(key) && seen.get(key).value !== mod[key]) {
                clashes.push(`${key}: ${seen.get(key).barrel} vs ${name}`)
            } else if (!seen.has(key)) {
                seen.set(key, { barrel: name, value: mod[key] })
            }
        }
    }
    assert.deepEqual(clashes, [])
})

test('every Utils/Types module is reachable from its barrel', () => {
    for (const dir of ['lib/Utils', 'lib/Types']) {
        const index = fs.readFileSync(path.join(root, dir, 'index.js'), 'utf8')
        for (const file of fs.readdirSync(path.join(root, dir))) {
            if (!file.endsWith('.js') || file === 'index.js') continue
            if (dir === 'lib/Utils' && file === 'logger.js') continue // exported as `logger`
            if (dir === 'lib/Types' && file === 'Call.js') continue // type-only contract doc
            assert.ok(index.includes(`./${file.slice(0, -3)}`), `${dir}/${file} not in barrel`)
        }
    }
})

test('index.d.ts declares every runtime export', () => {
    const dts = fs.readFileSync(path.join(root, 'index.d.ts'), 'utf8')
    const declared = new Set([...dts.matchAll(/export declare (?:const|function) ([A-Za-z_$][\w$]*)/g)].map(x => x[1]))
    declared.add('default')
    const missing = Object.keys(m).filter(k => !declared.has(k))
    assert.deepEqual(missing, [], 'regenerate with: node scripts/generate-types.js')
})

test('package exports map, lockfile and workflows agree', () => {
    assert.equal(pkg.main, 'lib/index.js')
    assert.equal(pkg.types, 'index.d.ts')
    assert.equal(pkg.exports['.'].default, './lib/index.js')
    assert.equal(pkg.exports['.'].types, './index.d.ts')
    assert.ok(pkg.exports['./WAProto'])
    assert.ok(fs.existsSync(path.join(root, 'package-lock.json')), 'root package-lock.json (F19)')
    const lock = require('../package-lock.json')
    assert.equal(lock.name, pkg.name)
    assert.equal(lock.version, pkg.version)
    // TODO(ci.yml): re-add 'ci.yml' here once it installs with
    // `npm ci --ignore-scripts` (plus the lint --max-warnings=163 ratchet).
    // The GitHub App token cannot push .github/workflows/* (403), so
    // that one-line workflow change must be pushed by the repo owner;
    // until then ci.yml still uses `npm install --ignore-scripts`.
    for (const wf of ['create-release.yml', 'publish-github-packages.yml']) {
        const text = fs.readFileSync(path.join(root, '.github/workflows', wf), 'utf8')
        assert.ok(text.includes('npm ci'), `${wf} must install from the lockfile`)
        assert.ok(!text.includes('npm install'), `${wf} must not use npm install`)
    }
    assert.ok(pkg.scripts.test.includes('node --test'))
    assert.equal(pkg.resolutions, undefined)
    assert.equal(pkg.packageManager, undefined)
})

test('self-reference imports resolve through the exports map', () => {
    assert.equal(require('mbaileys').makeWASocket, m.makeWASocket)
    assert.ok(require('mbaileys/WAProto').proto)
    assert.equal(require('mbaileys/package.json').name, 'mbaileys')
})

test('ESM named imports resolve (cjs-module-lexer follows __exportStar)', async () => {
    const esm = await import('../lib/index.js')
    for (const name of ['makeWASocket', 'generateWAMessageContent', 'generateMessageID', 'DisconnectReason']) {
        assert.ok(esm[name], name)
    }
})

test('websocket contract: wss required, options allowlisted', () => {
    const { validateWebSocketConfig } = require('../lib/Socket/Client/websocket')
    assert.deepEqual(validateWebSocketConfig('wss://web.whatsapp.com/ws/chat', {}), {})
    assert.throws(() => validateWebSocketConfig('ws://localhost:1', {}), /wss/)
    assert.deepEqual(validateWebSocketConfig('ws://localhost:1', { allowInsecureWebSocket: true }), {})
    assert.throws(() => validateWebSocketConfig('wss://x', { webSocketOptions: { rejectUnauthorized: false } }), /not supported/)
    assert.throws(() => validateWebSocketConfig('wss://x', { webSocketOptions: { maxPayload: -1 } }), /maxPayload/)
})

test('no lib file grows past the size ratchet (F21)', () => {
    // lib/ is the source; giant files only shrink or split with tests.
    // Ratchet: lower these numbers when a file shrinks, never raise them.
    const LIMITS = { total: 6000, over3000: 4 }
    let over = 0
    const walk = dir => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name)
            if (entry.isDirectory()) walk(full)
            else if (entry.name.endsWith('.js')) {
                if (full.endsWith(path.join('WAM', 'constants.js'))) continue // generated data table
                const lines = fs.readFileSync(full, 'utf8').split('\n').length
                assert.ok(lines <= LIMITS.total, `${full} has ${lines} lines`)
                if (lines > 3000) over++
            }
        }
    }
    walk(path.join(root, 'lib'))
    assert.ok(over <= LIMITS.over3000, `${over} files over 3000 lines`)
})
