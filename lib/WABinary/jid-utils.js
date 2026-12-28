"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const S_WHATSAPP_NET = '@s.whatsapp.net'

const OFFICIAL_BIZ_JID = '16505361212@c.us'

const SERVER_JID = 'server@c.us'

const PSA_WID = '0@c.us'

const STORIES_JID = 'status@broadcast'

const META_AI_JID = '13135550002@c.us'

const WAJIDDomains = {
    WHATSAPP: 0,
    LID: 1,
    HOSTED: 128,
    HOSTED_LID: 129
}

const getServerFromDomainType = (domainType) => {
    switch (domainType) {
        case WAJIDDomains.LID:
            return 'lid'
        case WAJIDDomains.HOSTED:
            return 'hosted'
        case WAJIDDomains.HOSTED_LID:
            return 'hosted.lid'
        default:
            return 's.whatsapp.net'
    }
}

const getDomainTypeFromServer = (server) => {
    switch (server) {
        case 'lid':
            return WAJIDDomains.LID
        case 'hosted':
            return WAJIDDomains.HOSTED
        case 'hosted.lid':
            return WAJIDDomains.HOSTED_LID
        default:
            return undefined
    }
}

const jidEncode = (user, server, device, agent) => {
    return `${user || ''}${!!agent ? `_${agent}` : ''}${!!device ? `:${device}` : ''}@${server}`
}

const jidDecode = (jid) => {
    // Strict shape (F28): exactly one '@', a non-empty user without
    // whitespace, and numeric agent/device when present. Corrupt forms
    // ('a@b@c.us', '123:abc@s.whatsapp.net', '@lid') decode to undefined
    // instead of a plausible-looking identity. Exception: the bare
    // server-address forms '@s.whatsapp.net' and '@g.us' are real
    // protocol addresses (account-level iq targets); rejecting them
    // made encode() write them as plain strings and login never
    // completed (live regression 2026-12-27).
    if (typeof jid !== 'string') {
        return undefined
    }
    const sepIdx = jid.indexOf('@')
    if (sepIdx < 0 || jid.indexOf('@', sepIdx + 1) !== -1) {
        return undefined
    }
    const server = jid.slice(sepIdx + 1)
    if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(server)) {
        return undefined
    }
    let user = jid.slice(0, sepIdx)
    let device
    let agent
    if (user.includes(':')) {
        const parts = user.split(':')
        if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
            return undefined
        }
        ;[user, device] = parts
    }
    if (user.includes('_')) {
        const parts = user.split('_')
        if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
            return undefined
        }
        ;[user, agent] = parts
    }
    if ((!user && server !== 's.whatsapp.net' && server !== 'g.us') || /\s/.test(user)) {
        return undefined
    }
    const agentNum = agent !== undefined ? +agent : undefined
    const deviceNum = device !== undefined ? +device : undefined
    return {
        server: server,
        user,
        agent: agentNum,
        domainType: getDomainTypeFromServer(server) ?? agentNum ?? WAJIDDomains.WHATSAPP,
        device: deviceNum
    }
}

/** is the jid a user */
const areJidsSameUser = (jid1, jid2) => {
    const user1 = jidDecode(jid1)?.user
    const user2 = jidDecode(jid2)?.user
    return !!user1 && user1 === user2
}

// 7.3.1 (GHSA-jh5r-fcvq-7393): a phone number, a LID and a group can
// share the same digits; areJidsSameUser alone counts them as one person.
const jidAddressKind = (jid) => {
    if (isPnUser(jid) || isHostedPnUser(jid) || jid?.endsWith('@c.us')) return 'pn'
    return isLidUser(jid) || isHostedLidUser(jid) ? 'lid' : jidDecode(jid)?.server
}
const areJidsSameAccount = (jid1, jid2) =>
    !!jid1 && !!jid2 && areJidsSameUser(jid1, jid2) && jidAddressKind(jid1) === jidAddressKind(jid2)

