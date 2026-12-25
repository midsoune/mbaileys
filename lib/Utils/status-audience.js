"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WABinary_1 = require("../WABinary")

// Same order as the proto enum and chats.js STATUS_AUDIENCE_MODES:
// a numeric mode from a raw app-state value maps through this list.
const STATUS_AUDIENCE_MODES = ['ALLOW_LIST', 'DENY_LIST', 'CONTACTS', 'CLOSE_FRIENDS', 'CUSTOM_LIST']

const normalizeUserJid = (jid) => {
    if (typeof jid !== 'string' || !jid) {
        return undefined
    }
    const id = WABinary_1.jidNormalizedUser(jid)
    if (!id || !WABinary_1.jidDecode(id)?.user) {
        return undefined
    }
    return WABinary_1.isPnUser(id) || WABinary_1.isLidUser(id)
        || WABinary_1.isHostedPnUser?.(id) || WABinary_1.isHostedLidUser?.(id)
        ? id
        : undefined
}

const isLid = (jid) => WABinary_1.isLidUser(jid) || WABinary_1.isHostedLidUser?.(jid)
const isPn = (jid) => WABinary_1.isPnUser(jid) || WABinary_1.isHostedPnUser?.(jid)

/**
 * #3394: resolve the account's saved status audience setting (the
 * whole statusPrivacy value from settings.update / status.privacy /
 * getCloseFriends) to the statusJidList a status post needs, so a
 * status posted through Baileys reaches the same people as one from
 * the phone. Works for contacts, exclusions (DENY_LIST), only-share
 * -with (ALLOW_LIST), close friends and custom lists.
 *
 * It asks WhatsApp for nothing and works only with what you pass:
 * - options.isCurrent must be true: you confirm the setting, contacts
 *   and mappings are up to date (else Boom 409)
 * - options.contacts: your whole address book, without yourself;
 *   options.contactsComplete must be true to use it (only ALLOW_LIST
 *   works without contacts)
 * - options.mappings: [{ lid, pn }] pairs; every phone number in the
 *   lists needs its LID here
 * - options.recipients: optionally narrow the result to these people
 *
 * Resolves to unique LIDs, possibly none. Throws Boom 400 when the
 * snapshot is incomplete or ambiguous rather than post to the wrong
 * people. Save the list you posted with: deleting the status needs it.
 */
const resolveStatusAudience = (setting, options = {}) => {
    if (options?.isCurrent !== true) {
        throw new boom_1.Boom('Refresh the status audience before resolving it', { statusCode: 409 })
    }
    const invalid = () => new boom_1.Boom('Incomplete or ambiguous status audience', { statusCode: 400 })
    const normalize = (jid) => {
        const id = normalizeUserJid(jid)
        if (!id) {
            throw invalid()
        }
        return id
    }

    const aliases = new Map()
    for (const pair of options.mappings ?? []) {
        const pn = normalize(pair?.pn)
        const lid = normalize(pair?.lid)
        if (!isPn(pn) || !isLid(lid)
            || (aliases.has(pn) && aliases.get(pn) !== lid)
            || (aliases.has(lid) && aliases.get(lid) !== pn)) {
            throw invalid()
        }
        aliases.set(pn, lid)
        aliases.set(lid, pn)
    }

    const resolve = (jids) => {
        if (!Array.isArray(jids)) {
            throw invalid()
        }
        const result = new Set()
        for (const jid of jids) {
            const id = normalize(jid)
            const lid = isLid(id) ? id : aliases.get(id)
            if (!lid) {
                throw invalid()
            }
            result.add(lid)
        }
        return result
    }

    const contacts = () => {
        if (options.contactsComplete !== true) {
            throw invalid()
        }
        return resolve(options.contacts)
    }

    const mode = typeof setting?.mode === 'number' ? STATUS_AUDIENCE_MODES[setting.mode] : setting?.mode
    let audience
    switch (mode) {
        case 'ALLOW_LIST':
            audience = resolve(setting.userJid)
            break
        case 'CONTACTS':
            audience = contacts()
            break
        case 'DENY_LIST':
            audience = contacts()
            for (const lid of resolve(setting.userJid)) {
                audience.delete(lid)
            }
            break
        case 'CLOSE_FRIENDS':
        case 'CUSTOM_LIST': {
            const selected = (setting.customLists ?? []).filter(list => list?.isSelected === true)
            const list = selected[0]
            if (!list?.listId || selected.length !== 1
                || (mode === 'CLOSE_FRIENDS' && list.listId !== 'close_friends')) {
                throw invalid()
            }
            const eligible = contacts()
            audience = resolve(list.userJid)
            for (const lid of audience) {
                if (!eligible.has(lid)) {
                    audience.delete(lid)
                }
            }
            break
        }
        default:
            throw invalid()
    }

    if (options.recipients !== undefined) {
        const requested = resolve(options.recipients)
        return [...audience].filter(lid => requested.has(lid))
    }
    return [...audience]
}

module.exports = {
    resolveStatusAudience,
    STATUS_AUDIENCE_MODES
}
