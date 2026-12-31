const { test } = require('node:test')
const assert = require('node:assert/strict')
const { LIDMappingStore } = require('../lib/Signal/lid-mapping')
const { makeDeviceLookups } = require('../lib/Socket/device-cache')
const { forgetDeviceFromMemory } = require('../lib/Socket/sender-key-memory')

const makeStore = (rows) => new LIDMappingStore({
    get: async (_type, ids) => Object.fromEntries(ids.filter(id => id in rows).map(id => [id, rows[id]])),
    set: async () => {}
}, null, null, null)

test('#3675a: a lone LID row is not trusted, a confirmed pair is', async () => {
    const lone = makeStore({ '212600000001': '111111111111111' })
    assert.equal(await lone.peekLIDUserForPN('212600000001'), null)
    assert.deepEqual(await lone.getLIDsForPNs(['212600000001@s.whatsapp.net'], { useUSync: false }), [])

    const loneReverse = makeStore({ '111111111111111_reverse': '212600000001' })
    assert.equal(await loneReverse.getPNForLID('111111111111111@lid'), null)

    const pair = makeStore({ '212600000001': '111111111111111', '111111111111111_reverse': '212600000001' })
    assert.equal(await pair.peekLIDUserForPN('212600000001'), '111111111111111')
    const batch = await pair.getLIDsForPNs(['212600000001@s.whatsapp.net'], { useUSync: false })
    assert.equal(batch[0].lid, '111111111111111:0@lid')
})

test('#3675b: device lookups track lists changed while in flight', () => {
    const lookups = makeDeviceLookups()
    const lookup = lookups.start(['212600000001@s.whatsapp.net', '111111111111111@lid'])
    lookups.markChanged(['111111111111111@lid'])
    assert.deepEqual([...lookup.changed], ['111111111111111@lid'])
    assert.equal(lookups.keys().length, 2)
    lookup.end()
    assert.equal(lookups.keys().length, 0)
})

test('#3675c: a forgotten device stays listed with false', () => {
    const memory = { '212600000001:2@s.whatsapp.net': true, '212600000002:0@s.whatsapp.net': true }
    assert.deepEqual(forgetDeviceFromMemory(memory, '212600000001:2@s.whatsapp.net', null),
        { '212600000001:2@s.whatsapp.net': false, '212600000002:0@s.whatsapp.net': true })
    // already false: nothing to write
    assert.equal(forgetDeviceFromMemory({ '212600000001:2@s.whatsapp.net': false }, '212600000001:2@s.whatsapp.net', null), undefined)
    // not listed, no mapping: everyone re-gets the key, all stay listed
    assert.deepEqual(forgetDeviceFromMemory(memory, '212600000009:1@s.whatsapp.net', null),
        { '212600000001:2@s.whatsapp.net': false, '212600000002:0@s.whatsapp.net': false })
})
