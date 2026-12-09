"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")

/** app state index name, `WAWebSyncdConst.Actions.GroupHistoryToggle` */
const GROUP_HISTORY_TOGGLE_ACTION = 'group_history_toggle'
/** `SyncActionValue.GroupHistoryToggleAction.GroupHistoryToggleMode` */
const GroupHistoryToggleMode = {
    UNKNOWN: 0,
    ON: 1,
    OFF: 2
}
const decodeSyncActionData = (bytes) => WAProto_1.proto.SyncActionData.decode(bytes)
const encodeSyncActionData = (data) => WAProto_1.proto.SyncActionData.encode(data).finish()

module.exports = {
    GROUP_HISTORY_TOGGLE_ACTION,
    GroupHistoryToggleMode,
    decodeSyncActionData,
    encodeSyncActionData
}
