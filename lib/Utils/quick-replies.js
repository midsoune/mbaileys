"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
const parseQuickReplies = (mutations, { includeDeleted = false } = {}) => {
    const replies = []
    for (const mutation of mutations || []) {
        if (mutation.index?.[0] !== 'quick_reply') continue
        const action = mutation.action?.quickReplyAction
        if (!action) continue
        const deleted = !!action.deleted || mutation.operation === 'REMOVE'
        if (deleted && !includeDeleted) continue
        replies.push({
            shortcut: action.shortcut || '',
            message: action.message || '',
            timestamp: mutation.index[1],
            keywords: action.keywords || [],
            count: action.count || 0,
            associatedLabelIds: action.associatedLabelIds || [],
            deleted
        })
    }
    return replies
}
exports.parseQuickReplies = parseQuickReplies
