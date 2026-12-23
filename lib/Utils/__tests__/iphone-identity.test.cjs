const test = require('node:test')
const assert = require('node:assert')
const { generateLoginNode, generateRegistrationNode } = require('../validate-connection')
const { Browsers, resolveBrowser, getIosBrowserInfo, isIosBrowser } = require('../generics')
const { proto } = require('../../../WAProto')

const config = { browser: 'iphone', version: [2, 3000, 1060532718], countryCode: 'MA', syncFullHistory: false }

test('iphone identity resolves', () => {
    assert.deepStrictEqual(resolveBrowser('iphone'), ['iPhone', 'iOS', '18.2'])
    assert.deepStrictEqual(resolveBrowser('ios'), ['iPhone', 'iOS', '18.2'])
    assert.deepStrictEqual(Browsers.iphone('17.5'), ['iPhone', 'iOS', '17.5'])
    assert.ok(isIosBrowser('iphone'))
    assert.strictEqual(getIosBrowserInfo('android'), null)
})

test('iphone client payload is IOS without webInfo', () => {
    const payload = generateLoginNode('212669005128:99@s.whatsapp.net', config)
    assert.strictEqual(payload.userAgent.platform, proto.ClientPayload.UserAgent.Platform.IOS)
    assert.strictEqual(payload.userAgent.device, 'iPhone')
    assert.strictEqual(payload.userAgent.osVersion, '18.2')
    assert.ok(!payload.webInfo)
})

test('iphone registration deviceProps is IOS_PHONE', () => {
    const node = generateRegistrationNode({
        registrationId: 1234,
        signedPreKey: { keyId: 1, keyPair: { public: Buffer.alloc(32, 1) } },
        signedIdentityKey: { public: Buffer.alloc(32, 2) }
    }, config)
    const props = proto.DeviceProps.decode(node.devicePairingData.deviceProps)
    assert.strictEqual(props.platformType, proto.DeviceProps.PlatformType.IOS_PHONE)
    assert.strictEqual(props.os, 'iOS')
})
