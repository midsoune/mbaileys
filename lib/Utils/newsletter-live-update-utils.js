"use strict"

const WABinary = require("../WABinary")

const parseNewsletterLiveUpdate = (node, newsletterId) => {
    const newsletter = newsletterId || node?.attrs?.from
    if (!newsletter) return undefined

    const liveUpdatesNode = WABinary.getBinaryNodeChild(node, 'live_updates') ||
        (node?.tag === 'live_updates' ? node : undefined)
    const messagesNode = WABinary.getBinaryNodeChild(liveUpdatesNode, 'messages')
    const messages = WABinary.getBinaryNodeChildren(messagesNode, 'message')
        .map(messageNode => {
            const serverId = Number(messageNode.attrs?.server_id)
            if (!Number.isSafeInteger(serverId) || serverId <= 0) return undefined

            const reactionsNode = WABinary.getBinaryNodeChild(messageNode, 'reactions')
            const votesNode = WABinary.getBinaryNodeChild(messageNode, 'votes')
            const forwardsNode = WABinary.getBinaryNodeChild(messageNode, 'forwards_count')
            const forwardsCount = forwardsNode?.attrs?.count
            return {
                serverId,
                ...(forwardsCount !== undefined ? { forwardsCount: Number(forwardsCount) } : {}),
                ...(reactionsNode ? {
                    reactions: WABinary.getBinaryNodeChildren(reactionsNode, 'reaction')
                        .filter(reaction => reaction.attrs?.code)
                        .map(reaction => ({
                            code: reaction.attrs.code,
                            count: Number(reaction.attrs.count ?? 0)
                        }))
                } : {}),
                ...(votesNode ? {
                    votes: WABinary.getBinaryNodeChildren(votesNode, 'vote')
                        .filter(vote =>
                            (Buffer.isBuffer(vote.content) || vote.content instanceof Uint8Array) &&
                            vote.attrs?.count !== undefined
                        )
                        .map(vote => ({
                            optionHash: Buffer.from(vote.content).toString('hex'),
                            count: Number(vote.attrs.count)
                        }))
                } : {})
            }
        })
        .filter(Boolean)

    return messages.length ? { newsletter, messages } : undefined
}

const emitNewsletterLiveUpdate = (ev, node, newsletterId) => {
    const update = parseNewsletterLiveUpdate(node, newsletterId)
    if (!update) return undefined
    ev.emit('newsletter.live-update', update)
    return update
}

module.exports = { parseNewsletterLiveUpdate, emitNewsletterLiveUpdate }
