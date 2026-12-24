const test = require('node:test')
const assert = require('node:assert/strict')
const {
    buildAcceptCallNode,
    buildMuteCallNode,
    buildTerminateCallNode,
    buildCallDurationNode,
    parseCallSignalingDetails,
    getCallStatusFromNode
} = require('../generics')

test('acceptCall node matches WA Web capture shape', () => {
    assert.deepEqual(buildAcceptCallNode('CALL1', 'peer@lid'), {
        tag: 'accept',
        attrs: { 'call-id': 'CALL1', 'call-creator': 'peer@lid' },
        content: [
            { tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
            { tag: 'net', attrs: { medium: '2' } },
            { tag: 'encopt', attrs: { keygen: '2' } }
        ]
    })
    assert.deepEqual(parseCallSignalingDetails(buildAcceptCallNode('CALL1', 'peer@lid')), {
        audioRates: [16000], medium: 2, keygen: 2
    })
})

test('mute_v2 sends and parses mute state', () => {
    assert.equal(buildMuteCallNode('CALL1', 'peer@lid', true).attrs['mute-state'], '1')
    assert.equal(buildMuteCallNode('CALL1', 'peer@lid', false).attrs['mute-state'], '0')
    assert.deepEqual(parseCallSignalingDetails(buildMuteCallNode('CALL1', 'peer@lid', false)), {
        muteState: 0, muted: false
    })
    assert.equal(getCallStatusFromNode({ tag: 'mute_v2', attrs: {} }), 'mute_v2')
})

test('terminate and @call duration carry millisecond durations', () => {
    const terminate = buildTerminateCallNode('CALL1', 'peer@lid', { durationMs: 9673.4 })
    assert.deepEqual(terminate.attrs, {
        'call-id': 'CALL1', 'call-creator': 'peer@lid', duration: '9673', audio_duration: '9673'
    })
    assert.deepEqual(parseCallSignalingDetails(terminate), { durationMs: 9673, audioDurationMs: 9673 })

    const duration = buildCallDurationNode('CALL1', 'peer@lid', 'peer@lid', { audioDurationMs: 9693 })
    assert.deepEqual(duration.attrs, {
        'call-id': 'CALL1', 'call-creator': 'peer@lid', peer: 'peer@lid', type: '1x1', audio_duration: '9693'
    })
    assert.deepEqual(parseCallSignalingDetails(duration), {
        audioDurationMs: 9693, peer: 'peer@lid', callType: '1x1'
    })
    assert.equal(getCallStatusFromNode(duration), 'duration')
})
