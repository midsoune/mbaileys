"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WABinary_1 = require("../../WABinary")
const WAProto_1 = require("../../../WAProto")

class USyncBusinessProtocol {
    constructor() { this.name = 'business' }
    getQueryElement() {
        return { tag: 'business', attrs: {}, content: [{ tag: 'verified_name', attrs: {} }] }
    }
    getUserElement() { return null }
    parser(node) {
        if (node.tag !== 'business') return null
        const verified = WABinary_1.getBinaryNodeChild(node, 'verified_name')
        if (!verified) return null
        const result = {
            verifiedName: verified.attrs?.name || verified.attrs?.verified_name || undefined,
            verifiedLevel: verified.attrs?.verified_level || verified.attrs?.level || undefined,
            serial: verified.attrs?.serial || undefined
        }
        if (verified.content instanceof Uint8Array && verified.content.length) {
            try {
                const cert = WAProto_1.proto.VerifiedNameCertificate.decode(verified.content)
                const details = WAProto_1.proto.VerifiedNameCertificate.Details.decode(cert.details)
                if (cert.signature?.length === 64 || cert.serverSignature?.length === 64) {
                    result.verifiedName = details.verifiedName || result.verifiedName
                    result.serial = details.serial?.toString() || result.serial
                    result.issuer = details.issuer || undefined
                }
            } catch (_) {
                const text = Buffer.from(verified.content).toString('utf-8').trim()
                if (text && !text.includes('\u0000')) result.verifiedName = result.verifiedName || text
            }
        }
        return Object.fromEntries(Object.entries(result).filter(([, v]) => v !== undefined))
    }
}

module.exports = { USyncBusinessProtocol }
