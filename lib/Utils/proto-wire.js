"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")

/**
 * Minimal protobuf wire helpers for messages and fields protococktail does not ship yet
 * (protobufjs drops unknown fields when decoding). Length-delimited and varint fields only;
 * fixed-width fields are skipped.
 */
const encodeVarint = (value) => {
    if (!Number.isFinite(value)) {
        throw new boom_1.Boom(`cannot encode ${value} as a protobuf varint`, { statusCode: 400 })
    }
    const bytes = []
    let v = Math.max(0, Math.floor(value))
    while (v > 0x7f) {
        bytes.push((v % 0x80) | 0x80)
        v = Math.floor(v / 0x80)
    }
    bytes.push(v)
    return Buffer.from(bytes)
}
const stringField = (field, value) => bytesField(field, Buffer.from(value, 'utf8'))
const bytesField = (field, data) => Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(data.length), data])
const varintField = (field, value) => Buffer.concat([encodeVarint(field * 8), encodeVarint(value)])
function* readFields(buf) {
    let pos = 0
    const readVarint = () => {
        let result = 0
        let shift = 0
        for (;;) {
            if (pos >= buf.length) {
                throw new boom_1.Boom('truncated varint in protobuf data', { statusCode: 400 })
            }
            const byte = buf[pos++]
            if (shift === 63 && byte > 1) {
                throw new boom_1.Boom('invalid varint in protobuf data', { statusCode: 400 })
            }
            result += (byte & 0x7f) * 2 ** shift
            if (!(byte & 0x80)) {
                return result
            }
            shift += 7
        }
    }
    const skip = (length) => {
        if (pos + length > buf.length) {
            throw new boom_1.Boom('truncated field in protobuf data', { statusCode: 400 })
        }
        pos += length
    }
    while (pos < buf.length) {
        const key = readVarint()
        const field = Math.floor(key / 8)
        if (field === 0 || key > 0xffffffff) {
            throw new boom_1.Boom('invalid field tag in protobuf data', { statusCode: 400 })
        }
        const wireType = key % 8
        switch (wireType) {
            case 0:
                yield { field, wireType, value: readVarint() }
                break
            case 1:
                skip(8)
                break
            case 2: {
                const length = readVarint()
                if (pos + length > buf.length) {
                    throw new boom_1.Boom('truncated field in protobuf data', { statusCode: 400 })
                }
                yield { field, wireType, value: buf.subarray(pos, pos + length) }
                pos += length
                break
            }
            case 5:
                skip(4)
                break
            default:
                throw new boom_1.Boom(`unsupported wire type ${wireType} in protobuf data`, { statusCode: 400 })
        }
    }
}

module.exports = {
    encodeVarint,
    stringField,
    bytesField,
    varintField,
    readFields
}
