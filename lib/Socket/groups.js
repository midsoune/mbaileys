"use strict"
Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const boom_1 = require("@hapi/boom")
const chats_1 = require("./chats")
const mex_1 = require("./mex")

const makeGroupsSocket = (config) => {
    const sock = chats_1.makeChatsSocket(config)
    const { authState, ev, query, upsertMessage } = sock

    const groupQuery = async (jid, type, content) => (query({
        tag: 'iq',
        attrs: {
            type,
            xmlns: 'w:g2',
            to: jid,
        },
        content
    }))

    const groupMetadata = async (jid) => {
        const result = await groupQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }])
        const metadata = extractGroupMetadata(result)
        if (sock.signalRepository?.lidMapping?.storeLIDPNMappings) {
            const mappings = []
            for (const p of metadata.participants) {
                if (p.lid && p.phoneNumber) {
                    mappings.push({ lid: p.lid, pn: p.phoneNumber })
                }
            }
            if (mappings.length > 0) {
                try {
                    await sock.signalRepository.lidMapping.storeLIDPNMappings(mappings)
                } catch (_) {}
            }
        }
        return metadata
    }

    const groupFetchAllParticipating = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                to: '@g.us',
                xmlns: 'w:g2',
                type: 'get',
            },
            content: [
                {
                    tag: 'participating',
                    attrs: {},
                    content: [
                        { tag: 'participants', attrs: {} },
                        { tag: 'description', attrs: {} }
                    ]
                }
            ]
        })

        const data = {}
        const groupsChild = WABinary_1.getBinaryNodeChild(result, 'groups')

        if (groupsChild) {
            const groups = WABinary_1.getBinaryNodeChildren(groupsChild, 'group')
            for (const groupNode of groups) {
                const meta = extractGroupMetadata({
                    tag: 'result',
                    attrs: {},
                    content: [groupNode]
                })
                data[meta.id] = meta
            }
        }

        sock.ev.emit('groups.update', Object.values(data))
        return data
    }

    sock.ws.on('CB:ib,,dirty', async (node) => {
        const { attrs } = WABinary_1.getBinaryNodeChild(node, 'dirty')
        if (attrs.type !== 'groups') {
            return
        }

        await groupFetchAllParticipating()
        await sock.cleanDirtyBits('groups')
    })

    return {
        ...sock,
        groupQuery,
        groupMetadata,
        groupCreate: async (subject, participants, options = {}) => {
            const key = Utils_1.generateMessageID()

            const content = participants.map(jid => ({
                tag: 'participant',
                attrs: { jid }
            }))
            if (options.memberShareGroupHistoryMode) {
                content.push({
                    tag: 'member_share_group_history_mode',
                    attrs: {},
                    content: options.memberShareGroupHistoryMode
                })
            }

            const result = await groupQuery('@g.us', 'set', [
                {
                    tag: 'create',
                    attrs: {
                        subject,
                        key
                    },
                    content
                }
            ])

            return extractGroupMetadata(result)
        },
        groupLeave: async (id) => {
            await groupQuery('@g.us', 'set', [
                {
                    tag: 'leave',
                    attrs: {},
                    content: [
                        { tag: 'group', attrs: { id } }
                    ]
                }
            ])
        },
        groupUpdateSubject: async (jid, subject) => {
            await groupQuery(jid, 'set', [
                {
                    tag: 'subject',
                    attrs: {},
                    content: Buffer.from(subject, 'utf-8')
                }
            ])
        },
        groupRequestParticipantsList: async (jid) => {
            const result = await groupQuery(jid, 'get', [
                {
                    tag: 'membership_approval_requests',
                    attrs: {}
                }
            ])

            const node = WABinary_1.getBinaryNodeChild(result, 'membership_approval_requests')
            const participants = WABinary_1.getBinaryNodeChildren(node, 'membership_approval_request')

            return participants.map(v => v.attrs)
        },
        groupRequestParticipantsUpdate: async (jid, participants, action) => {
            const result = await groupQuery(jid, 'set', [{
                tag: 'membership_requests_action',
                attrs: {},
                content: [
                    {
                        tag: action,
                        attrs: {},
                        content: participants.map(jid => ({
                            tag: 'participant',
                            attrs: { jid }
                        }))
                    }
                ]
            }])

            const node = WABinary_1.getBinaryNodeChild(result, 'membership_requests_action')
            const nodeAction = WABinary_1.getBinaryNodeChild(node, action)
            const participantsAffected = WABinary_1.getBinaryNodeChildren(nodeAction, 'participant')

            return participantsAffected.map(p => {
                return { status: p.attrs.error || '200', jid: p.attrs.jid }
            })
        },
        groupParticipantsUpdate: async (jid, participants, action) => {
            const result = await groupQuery(jid, 'set', [
                {
                    tag: action,
                    attrs: {},
                    content: participants.map(jid => ({
                        tag: 'participant',
                        attrs: { jid }
                    }))
                }
            ])
            const node = WABinary_1.getBinaryNodeChild(result, action)
            const participantsAffected = WABinary_1.getBinaryNodeChildren(node, 'participant')

            return participantsAffected.map(p => {
                return { status: p.attrs.error || '200', jid: p.attrs.jid, content: p }
            })
        },
        groupUpdateDescription: async (jid, description) => {
            const metadata = await groupMetadata(jid)
            const prev = metadata.descId ? metadata.descId : null

            await groupQuery(jid, 'set', [
                {
                    tag: 'description',
                    attrs: {
                        ...(description ? { id: Utils_1.generateMessageID() } : { delete: 'true' }),
                        ...(prev ? { prev } : {})
                    },
                    content: description ? [
                        { tag: 'body', attrs: {}, content: Buffer.from(description, 'utf-8') }
                    ] : undefined
                }
            ])
        },
        groupInviteCode: async (jid) => {
            const result = await groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }])
            const inviteNode = WABinary_1.getBinaryNodeChild(result, 'invite')

            return inviteNode?.attrs?.code
        },
        groupRevokeInvite: async (jid) => {
            const result = await groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }])
            const inviteNode = WABinary_1.getBinaryNodeChild(result, 'invite')

            return inviteNode?.attrs?.code
        },
        groupAcceptInvite: async (code) => {
            const results = await groupQuery('@g.us', 'set', [{ tag: 'invite', attrs: { code } }])
            const result = WABinary_1.getBinaryNodeChild(results, 'group')

            return result?.attrs?.jid
        },
        /**
         * revoke a v4 invite for someone
         * @param groupJid group jid
         * @param invitedJid jid of person you invited
         * @returns true if successful
         */
        groupRevokeInviteV4: async (groupJid, invitedJid) => {
            const result = await groupQuery(groupJid, 'set', [{ tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }])

            return !!result
        },
        /**
         * accept a GroupInviteMessage
         * @param key the key of the invite message, or optionally only provide the jid of the person who sent the invite
         * @param inviteMessage the message to accept
         */
        groupAcceptInviteV4: ev.createBufferedFunction(async (key, inviteMessage) => {
            key = typeof key === 'string' ? { remoteJid: key } : key
            const results = await groupQuery(inviteMessage.groupJid, 'set', [{
                tag: 'accept',
                attrs: {
                    code: inviteMessage.inviteCode,
                    expiration: inviteMessage.inviteExpiration.toString(),
                    admin: key.remoteJid
                }
            }])

            // if we have the full message key
            // update the invite message to be expired
            if (key.id) {
                // create new invite message that is expired
                inviteMessage = WAProto_1.proto.Message.GroupInviteMessage.fromObject(inviteMessage)
                inviteMessage.inviteExpiration = 0
                inviteMessage.inviteCode = ''
                ev.emit('messages.update', [
                    {
                        key,
                        update: {
                            message: {
                                groupInviteMessage: inviteMessage
                            }
                        }
                    }
                ])
            }

            // generate the group add message
            await upsertMessage({
                key: {
                    remoteJid: inviteMessage.groupJid,
                    id: Utils_1.generateMessageID(authState.creds.me?.id),
                    fromMe: false,
                    participant: key.remoteJid,
                },
                messageStubType: Types_1.WAMessageStubType.GROUP_PARTICIPANT_ADD,
                messageStubParameters: [
                    JSON.stringify(authState.creds.me)
                ],
                participant: key.remoteJid,
                messageTimestamp: Utils_1.unixTimestampSeconds()
            }, 'notify')

            return results.attrs.from
        }),
        groupGetInviteInfo: async (code) => {
            const results = await groupQuery('@g.us', 'get', [{ tag: 'invite', attrs: { code } }])

            return extractGroupMetadata(results)
        },
        groupToggleEphemeral: async (jid, ephemeralExpiration) => {
            const content = ephemeralExpiration ?
                { tag: 'ephemeral', attrs: { expiration: ephemeralExpiration.toString() } } :
                { tag: 'not_ephemeral', attrs: {} }
            await groupQuery(jid, 'set', [content])
        },
        groupSettingUpdate: async (jid, setting) => {
            await groupQuery(jid, 'set', [{ tag: setting, attrs: {} }])
        },
        groupMemberAddMode: async (jid, mode) => {
            await groupQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }])
        },
        /**
         * Sets who may send the recent message history to new members.
         * WA Web changes this with the MEX mutation WAWebMexUpdateGroupPropertyJobMutation.
         * The query id / path are defined locally: the fork has no Types/Mex.js
         * (upstream `QueryIds.GROUP_UPDATE_PROPERTY` = "9418211574894172",
         * `XWAPaths.xwa2_group_update_property` = "xwa2_group_update_property").
         */
        groupMemberShareHistoryMode: async (jid, mode) => {
            const result = await mex_1.executeWMexQuery({
                group_id: jid,
                update: { member_share_group_history_mode: mode === 'all_member_share' ? 'ALL_MEMBER_SHARE' : 'ADMIN_SHARE' }
            }, '9418211574894172', 'xwa2_group_update_property', sock.query, sock.generateMessageTag)
            // WAWebMexUpdateGroupPropertyJob: any state other than ACTIVE is a failure
            if (result?.state && result.state !== 'ACTIVE') {
                throw new boom_1.Boom(`group property update failed, group is in ${result.state} state`, {
                    statusCode: 405,
                    data: result
                })
            }
        },
        groupJoinApprovalMode: async (jid, mode) => {
            await groupQuery(jid, 'set', [{ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: mode } }] }])
        },
        groupFetchAllParticipating
    }
}

