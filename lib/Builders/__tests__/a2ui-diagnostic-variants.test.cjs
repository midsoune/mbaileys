const assert = require('assert')
const { A2UI, sendA2UIWidget } = require('../A2UI')

// LOCAL DIAGNOSTIC VARIANTS ONLY — nothing here is live-verified.
// Live tests returned form_message paramsJson {} for unbound and bound
// forms alike; selections/note not returning is UNSOLVED. These fixtures
// pin the shapes a future live test can pick from, one at a time.

const boundForm = () => {
    const ui = new A2UI()
    const extras = ui.choicePicker('Tambahan', [{ label: 'Telur', value: 'telur' }],
        { id: 'tambahan', variant: 'multipleSelection', value: { path: '/tambahan' } })
    const note = ui.textField('Catatan', { id: 'catatan', value: { path: '/catatan' } })
    const label = ui.text('Pesan Sekarang')
    const submit = ui.button(label, {
        action: { event: { name: 'submit', context: { tambahan: { path: '/tambahan' }, catatan: { path: '/catatan' } } } }
    })
    ui.root([extras, note, submit])
    return ui
}
const dataModel = { tambahan: [], catatan: '' }

// Variant 1 (default 'surface'): sendDataModel/dataModel in createSurface.
let data = JSON.parse(boundForm().build({ sendDataModel: true, dataModel }).data)
assert.strictEqual(data.createSurface.sendDataModel, true)
assert.deepStrictEqual(data.createSurface.dataModel, dataModel)
assert.strictEqual(data.dataModel, undefined)

// Variant 2 ('root'): siblings of createSurface, nothing inside it.
data = JSON.parse(boundForm().build({ sendDataModel: true, dataModel, dataModelPlacement: 'root' }).data)
assert.strictEqual(data.sendDataModel, true)
assert.deepStrictEqual(data.dataModel, dataModel)
assert.strictEqual(data.createSurface.dataModel, undefined)
assert.strictEqual(data.createSurface.sendDataModel, undefined)

// Variant 3 ('update'): separate updateDataModel beside createSurface.
data = JSON.parse(boundForm().build({ dataModel, dataModelPlacement: 'update' }).data)
assert.strictEqual(data.createSurface.dataModel, undefined)
assert.deepStrictEqual(data.updateDataModel.value, dataModel)
assert.strictEqual(data.updateDataModel.surfaceId, data.createSurface.surfaceId)
assert.strictEqual(data.updateDataModel.path, '/')

assert.throws(() => boundForm().build({ dataModelPlacement: 'nope' }), TypeError)

// form_message structure variants via sendA2UIWidget knobs, captured with
// a fake client (no live send): defaults keep '{}'/1; messageParams and
// messageVersion override messageParamsJson/messageVersion.
const capture = async options => {
    let relayed
    const client = { user: { id: '1@s.whatsapp.net' }, relayMessage: async (jid, message) => { relayed = message } }
    await sendA2UIWidget(client, '2@s.whatsapp.net', {
        a2ui: boundForm(),
        buttons: [{ name: 'form_message', params: {} }],
        ...options
    })
    return relayed.interactiveMessage.nativeFlowMessage
}

;(async () => {
    let flow = await capture({})
    assert.strictEqual(flow.buttons[0].name, 'form_message')
    assert.strictEqual(flow.messageParamsJson, '{}')
    assert.strictEqual(flow.messageVersion, 1)

    flow = await capture({ messageParams: { flow_action: 'submit' }, messageVersion: 2, dataModel, dataModelPlacement: 'root' })
    assert.strictEqual(flow.messageParamsJson, '{"flow_action":"submit"}')
    assert.strictEqual(flow.messageVersion, 2)

    console.log('a2ui-diagnostic-variants ok')
})().catch(err => { console.error(err); process.exit(1) })
