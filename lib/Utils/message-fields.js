"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
exports.hasContent = exports.KEY_FIELDS = void 0
// Original #3562/#3563: fields that only carry keys, or context for the rest of a message
exports.KEY_FIELDS = [
    'senderKeyDistributionMessage',
    'fastRatchetKeySenderKeyDistributionMessage',
    'groupRootKeyShare',
    'rootSecretDistributeMessage',
    'messageContextInfo'
]
const FIELDS_WITHOUT_CONTENT = new Set([...exports.KEY_FIELDS, 'statusLinkPreviewMetadata'])
// Whether a message says or does anything. getContentType can't tell: it goes by field names.
const hasContent = (message) =>
    Object.entries(message || {}).some(([field, value]) => !!value && !FIELDS_WITHOUT_CONTENT.has(field))
exports.hasContent = hasContent