// Strict validators (F28): the user part must be numeric (optionally
// _agent / :device) for user/group/newsletter/bot servers, so corrupt
// forms like 'abc@s.whatsapp.net' or '123@x@lid' are not users. Hosted
// servers are first-class: isHostedPnUser/isHostedLidUser, and
// isJidUser/isPnUser stay PN-only (@s.whatsapp.net) as upstream.
const USER_JID_RE = /^\d+(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|lid|hosted|hosted\.lid|c\.us)$/
const userServer = (jid) => {
    if (typeof jid !== 'string') return undefined
    const match = USER_JID_RE.exec(jid)
    return match ? match[1] : undefined
}

/** is the jid Meta AI */
const isJidMetaAI = (jid) => typeof jid === 'string' && /^\d+(?::\d+)?@bot$/.test(jid)

/** is the jid a user (PN server only, as upstream) */
const isJidUser = (jid) => userServer(jid) === 's.whatsapp.net'

/** is the lid a user */
const isLidUser = (jid) => userServer(jid) === 'lid'

/** is the jid a PN (phone number) user */
const isPnUser = (jid) => userServer(jid) === 's.whatsapp.net'

const isHostedPnUser = (jid) => userServer(jid) === 'hosted'

const isHostedLidUser = (jid) => userServer(jid) === 'hosted.lid'

/** any user-addressing JID: PN, LID, hosted PN/LID or legacy c.us */
const isUserJid = (jid) => userServer(jid) !== undefined

/** is the jid a broadcast */
const isJidBroadcast = (jid) => typeof jid === 'string' && /^(?:status|\d+)@broadcast$/.test(jid)

/** is the jid a group */
const isJidGroup = (jid) => typeof jid === 'string' && /^\d+(?:-\d+)?@g\.us$/.test(jid)

/** is the jid the status broadcast */
const isJidStatusBroadcast = (jid) => jid === 'status@broadcast'

/** is the jid a newsletter */
const isJidNewsletter = (jid) => typeof jid === 'string' && /^\d+@newsletter$/.test(jid)

/** is the jid a bot */
const botRegexp = /^1313555\d{4}$|^131655500\d{2}$/
const isJidBot = (jid) => typeof jid === 'string' && (/^\d+(?::\d+)?@bot$/.test(jid) || (userServer(jid) === 'c.us' && botRegexp.test(jid.split('@')[0].split(':')[0])))

/**
 * Is this a well-formed JID on a server this library understands?
 * Covers user (PN/LID/hosted/c.us), group, newsletter, broadcast and bot
 * JIDs. Anything else (unknown server, corrupt user part) is false.
 */
const isValidJid = (jid) =>
    isUserJid(jid) || isJidGroup(jid) || isJidNewsletter(jid) || isJidBroadcast(jid) || isJidBot(jid)

const jidNormalizedUser = (jid) => {
    // already without device and agent, as most are (#3487)
    if (typeof jid === 'string' && jid.includes('@') && !/[:_]/.test(jid) && !jid.endsWith('@c.us')) {
        return jid
    }
    const result = jidDecode(jid)
    if (!result) {
        return ''
    }
    const { user, server } = result
    return jidEncode(user, server === 'c.us' ? 's.whatsapp.net' : server)
}

const transferDevice = (fromJid, toJid) => {
    const toDecoded = jidDecode(toJid)
    if (!toDecoded) {
        return toJid
    }
    const fromDecoded = jidDecode(fromJid)
    const deviceId = fromDecoded?.device || 0
    const { server, user, agent } = toDecoded
    return jidEncode(user, server, deviceId, agent)
}

module.exports = {
    S_WHATSAPP_NET,
    OFFICIAL_BIZ_JID,
    SERVER_JID,
    PSA_WID,
    STORIES_JID,
    META_AI_JID,
    WAJIDDomains,
    getServerFromDomainType,
    jidEncode,
    jidDecode,
    areJidsSameUser,
    areJidsSameAccount,
    isJidMetaAI,
    isJidUser,
    isLidUser,
    isPnUser,
    isHostedPnUser,
    isHostedLidUser,
    isJidBroadcast,
    isJidGroup,
    isJidStatusBroadcast,
    isJidNewsletter,
    isJidBot,
    isUserJid,
    isValidJid,
    transferDevice,
    jidNormalizedUser
}