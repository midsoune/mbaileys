// Guard: WABinary token dictionaries are WhatsApp's numbered dictionary.
// Inserting a token in the middle shifts every later index and silently
// breaks stanzas (2026-12-16: 'cstoken' inserted before 'true' made
// companion_hello send should_show_push_notification='identity',
// so WhatsApp never replied with a pairing code).
// New tags must be sent as literal strings, never added to these lists
// unless WhatsApp's own dictionary changes.
const crypto = require('crypto')
const { SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS } = require('../lib/WABinary/constants')

const EXPECTED = {
    singleLength: 236,
    doubleGroups: 4,
    // sha256 of JSON.stringify([SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS])
    sha256: 'ef9c64a255fb507848cccb6ab6a1cbad74e69dafc69e8755f76e57fc07008eb0'
}

const hash = crypto.createHash('sha256')
    .update(JSON.stringify([SINGLE_BYTE_TOKENS, DOUBLE_BYTE_TOKENS]))
    .digest('hex')

const problems = []
if (SINGLE_BYTE_TOKENS.length !== EXPECTED.singleLength) problems.push(`SINGLE_BYTE_TOKENS length ${SINGLE_BYTE_TOKENS.length} != ${EXPECTED.singleLength}`)
if (DOUBLE_BYTE_TOKENS.length !== EXPECTED.doubleGroups) problems.push(`DOUBLE_BYTE_TOKENS groups ${DOUBLE_BYTE_TOKENS.length} != ${EXPECTED.doubleGroups}`)
if (SINGLE_BYTE_TOKENS.includes('cstoken')) problems.push("'cstoken' must not be in SINGLE_BYTE_TOKENS")
if (hash !== EXPECTED.sha256) problems.push(`dictionary hash changed: ${hash} != ${EXPECTED.sha256}`)

if (problems.length) {
    console.error('TOKEN DICTIONARY GUARD FAILED:\n- ' + problems.join('\n- '))
    process.exit(1)
}
console.log('token dictionary OK', hash)
