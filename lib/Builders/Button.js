"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.Button = void 0

const toNativeFlowButton = button => {
    if (button?.name && typeof button.buttonParamsJson === 'string') {
        return { name: button.name, buttonParamsJson: button.buttonParamsJson }
    }
    if (button?.text && button?.id) {
        return {
            name: 'quick_reply',
            buttonParamsJson: JSON.stringify({ display_text: button.text, id: button.id })
        }
    }
    if (button?.text && button?.url) {
        return {
            name: 'cta_url',
            buttonParamsJson: JSON.stringify({ display_text: button.text, url: button.url })
        }
    }
    throw new TypeError('Unsupported native-flow button shape')
}

class Button {
    #socket

    constructor(socket) {
        if (!socket) throw new TypeError('Socket is required')
        this.#socket = socket
        this._media = {}
        this._title = ''
        this._subtitle = ''
        this._body = ''
        this._footer = ''
        this._buttons = []
    }

    setImage(source, options = {}) {
        if (!source) throw new TypeError('Image URL or buffer is required')
        this._media = { image: Buffer.isBuffer(source) ? source : { url: source }, ...options }
        return this
    }

    setVideo(source, options = {}) {
        if (!source) throw new TypeError('Video URL or buffer is required')
        this._media = { video: Buffer.isBuffer(source) ? source : { url: source }, ...options }
        return this
    }

    setTitle(title) {
        if (typeof title !== 'string') throw new TypeError('Title must be a string')
        this._title = title
        return this
    }

    setSubtitle(subtitle) {
        if (typeof subtitle !== 'string') throw new TypeError('Subtitle must be a string')
        this._subtitle = subtitle
        return this
    }

    setBody(body) {
        if (typeof body !== 'string') throw new TypeError('Body must be a string')
        this._body = body
        return this
    }

    setFooter(footer) {
        if (typeof footer !== 'string') throw new TypeError('Footer must be a string')
        this._footer = footer
        return this
    }

    addUrl(displayText, url) {
        if (!displayText || !url) throw new TypeError('addUrl(displayText, url) requires both values')
        this._buttons.push({ text: displayText, url })
        return this
    }

    addReply(displayText, id) {
        if (!displayText || !id) throw new TypeError('addReply(displayText, id) requires both values')
        this._buttons.push({ text: displayText, id })
        return this
    }

    addReminder(displayText, id, options = {}) {
        if (!displayText || !id) throw new TypeError('addReminder(displayText, id) requires both values')
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('addReminder options must be an object')
        }
        this._buttons.push({
            name: 'cta_reminder',
            buttonParamsJson: JSON.stringify({ ...options, display_text: displayText, id })
        })
        return this
    }

    addCancelReminder(displayText, id, options = {}) {
        if (!displayText || !id) throw new TypeError('addCancelReminder(displayText, id) requires both values')
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            throw new TypeError('addCancelReminder options must be an object')
        }
        this._buttons.push({
            name: 'cta_cancel_reminder',
            buttonParamsJson: JSON.stringify({ ...options, display_text: displayText, id })
        })
        return this
    }

    async toCard() {
        return {
            ...this._media,
            title: this._title,
            subtitle: this._subtitle,
            ...(this._body ? { caption: this._body } : {}),
            ...(this._footer ? { footer: this._footer } : {}),
            ...(this._buttons.length ? { nativeFlow: this._buttons.map(toNativeFlowButton) } : {})
        }
    }

    async send(jid, options = {}) {
        if (!this._buttons.length) {
            throw new Error('Add at least one button before sending')
        }
        const hasReminderAction = this._buttons.some(button =>
            button.name === 'cta_reminder' || button.name === 'cta_cancel_reminder'
        )
        if (hasReminderAction && !Object.keys(this._media).length) {
            if (!this._body.trim()) {
                throw new TypeError('Reminder action buttons require a non-empty body; call setBody()')
            }
            if (typeof this.#socket.relayMessage !== 'function') {
                throw new Error('Socket does not provide relayMessage required for reminder action buttons')
            }
            const interactiveMessage = {
                body: { text: this._body },
                ...(this._footer ? { footer: { text: this._footer } } : {}),
                header: {
                    ...(this._title ? { title: this._title } : {}),
                    ...(this._subtitle ? { subtitle: this._subtitle } : {}),
                    hasMediaAttachment: false
                },
                nativeFlowMessage: {
                    buttons: this._buttons.map(toNativeFlowButton)
                }
            }
            return this.#socket.relayMessage(jid, {
                viewOnceMessage: { message: { interactiveMessage } }
            }, options)
        }
        if (typeof this.#socket.sendMessage !== 'function') {
            throw new TypeError('Socket does not provide sendMessage')
        }
        const content = {
            ...this._media,
            title: this._title,
            subtitle: this._subtitle,
            text: this._body,
            footer: this._footer,
            nativeFlow: this._buttons.map(toNativeFlowButton)
        }
        return this.#socket.sendMessage(jid, content, options)
    }
}
exports.Button = Button
