"use strict"

/**
 * .

 * A2UI payloads follow the public A2UI catalog format.

 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.sendA2UIWidget = exports.A2UI = void 0

const crypto_1 = require("crypto")
const messages_1 = require("../Utils/messages")

class A2UI {
    constructor({ catalogId = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json', version = 'v0.9' } = {}) {
        this._version = version
        this._catalogId = catalogId
        this._components = new Map()
        this._counter = 0
        this._rootChildren = []
    }

    _nextId(prefix) {
        return `${prefix}_${(this._counter++).toString(36)}`
    }

    _register(id, component, extra = {}) {
        id = id || this._nextId(component.toLowerCase())
        if (this._components.has(id)) throw new Error(`Component id "${id}" already used`)
        this._components.set(id, { id, component, ...extra })
        return id
    }

    text(text, { id, variant = 'body' } = {}) {
        return this._register(id, 'Text', { text, variant })
    }

    image(url, { id, variant, fit = 'cover' } = {}) {
        return this._register(id, 'Image', { url, ...(variant ? { variant } : {}), fit })
    }

    header(url, options = {}) {
        return this.image(url, { ...options, variant: options.variant || 'header' })
    }

    video(url, { id } = {}) {
        return this._register(id, 'Video', { url })
    }

    checkbox(label, { id, value = false } = {}) {
        return this._register(id, 'CheckBox', { label, value })
    }

    textField(label, { id, variant = 'shortText', value = '' } = {}) {
        return this._register(id, 'TextField', { label, variant, value })
    }

    button(childId, { id, variant = 'primary', action } = {}) {
        if (!childId) throw new TypeError('button(childId) requires a child component id')
        return this._register(id, 'Button', { child: childId, variant, ...(action ? { action } : {}) })
    }

    card(childId, { id } = {}) {
        if (!childId) throw new TypeError('card(childId) requires a child component id')
        return this._register(id, 'Card', { child: childId })
    }

    column(children = [], { id, justify, align } = {}) {
        if (!Array.isArray(children) || !children.length) throw new TypeError('column(children) requires at least one child id')
        return this._register(id, 'Column', { children, ...(justify ? { justify } : {}), ...(align ? { align } : {}) })
    }

    row(children = [], { id } = {}) {
        if (!Array.isArray(children) || !children.length) throw new TypeError('row(children) requires at least one child id')
        return this._register(id, 'Row', { children })
    }

    divider({ id } = {}) {
        return this._register(id, 'Divider')
    }

    choicePicker(label, options, { id, variant = 'mutuallyExclusive', value = [], displayStyle = 'checkbox', filterable = false } = {}) {
        if (!Array.isArray(options) || !options.length) {
            throw new TypeError('choicePicker requires a non-empty options array')
        }
        return this._register(id, 'ChoicePicker', {
            label,
            variant,
            // A { path } binding stays as-is; literals become a list.
            value: Array.isArray(value) || (value && typeof value === 'object' && typeof value.path === 'string') ? value : [value],
            options,
            displayStyle,
            filterable
        })
    }

    root(children) {
        if (!Array.isArray(children) || !children.length) throw new TypeError('root(children) requires a non-empty array')
        this._rootChildren = [...children]
        return this
    }

    only(componentId) {
        if (!componentId) throw new TypeError('only(componentId) requires a component id')
        return this.root([componentId])
    }

    imageOnly(url, options = {}) {
        return this.only(this.image(url, { ...options, variant: options.variant || 'header' }))
    }

    videoOnly(url, options = {}) {
        return this.only(this.video(url, options))
    }

    headerOnly(url, options = {}) {
        return this.only(this.header(url, options))
    }

    cardOnly(childId, options = {}) {
        return this.only(this.card(childId, options))
    }

    listCard({ title, items, fallbackText, uuid = (0, crypto_1.randomUUID)() } = {}) {
        if (!title) throw new TypeError('listCard requires a title')
        if (!Array.isArray(items) || !items.length) throw new TypeError('listCard requires a non-empty items array')
        this._listCardPayload = {
            uuid,
            data: JSON.stringify({
                type: 'list_card',
                title,
                fallback_text: fallbackText || '',
                items: items.map(item => ({
                    asset_id: item.assetId || (0, crypto_1.randomUUID)().replace(/-/g, '').slice(0, 17),
                    asset_type: item.assetType || 'PRODUCT_ITEM',
                    title: item.title,
                    trailing_label: item.price || item.trailingLabel || '',
                    trailing_emphasis: item.emphasis || 'strong'
                }))
            }),
            type: 'im_a2ui',
            fallback: fallbackText || ''
        }
        return this
    }

    // dataModelPlacement is a LOCAL DIAGNOSTIC knob, not a proven fix:
    // live tests returned form_message paramsJson {} for both unbound and
    // bound forms, so where WhatsApp expects the data model is still open.
    // 'surface' (default): sendDataModel/dataModel inside createSurface.
    // 'root': siblings of createSurface. 'update': a separate
    // updateDataModel object beside createSurface (A2UI-spec shape).
    build({ uuid = (0, crypto_1.randomUUID)(), surfaceId, type = 'im_a2ui', wrapped = true, sendDataModel, dataModel, dataModelPlacement = 'surface' } = {}) {
        if (this._listCardPayload) return { ...this._listCardPayload }
        if (!this._rootChildren.length) throw new Error('Call root([...ids]) before build()')
        if (!['surface', 'root', 'update'].includes(dataModelPlacement)) {
            throw new TypeError("dataModelPlacement must be 'surface', 'root' or 'update'")
        }
        const components = [
            { id: 'root', component: 'Column', children: [...this._rootChildren] },
            ...this._components.values()
        ]
        const resolvedSurfaceId = surfaceId || `starcore-widget=${uuid}`
        const inSurface = dataModelPlacement === 'surface'
        const surface = {
            surfaceId: resolvedSurfaceId,
            catalogId: this._catalogId,
            ...(inSurface && sendDataModel !== undefined ? { sendDataModel } : {}),
            ...(inSurface && dataModel !== undefined ? { dataModel } : {}),
            components
        }
        const extra = dataModelPlacement === 'root'
            ? {
                ...(sendDataModel !== undefined ? { sendDataModel } : {}),
                ...(dataModel !== undefined ? { dataModel } : {})
            }
            : dataModelPlacement === 'update' && dataModel !== undefined
                ? { updateDataModel: { surfaceId: resolvedSurfaceId, path: '/', value: dataModel } }
                : {}
        const data = wrapped
            ? { version: this._version, createSurface: surface, ...extra }
            : { components, ...extra }
        return { uuid, data: JSON.stringify(data), type }
    }
}
exports.A2UI = A2UI

const sendA2UIWidget = async (client, jid, {
    a2ui,
    bodyText = '',
    fallback = '',
    footer = '',
    buttons = [],
    contextInfo = {},
    expiration,
    quoted,
    type = 'im_a2ui',
    wrapped = true,
    singleScreen = false,
    sendDataModel,
    dataModel,
    dataModelPlacement,
    // Diagnostic knobs for the form_message structure (defaults keep the
    // current wire shape): messageParams -> messageParamsJson,
    // messageVersion -> nativeFlowMessage.messageVersion.
    messageParams,
    messageVersion = 1,
    ...sendOptions
} = {}) => {
    if (!client || typeof client.relayMessage !== 'function') throw new TypeError('A socket with relayMessage() is required')
    if (typeof jid !== 'string' || !jid.trim()) throw new TypeError('A valid destination JID is required')
    if (!(a2ui instanceof A2UI)) throw new TypeError('a2ui must be an A2UI instance')
    if (!Array.isArray(buttons)) throw new TypeError('buttons must be an array')
    if (!contextInfo || typeof contextInfo !== 'object' || Array.isArray(contextInfo)) {
        throw new TypeError('contextInfo must be an object')
    }

    const widget = a2ui.build({ type, wrapped, sendDataModel, dataModel, dataModelPlacement })
    const bloksWidget = {
        ...widget,
        ...(typeof fallback === 'string' && fallback.trim() ? { fallback: fallback.trim() } : {})
    }
    const nativeFlowMessage = {
        buttons: buttons.map(button => ({
            name: button.name || 'cta_url',
            buttonParamsJson: typeof button.params === 'string'
                ? button.params
                : JSON.stringify(button.params || {})
        })),
        messageParamsJson: typeof messageParams === 'string'
            ? messageParams
            : JSON.stringify(messageParams || {}),
        messageVersion
    }
    const interactiveMessage = {
        ...(singleScreen ? {} : {
            ...(bodyText !== undefined ? { body: { text: bodyText } } : {}),
            ...(footer !== undefined ? { footer: { text: footer } } : {}),
            header: { hasMediaAttachment: false }
        }),
        nativeFlowMessage,
        bloksWidget,
        ...((expiration !== undefined || Object.keys(contextInfo).length) ? {
            contextInfo: { ...(expiration !== undefined ? { expiration } : {}), ...contextInfo }
        } : {})
    }
    const generated = (0, messages_1.generateWAMessageFromContent)(jid, {
        messageContextInfo: { messageSecret: (0, crypto_1.randomBytes)(32) },
        interactiveMessage
    }, {
        logger: client.logger,
        userJid: client.user?.id,
        quoted,
        ...sendOptions
    })
    await client.relayMessage(jid, generated.message, {
        ...sendOptions,
        messageId: generated.key.id
    })
    return generated
}
exports.sendA2UIWidget = sendA2UIWidget
