"use strict"

/**
 * .
 * .
 * .
 */
Object.defineProperty(exports, "__esModule", { value: true })
exports.processGroupHistory = exports.decodeGroupHistory = void 0

const zlib_1 = require("zlib")
const WAProto_1 = require("../../WAProto")

const decodeGroupHistory = (buffer, options = {}) => {
    const { inflate = true, withMessageBytes = false } = options
    if (!Buffer.isBuffer(buffer) && !(buffer instanceof Uint8Array)) {
        throw new TypeError('decodeGroupHistory: buffer must be Buffer or Uint8Array')
    }

    let data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)
    if (inflate) {
        try {
            data = (0, zlib_1.inflateSync)(data)
        }
        catch {
            // Uncompressed GroupHistory protobuf data is also accepted.
        }
    }
    if (withMessageBytes) {
        const decoded = WAProto_1.proto.GroupHistoryWithMessageBytes.decode(data)
        const expand = list => (list || []).map(entry =>
            entry?.messageBytes ? WAProto_1.proto.WebMessageInfo.decode(entry.messageBytes) : { key: entry?.key })
        return {
            messages: expand(decoded.messages),
            commentMessages: expand(decoded.commentMessages),
            outOfWindowPinnedMessages: expand(decoded.outOfWindowPinnedMessages),
            uncountedAssociatedMessageLists: (decoded.uncountedAssociatedMessageLists || []).map(list => ({
                parentMessage: list.parentMessage,
                messages: expand(list.messages)
            }))
        }
    }
    return WAProto_1.proto.GroupHistory.decode(data)
}
exports.decodeGroupHistory = decodeGroupHistory

const processGroupHistory = groupHistory => {
    const history = groupHistory || {}
    return {
        messages: history.messages || [],
        commentMessages: history.commentMessages || [],
        outOfWindowPinnedMessages: history.outOfWindowPinnedMessages || [],
        uncountedAssociatedMessageLists: history.uncountedAssociatedMessageLists || []
    }
}
exports.processGroupHistory = processGroupHistory