const extractGroupMetadata = (result) => {
    const group = WABinary_1.getBinaryNodeChild(result, 'group')
    const descChild = WABinary_1.getBinaryNodeChild(group, 'description')
    const mode = group.attrs.addressing_mode === 'lid' ? Types_1.WAMessageAddressingMode.LID : Types_1.WAMessageAddressingMode.PN

    let desc
    let descId
    let descOwner
    let descOwnerPn
    let descOwnerLid
    let descTime

    if (descChild) {
        desc = WABinary_1.getBinaryNodeChildString(descChild, 'body')
        descId = descChild.attrs.id
        const participant = descChild.attrs.participant
        const participantPn = descChild.attrs.participant_pn
        descOwnerPn = WABinary_1.isPnUser(participantPn)
            ? WABinary_1.jidNormalizedUser(participantPn)
            : WABinary_1.isPnUser(participant)
                ? WABinary_1.jidNormalizedUser(participant)
                : undefined
        descOwner = descOwnerPn || (participant ? WABinary_1.jidNormalizedUser(participant) : undefined)
        const participantLid = WABinary_1.isLidUser(participant)
            ? participant
            : descChild.attrs.participant_lid
        descOwnerLid = WABinary_1.isLidUser(participantLid)
            ? WABinary_1.jidNormalizedUser(participantLid)
            : undefined
        descTime = +descChild.attrs.t
    }

    const groupId = group.attrs.id.includes('@') ? group.attrs.id : WABinary_1.jidEncode(group.attrs.id, 'g.us')
    const eph = WABinary_1.getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration
    const memberAddMode = WABinary_1.getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add'
    const memberShareGroupHistoryMode = WABinary_1.getBinaryNodeChildString(group, 'member_share_group_history_mode')
    const creator = group.attrs.creator
    const creatorPn = group.attrs.creator_pn
    const ownerPn = WABinary_1.isPnUser(creatorPn)
        ? WABinary_1.jidNormalizedUser(creatorPn)
        : WABinary_1.isPnUser(creator)
            ? WABinary_1.jidNormalizedUser(creator)
            : undefined
    const rawOwnerLid = WABinary_1.isLidUser(creator) ? creator : group.attrs.creator_lid
    const ownerLid = WABinary_1.isLidUser(rawOwnerLid) ? WABinary_1.jidNormalizedUser(rawOwnerLid) : undefined
    const toPnJid = value => {
        if (WABinary_1.isPnUser(value)) return WABinary_1.jidNormalizedUser(value)
        return typeof value === 'string' && /^\d+$/.test(value)
            ? `${value}@s.whatsapp.net`
            : undefined
    }
    const subjectOwnerPn = toPnJid(group.attrs.s_o_pn) || toPnJid(group.attrs.s_o)
    const subjectOwnerLid = WABinary_1.isLidUser(group.attrs.s_o)
        ? WABinary_1.jidNormalizedUser(group.attrs.s_o)
        : WABinary_1.isLidUser(group.attrs.s_o_lid)
            ? WABinary_1.jidNormalizedUser(group.attrs.s_o_lid)
            : undefined

    const metadata = {
        id: groupId,
        notify: group.attrs.notify,
        addressingMode: mode,
        subject: group.attrs.subject,
        subjectOwner: subjectOwnerPn || group.attrs.s_o,
        subjectOwnerPn,
        subjectOwnerLid,
        subjectTime: +group.attrs.s_t,
        size: group.attrs?.size ? +group.attrs.size : WABinary_1.getBinaryNodeChildren(group, 'participant').length,
        creation: +group.attrs.creation,
        owner: ownerPn || (creator ? WABinary_1.jidNormalizedUser(creator) : undefined),
        ownerPn,
        ownerLid,
        owner_country_code: group.attrs.creator_country_code,
        ownerCountry: group.attrs.creator_country_code,
        desc,
        descId,
        descOwner,
        descOwnerPn,
        descOwnerLid,
        descTime,
        linkedParent: WABinary_1.getBinaryNodeChild(group, 'linked_parent')?.attrs.jid || undefined,
        restrict: !!WABinary_1.getBinaryNodeChild(group, 'locked'),
        announce: !!WABinary_1.getBinaryNodeChild(group, 'announcement'),
        isCommunity: !!WABinary_1.getBinaryNodeChild(group, 'parent'),
        isCommunityAnnounce: !!WABinary_1.getBinaryNodeChild(group, 'default_sub_group'),
        joinApprovalMode: !!WABinary_1.getBinaryNodeChild(group, 'membership_approval_mode'),
        memberAddMode,
        ...(memberShareGroupHistoryMode ? { memberShareGroupHistoryMode } : {}),
        participants: WABinary_1.getBinaryNodeChildren(group, 'participant').map(({ attrs }) => {
            const phoneNumber = toPnJid(attrs.phone_number) || toPnJid(attrs.jid)
            const lid = WABinary_1.isLidUser(attrs.jid)
                ? WABinary_1.jidNormalizedUser(attrs.jid)
                : WABinary_1.isLidUser(attrs.lid)
                    ? WABinary_1.jidNormalizedUser(attrs.lid)
                    : undefined
            const rawId = phoneNumber || (attrs.jid ? WABinary_1.jidNormalizedUser(attrs.jid) : undefined)

            let username = attrs.username
            if (!username && rawId && (rawId.startsWith('@') || (!rawId.includes('@') && !/^\d+$/.test(rawId)))) {
                username = rawId.replace(/^@/, '')
            }

            return {
                id: rawId,
                phoneNumber,
                lid,
                username,
                admin: (attrs.type || null),
                notify: attrs.notify
            }
        }),
        ephemeralDuration: eph ? +eph : undefined,
    }

    return metadata
}

module.exports = {
    makeGroupsSocket,
    extractGroupMetadata
}