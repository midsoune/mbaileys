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
    const sepIdx = typeof jid === 'string' ? jid.indexOf('@') : -1
    if (sepIdx < 0) {
        return undefined
    }
    const server = jid.slice(sepIdx + 1)
    // most JIDs have neither a device nor an agent, and splitting is the expensive part (#3487)
    let user = jid.slice(0, sepIdx)
    let device
    let agent
    if (user.includes(':')) {
        ;[user, device] = user.split(':')
    }
    if (user.includes('_')) {
        ;[user, agent] = user.split('_')
    }
    const agentNum = agent !== undefined && agent !== '' && !Number.isNaN(+agent) ? +agent : undefined
    const deviceNum = device ? +device : undefined
    return {
        server: server,
        user,
        agent: agentNum,
        domainType: getDomainTypeFromServer(server) ?? agentNum ?? WAJIDDomains.WHATSAPP,
        device: Number.isNaN(deviceNum) ? undefined : deviceNum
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

/** is the jid Meta AI */
const isJidMetaAI = (jid) => jid?.endsWith('@bot')

/** is the jid a user */
const isJidUser = (jid) => jid?.endsWith('@s.whatsapp.net')

/** is the lid a user */
const isLidUser = (jid) => jid?.endsWith('@lid')

/** is the jid a PN (phone number) user */
const isPnUser = (jid) => jid?.endsWith('@s.whatsapp.net')

const isHostedPnUser = (jid) => jid?.endsWith('@hosted')

const isHostedLidUser = (jid) => jid?.endsWith('@hosted.lid')

/** is the jid a broadcast */
const isJidBroadcast = (jid) => jid?.endsWith('@broadcast')

/** is the jid a group */
const isJidGroup = (jid) => jid?.endsWith('@g.us')

/** is the jid the status broadcast */
const isJidStatusBroadcast = (jid) => jid === 'status@broadcast'

/** is the jid a newsletter */
const isJidNewsletter = (jid) => jid?.endsWith('@newsletter')

/** is the jid a bot */
const botRegexp = /^1313555\d{4}$|^131655500\d{2}$/
const isJidBot = (jid) => !!jid && (jid.endsWith('@bot') || (jid.endsWith('@c.us') && botRegexp.test(jid.split('@')[0])))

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
    transferDevice,
    jidNormalizedUser
}