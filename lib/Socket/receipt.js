"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const WAProto_1 = require("../../WAProto")
const Utils_1 = require("../Utils/generics")
const WABinary_1 = require("../WABinary")

const receiptTimestampField = (status) => {
    switch (status) {
        case WAProto_1.proto.WebMessageInfo.Status.DELIVERY_ACK: return 'receiptTimestamp'
        case WAProto_1.proto.WebMessageInfo.Status.READ: return 'readTimestamp'
        case WAProto_1.proto.WebMessageInfo.Status.PLAYED: return 'playedTimestamp'
    }
}
exports.receiptTimestampField = receiptTimestampField

/** Aggregate group/status receipt (#3391): envelope id acks batch, participants node names message + users. */
const aggregateReceipts = (remoteJid, participants, outerType) => {
    const byMessage = participants.attrs.message_id !== undefined
    const id = participants.attrs.message_id ?? participants.attrs.key
    const updates = []
    const usernames = []
    if (id) {
        for (const { attrs } of WABinary_1.getBinaryNodeChildren(participants, 'user')) {
            const jid = attrs.jid
            const timestamp = Number(attrs.t)
            const field = receiptTimestampField(Utils_1.getStatusFromReceiptType(byMessage ? attrs.type : outerType))
            if (!field || !Number.isSafeInteger(timestamp) || timestamp <= 0 || !jid) continue
            if (!WABinary_1.isLidUser(jid) && !WABinary_1.isPnUser(jid) && !WABinary_1.isHostedLidUser(jid) && !WABinary_1.isHostedPnUser(jid)) continue
            const device = WABinary_1.jidDecode(jid)
            if (!device?.user || (device.device !== undefined && (!Number.isSafeInteger(device.device) || device.device < 0))) continue
            const userJid = WABinary_1.jidNormalizedUser(jid)
            if (attrs.participant_username) usernames.push({ id: userJid, username: attrs.participant_username })
            updates.push({ key: { remoteJid, fromMe: true, id }, receipt: { userJid, [field]: timestamp } })
        }
    }
    return { updates, usernames }
}
exports.aggregateReceipts = aggregateReceipts
