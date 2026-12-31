"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WABinary_1 = require("../../WABinary")

const textOf = (value) => {
    if (typeof value === 'string') return value
    if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8')
    return undefined
}
const childText = (node, tags) => {
    for (const tag of tags) {
        const child = WABinary_1.getBinaryNodeChild(node, tag)
        const value = textOf(child?.content) ?? child?.attrs?.content ?? child?.attrs?.text ?? child?.attrs?.value
        if (value) return value
    }
    return undefined
}
const numberOf = (...values) => {
    for (const value of values) {
        const number = Number(value)
        if (Number.isFinite(number) && number > 0) return number
    }
    return undefined
}

class USyncTextStatusProtocol {
    constructor() { this.name = 'text_status' }
    getQueryElement() { return { tag: 'text_status', attrs: {} } }
    getUserElement() { return null }
    parser(node) {
        if (node?.tag !== 'text_status') return null
        const attrs = node.attrs || {}
        const status = attrs.text ?? attrs.status ?? attrs.about ?? childText(node, ['text', 'status', 'about']) ?? textOf(node.content) ?? null
        const emoji = attrs.emoji ?? childText(node, ['emoji'])
        const duration = numberOf(attrs.duration, attrs.ephemeral_duration_sec, attrs.ephemeralDurationSec,
            WABinary_1.getBinaryNodeChild(node, 'duration')?.attrs?.value)
        const timestamp = numberOf(attrs.t, attrs.timestamp, attrs.last_update_time, attrs.lastUpdateTime, attrs.updated_at)
        return {
            status: status || null,
            setAt: new Date(timestamp ? (timestamp > 1e12 ? timestamp : timestamp * 1000) : 0),
            ...(emoji ? { emoji } : {}),
            ...(duration ? { duration } : {})
        }
    }
}

module.exports = { USyncTextStatusProtocol }
