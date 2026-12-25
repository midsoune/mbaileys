"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const WABinary_1 = require("../WABinary")

const isLid = (jid) => !!WABinary_1.isLidUser(jid) || !!WABinary_1.isHostedLidUser(jid)
const isPn = (jid) => !!WABinary_1.isPnUser(jid) || !!WABinary_1.isHostedPnUser(jid)

/** the code of an error WhatsApp answered with; a timeout or a closed connection has none */
const refusalCode = (err) => err instanceof boom_1.Boom && typeof err.data === 'number' ? err.data : undefined

/** asks for the list of one category (WASmaxPrivacyGetContactBlacklistRPC) */
const buildPrivacyExceptionsQuery = (category, addressingMode) => ({
    tag: 'privacy',
    attrs: addressingMode === 'lid' ? { addressing_mode: 'lid' } : {},
    content: [{ tag: 'list', attrs: { name: category, value: 'contact_blacklist' } }]
})

/** reads the list, and the LID and phone number pairs it names */
const parsePrivacyExceptions = (reply, category) => {
    const privacy = WABinary_1.getBinaryNodeChild(reply, 'privacy')
    if (!privacy) throw new boom_1.Boom('missing privacy exceptions in query response', { statusCode: 502 })

    // WhatsApp leaves the list out when nobody was ever excluded
    const list = WABinary_1.getBinaryNodeChild(privacy, 'list')
    const users = []
    const pairs = []
    for (const { attrs } of WABinary_1.getBinaryNodeChildren(list, 'user')) {
        const jids = [attrs.jid, attrs.lid, attrs.pn_jid]
        const lid = jids.find(isLid)
        const phoneNumber = jids.find(isPn)
        const id = lid ?? phoneNumber
        if (!id) continue

        users.push({
            id,
            ...(lid && { lid }),
            ...(phoneNumber && { phoneNumber }),
            ...(attrs.username && { username: attrs.username })
        })
        if (lid && phoneNumber) pairs.push({ lid, pn: phoneNumber })
    }

    const exceptions = {
        category,
        users,
        addressingMode: privacy.attrs.addressing_mode === 'lid' ? 'lid' : 'pn',
        ...(list?.attrs.dhash && { dhash: list.attrs.dhash })
    }
    return { exceptions, pairs }
}

/** checks the people of a change, and that nobody is both added and removed */
const readPrivacyExceptionChanges = (add = [], remove = []) => {
    const normalize = (jids) => new Set((jids || []).map(jid => {
        const user = WABinary_1.jidNormalizedUser(jid)
        if (!isLid(user) && !isPn(user)) throw new boom_1.Boom(`Invalid jid: ${jid}`, { statusCode: 400 })
        return user
    }))
    const added = normalize(add)
    const removed = normalize(remove)
    return { added, removed, lids: [...added, ...removed].filter(isLid), pns: [...added, ...removed].filter(isPn) }
}

/**
 * Builds the change. WA Web names people by LID with their phone number,
 * and falls back to the older form without an addressing mode when one of
 * the two is unknown for anyone (WAWebSetPrivacyJob). (#3397)
 */
const buildPrivacyExceptionsUpdate = ({ category, dhash }, changes) => {
    const byLid = changes.every(({ lid, phoneNumber }) => lid && phoneNumber)
    return {
        tag: 'privacy',
        attrs: byLid ? { addressing_mode: 'lid' } : {},
        content: [
            {
                tag: 'category',
                attrs: { name: category, value: 'contact_blacklist', dhash: dhash ?? 'none' },
                content: changes.map(({ action, id, lid, phoneNumber }) => ({
                    tag: 'user',
                    attrs: byLid ? { action, jid: lid, pn_jid: phoneNumber } : { action, jid: phoneNumber ?? id }
                }))
            }
        ]
    }
}

/** the list after a change WhatsApp accepted */
const applyPrivacyExceptionChanges = (current, changes) => {
    // a number can move to someone else, so the LID decides when both have one
    const isSamePerson = (user, { id, lid, phoneNumber }) => user.lid && lid
        ? user.lid === lid
        : [user.id, user.lid, user.phoneNumber].some(jid => jid && [id, lid, phoneNumber].includes(jid))
    const kept = current.filter(user => !changes.some(change => isSamePerson(user, change)))
    const added = changes.flatMap(({ action, ...user }) =>
        // someone who was already on the list keeps what the change doesn't name, such as the username
        action === 'add' ? [Object.assign({}, ...current.filter(known => isSamePerson(known, user)), user)] : []
    )
    return [...kept, ...added]
}

module.exports = {
    refusalCode,
    buildPrivacyExceptionsQuery,
    parsePrivacyExceptions,
    readPrivacyExceptionChanges,
    buildPrivacyExceptionsUpdate,
    applyPrivacyExceptionChanges
}
