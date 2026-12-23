const assert = require('assert')
const { A2UI } = require('../A2UI')

const ui = new A2UI()
const picker = ui.choicePicker('Tambahan', [{ label: 'Telur', value: 'telur' }], { id: 'tambahan', variant: 'multipleSelection' })
const single = ui.choicePicker('Porsi', [{ label: 'Biasa', value: 'biasa' }], { id: 'porsi', value: 'biasa' })
const note = ui.textField('Catatan', { id: 'catatan' })
ui.root([picker, single, note])
const components = JSON.parse(ui.build().data).createSurface.components
assert.deepStrictEqual(components.find(c => c.id === 'tambahan').value, [])
assert.deepStrictEqual(components.find(c => c.id === 'porsi').value, ['biasa'])
assert.strictEqual(components.find(c => c.id === 'catatan').value, '')
assert.strictEqual(components.find(c => c.id === 'catatan').variant, 'shortText')
// Bound form: inputs point at data-model paths and the submit action
// carries them in its event context, so answers can come back.
const form = new A2UI()
const extras = form.choicePicker('Tambahan', [{ label: 'Telur', value: 'telur' }], { id: 'tambahan', variant: 'multipleSelection', value: { path: '/tambahan' } })
const noteBound = form.textField('Catatan', { id: 'catatan', value: { path: '/catatan' } })
const submitLabel = form.text('Pesan Sekarang')
const submit = form.button(submitLabel, {
    action: { event: { name: 'submit', context: { tambahan: { path: '/tambahan' }, catatan: { path: '/catatan' } } } }
})
form.root([extras, noteBound, submit])
const surface = JSON.parse(form.build({ sendDataModel: true, dataModel: { tambahan: [], catatan: '' } }).data).createSurface
assert.strictEqual(surface.sendDataModel, true)
assert.deepStrictEqual(surface.dataModel, { tambahan: [], catatan: '' })
assert.deepStrictEqual(surface.components.find(c => c.id === 'tambahan').value, { path: '/tambahan' })
assert.deepStrictEqual(surface.components.find(c => c.id === 'catatan').value, { path: '/catatan' })
assert.deepStrictEqual(
    surface.components.find(c => c.component === 'Button').action.event.context,
    { tambahan: { path: '/tambahan' }, catatan: { path: '/catatan' } }
)
console.log('a2ui-defaults ok')
