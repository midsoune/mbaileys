const { randomBytes } = require('crypto');
const { proto } = require('../../WAProto/index.js');

const requireObject = (value, name) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${name} must be an object`);
    }
    return value;
};

const requireKey = (value, name = 'key') => {
    requireObject(value, name);
    if (!value.id) {
        throw new TypeError(`${name}.id is required`);
    }
    return value;
};

const enumValue = (enumObject, value, fallback) => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
        const key = value.trim().toUpperCase();
        if (key in enumObject) return enumObject[key];
    }
    return fallback;
};

const STATUS_NOTIFICATION_TYPES = Object.freeze({
    ...proto.Message.StatusNotificationMessage.StatusNotificationType,
    STATUS_GROUP_STATUS_REPLY: 4
});

const toSeconds = value => value instanceof Date ? Math.floor(value.getTime() / 1000) : value;
const toMilliseconds = value => value instanceof Date ? value.getTime() : value;

const makeInnerCommentMessage = content => {
    const data = requireObject(content, 'comment.content');
    if (data.raw && typeof data.raw === 'object') return data.raw;
    if (typeof data.text === 'string') {
        return {
            extendedTextMessage: proto.Message.ExtendedTextMessage.create({
                text: data.text,
                contextInfo: data.contextInfo
            })
        };
    }
    const keys = Object.keys(data);
    if (keys.some(key => key.endsWith('Message'))) return data;
    throw new TypeError('comment.content supports text, raw, or protobuf message fields');
};

const makeQuestionMessage = input => {
    const data = requireObject(input, 'question');
    if (typeof data.text !== 'string' || !data.text.length) {
        throw new TypeError('question.text is required');
    }
    return {
        // official channel questions carry a messageSecret like polls
        messageContextInfo: { messageSecret: data.messageSecret ? Buffer.from(data.messageSecret) : randomBytes(32) },
        questionMessage: proto.Message.FutureProofMessage.create({
            message: {
                extendedTextMessage: proto.Message.ExtendedTextMessage.create({
                    text: data.text,
                    contextInfo: {
                        ...(data.contextInfo || {}),
                        isQuestion: true
                    }
                })
            }
        })
    };
};

const makeQuestionResponseMessage = input => {
    const data = requireObject(input, 'questionResponse');
    requireKey(data.key, 'questionResponse.key');
    return {
        questionResponseMessage: proto.Message.QuestionResponseMessage.create({
            key: data.key,
            text: data.text ?? ''
        })
    };
};

const makeQuestionReplyMessage = input => {
    const data = requireObject(input, 'questionReply');
    if (typeof data.text !== 'string' || !data.text.length) {
        throw new TypeError('questionReply.text is required');
    }
    if (data.serverQuestionId === undefined || data.serverQuestionId === null) {
        throw new TypeError('questionReply.serverQuestionId is required');
    }
    const quoted = {
        serverQuestionId: Number(data.serverQuestionId)
    };
    if (data.quotedQuestion) quoted.quotedQuestion = data.quotedQuestion;
    if (data.quotedResponse) quoted.quotedResponse = data.quotedResponse;
    return {
        questionReplyMessage: proto.Message.FutureProofMessage.create({
            message: {
                extendedTextMessage: proto.Message.ExtendedTextMessage.create({
                    text: data.text,
                    contextInfo: {
                        ...(data.contextInfo || {}),
                        questionReplyQuotedMessage: quoted
                    }
                })
            }
        })
    };
};

const makeStatusQuestionAnswerMessage = input => {
    const data = requireObject(input, 'statusQuestionAnswer');
    requireKey(data.key, 'statusQuestionAnswer.key');
    return {
        statusQuestionAnswerMessage: proto.Message.StatusQuestionAnswerMessage.create({
            key: data.key,
            text: data.text ?? ''
        })
    };
};

const makeStatusQuotedMessage = input => {
    const data = requireObject(input, 'statusQuoted');
    requireKey(data.originalStatusId, 'statusQuoted.originalStatusId');
    const type = enumValue(
        proto.Message.StatusQuotedMessage.StatusQuotedMessageType,
        data.type,
        proto.Message.StatusQuotedMessage.StatusQuotedMessageType.QUESTION_ANSWER
    );
    return {
        statusQuotedMessage: proto.Message.StatusQuotedMessage.create({
            type,
            text: data.text,
            thumbnail: data.thumbnail,
            originalStatusId: data.originalStatusId
        })
    };
};

const makeStatusStickerInteractionMessage = input => {
    const data = requireObject(input, 'statusStickerInteraction');
    requireKey(data.key, 'statusStickerInteraction.key');
    if (!data.stickerKey) {
        throw new TypeError('statusStickerInteraction.stickerKey is required');
    }
    const type = enumValue(
        proto.Message.StatusStickerInteractionMessage.StatusStickerType,
        data.type,
        proto.Message.StatusStickerInteractionMessage.StatusStickerType.REACTION
    );
    return {
        statusStickerInteractionMessage: proto.Message.StatusStickerInteractionMessage.create({
            key: data.key,
            stickerKey: data.stickerKey,
            type
        })
    };
};

const makeStatusNotificationMessage = input => {
    const data = requireObject(input, 'statusNotification');
    requireKey(data.responseMessageKey, 'statusNotification.responseMessageKey');
    requireKey(data.originalMessageKey, 'statusNotification.originalMessageKey');
    const type = enumValue(
        STATUS_NOTIFICATION_TYPES,
        data.type,
        STATUS_NOTIFICATION_TYPES.UNKNOWN
    );
    return {
        statusNotificationMessage: proto.Message.StatusNotificationMessage.create({
            responseMessageKey: data.responseMessageKey,
            originalMessageKey: data.originalMessageKey,
            type
        })
    };
};

const makeNewsletterAdminInviteMessage = input => {
    const data = requireObject(input, 'newsletterAdminInvite');
    if (!data.newsletterJid) {
        throw new TypeError('newsletterAdminInvite.newsletterJid is required');
    }
    return {
        newsletterAdminInviteMessage: proto.Message.NewsletterAdminInviteMessage.create({
            newsletterJid: data.newsletterJid,
            newsletterName: data.newsletterName,
            jpegThumbnail: data.jpegThumbnail,
            caption: data.caption,
            inviteExpiration: data.inviteExpiration,
            contextInfo: data.contextInfo
        })
    };
};

const makeNewsletterFollowerInviteMessage = input => {
    const data = requireObject(input, 'newsletterFollowerInvite');
    if (!data.newsletterJid) {
        throw new TypeError('newsletterFollowerInvite.newsletterJid is required');
    }
    return {
        newsletterFollowerInviteMessageV2: proto.Message.NewsletterFollowerInviteMessage.create({
            newsletterJid: data.newsletterJid,
            newsletterName: data.newsletterName,
            jpegThumbnail: data.jpegThumbnail,
            caption: data.caption,
            contextInfo: data.contextInfo
        })
    };
};

const makePollAddOptionMessage = input => {
    const data = requireObject(input, 'pollAddOption');
    requireKey(data.pollCreationMessageKey, 'pollAddOption.pollCreationMessageKey');
    const addOption = typeof data.option === 'string'
        ? { optionName: data.option }
        : data.addOption || data.option;
    if (!addOption?.optionName) {
        throw new TypeError('pollAddOption.option is required');
    }
    return {
        pollAddOptionMessage: proto.Message.PollAddOptionMessage.create({
            pollCreationMessageKey: data.pollCreationMessageKey,
            addOption,
            metadata: data.metadata
        })
    };
};

const makeCommentMessage = input => {
    const data = requireObject(input, 'comment');
    requireKey(data.targetMessageKey, 'comment.targetMessageKey');
    const message = data.message || (data.content ? makeInnerCommentMessage(data.content) : null);
    requireObject(message, 'comment.message');
    return {
        commentMessage: proto.Message.CommentMessage.create({
            message,
            targetMessageKey: data.targetMessageKey
        })
    };
};

const makeEventInviteMessage = input => {
    const data = requireObject(input, 'eventInvite');
    if (!data.eventId) {
        throw new TypeError('eventInvite.eventId is required');
    }
    return {
        eventInviteMessage: proto.Message.EventInviteMessage.create({
            contextInfo: data.contextInfo,
            eventId: data.eventId,
            eventTitle: data.eventTitle,
            jpegThumbnail: data.jpegThumbnail,
            startTime: toSeconds(data.startTime),
            caption: data.caption,
            isCanceled: data.isCanceled,
            endTime: toSeconds(data.endTime),
            callLink: data.callLink
        })
    };
};

const makeScheduledCallCreationMessage = input => {
    const data = requireObject(input, 'scheduledCall');
    if (!data.scheduledTimestampMs) {
        throw new TypeError('scheduledCall.scheduledTimestampMs is required');
    }
    const callType = enumValue(
        proto.Message.ScheduledCallCreationMessage.CallType,
        data.callType,
        proto.Message.ScheduledCallCreationMessage.CallType.UNKNOWN
    );
    return {
        scheduledCallCreationMessage: proto.Message.ScheduledCallCreationMessage.create({
            scheduledTimestampMs: toMilliseconds(data.scheduledTimestampMs),
            callType,
            title: data.title
        })
    };
};

const makeScheduledCallEditMessage = input => {
    const data = requireObject(input, 'scheduledCallEdit');
    requireKey(data.key, 'scheduledCallEdit.key');
    const editType = enumValue(
        proto.Message.ScheduledCallEditMessage.EditType,
        data.editType,
        proto.Message.ScheduledCallEditMessage.EditType.CANCEL
    );
    return {
        scheduledCallEditMessage: proto.Message.ScheduledCallEditMessage.create({
            key: data.key,
            editType
        })
    };
};

const makeGroupStatusReactionMessage = input => {
    const data = requireObject(input, 'groupStatusReaction');
    requireKey(data.key, 'groupStatusReaction.key');
    return {
        groupStatusMessageV2: proto.Message.FutureProofMessage.create({
            message: {
                reactionMessage: proto.Message.ReactionMessage.create({
                    key: data.key,
                    text: data.text ?? '',
                    groupingKey: data.groupingKey,
                    senderTimestampMs: data.senderTimestampMs || Date.now()
                })
            }
        })
    };
};

const makeNewsletterStatusAttribution = input => {
    const data = requireObject(input, 'newsletterStatus');
    if (!data.newsletterJid) {
        throw new TypeError('newsletterStatus.newsletterJid is required');
    }
    if (data.messageId === undefined || data.messageId === null) {
        throw new TypeError('newsletterStatus.messageId is required');
    }
    return proto.StatusAttribution.create({
        type: proto.StatusAttribution.Type.NEWSLETTER_STATUS,
        actionUrl: data.actionUrl,
        statusReshare: {
            source: proto.StatusAttribution.StatusReshare.Source.CHANNEL_RESHARE,
            metadata: {
                duration: data.duration,
                channelJid: data.newsletterJid,
                channelMessageId: Number(data.messageId),
                hasMultipleReshares: data.hasMultipleReshares ?? false
            }
        }
    });
};

const makeGroupStatusAttribution = input => {
    const data = requireObject(input, 'groupStatusAttribution');
    if (!data.authorJid) {
        throw new TypeError('groupStatusAttribution.authorJid is required');
    }
    return proto.StatusAttribution.create({
        type: proto.StatusAttribution.Type.GROUP_STATUS,
        actionUrl: data.actionUrl,
        groupStatus: {
            authorJid: data.authorJid
        }
    });
};

const STATUS_AUDIENCE_DEFAULT_LIST_NAME = 'Close friends';
const STATUS_AUDIENCE_DEFAULT_EMOJI = '💜';
// Official phone capture (2026-12-17, live-confirmed purple ring): Close Friends is a CUSTOM_LIST (2) with listEmoji
// '💜' and NO listName, plus a STATUS_CLOSE_SHARING (10) status attribution.
const STATUS_AUDIENCE_CUSTOM_LIST = proto.ContextInfo.StatusAudienceMetadata.AudienceType.CUSTOM_LIST ?? 2;
const STATUS_CLOSE_SHARING = proto.StatusAttribution.Type.STATUS_CLOSE_SHARING ?? 10;

const makeStatusAudienceMetadata = input => {
    const data = input === true || input === 'close_friends' || input === 'close friends'
        ? {}
        : typeof input === 'string' ? { listName: input } : requireObject(input, 'closeFriends');
    const audienceType = enumValue(
        proto.ContextInfo.StatusAudienceMetadata.AudienceType,
        data.audienceType,
        STATUS_AUDIENCE_CUSTOM_LIST
    );
    const metadata = { audienceType };
    // List name/emoji are what viewers see next to the purple ring
    // (#3365); accept the stored-list field names (name/emoji) too.
    const listName = data.listName ?? data.name;
    const listEmoji = data.listEmoji ?? data.emoji;
    if (listName) metadata.listName = String(listName);
    if (listEmoji !== null) {
        metadata.listEmoji = listEmoji === undefined ? STATUS_AUDIENCE_DEFAULT_EMOJI : String(listEmoji);
    }
    if (data.orgId) metadata.orgId = String(data.orgId);
    return proto.ContextInfo.StatusAudienceMetadata.create(metadata);
};

const makeStatusCloseSharingAttribution = () => proto.StatusAttribution.create({
    type: STATUS_CLOSE_SHARING
});

const makeMessageAssociation = input => {
    const data = requireObject(input, 'messageAssociation');
    const parentMessageKey = data.parentMessageKey ?? data.key;
    requireKey(parentMessageKey, 'messageAssociation.parentMessageKey');
    const associationType = enumValue(
        proto.MessageAssociation.AssociationType,
        data.associationType ?? data.type,
        proto.MessageAssociation.AssociationType.UNKNOWN
    );
    return proto.MessageAssociation.create({
        associationType,
        parentMessageKey,
        messageIndex: data.messageIndex
    });
};

const makeStatusAddYoursAssociation = input => {
    const data = input && typeof input === 'object' && !Array.isArray(input) && input.id
        ? { key: input }
        : requireObject(input, 'addYours');
    const parentMessageKey = data.key ?? data.parentMessageKey;
    requireKey(parentMessageKey, 'addYours.key');
    const associationType = enumValue(
        proto.MessageAssociation.AssociationType,
        data.type ?? data.associationType,
        proto.MessageAssociation.AssociationType.STATUS_ADD_YOURS
    );
    return proto.MessageAssociation.create({
        associationType,
        parentMessageKey,
        messageIndex: data.messageIndex
    });
};

const makeStatusMentionMessage = input => {
    const data = requireObject(input, 'statusMention');
    requireKey(data.key, 'statusMention.key');
    const field = data.group ? 'groupStatusMentionMessage' : 'statusMentionMessage';
    return {
        [field]: proto.Message.FutureProofMessage.create({
            message: {
                protocolMessage: proto.Message.ProtocolMessage.create({
                    key: data.key,
                    type: proto.Message.ProtocolMessage.Type.STATUS_MENTION_MESSAGE
                })
            }
        })
    };
};

const modernBuilders = [
    ['question', makeQuestionMessage],
    ['questionReply', makeQuestionReplyMessage],
    ['questionResponse', makeQuestionResponseMessage],
    ['statusQuestionAnswer', makeStatusQuestionAnswerMessage],
    ['statusQuoted', makeStatusQuotedMessage],
    ['statusStickerInteraction', makeStatusStickerInteractionMessage],
    ['statusNotification', makeStatusNotificationMessage],
    ['newsletterAdminInvite', makeNewsletterAdminInviteMessage],
    ['newsletterFollowerInvite', makeNewsletterFollowerInviteMessage],
    ['pollAddOption', makePollAddOptionMessage],
    ['comment', makeCommentMessage],
    ['eventInvite', makeEventInviteMessage],
    ['scheduledCall', makeScheduledCallCreationMessage],
    ['scheduledCallEdit', makeScheduledCallEditMessage],
    ['groupStatusReaction', makeGroupStatusReactionMessage],
    ['statusMention', makeStatusMentionMessage]
];

const prepareModernMessageContent = content => {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return content;
    let output = { ...content };
    const attributions = Array.isArray(output.contextInfo?.statusAttributions)
        ? [...output.contextInfo.statusAttributions]
        : [];
    if (output.newsletterStatus) {
        attributions.push(makeNewsletterStatusAttribution(output.newsletterStatus));
        delete output.newsletterStatus;
    }
    if (output.groupStatusAttribution) {
        attributions.push(makeGroupStatusAttribution(output.groupStatusAttribution));
        delete output.groupStatusAttribution;
    }
    if (Array.isArray(output.statusAttributions)) {
        attributions.push(...output.statusAttributions);
        delete output.statusAttributions;
    }
    const carried = [];
    // closeFriends is the name; statusAudience is a backward-compat alias
    const audience = output.closeFriends ?? output.statusAudience;
    if (audience !== undefined && audience !== null && audience !== false) {
        if (output.groupStatus) {
            throw new TypeError('statusAudience/closeFriends lists are only for personal status@broadcast statuses; group statuses do not support custom lists');
        }
        carried.push('closeFriends');
        output.contextInfo = {
            ...(output.contextInfo || {}),
            statusAudienceMetadata: makeStatusAudienceMetadata(audience)
        };
        if (!attributions.some(a => a?.type === STATUS_CLOSE_SHARING)) {
            attributions.push(makeStatusCloseSharingAttribution());
        }
        delete output.closeFriends;
        delete output.statusAudience;
    }
    if (attributions.length) {
        output.contextInfo = {
            ...(output.contextInfo || {}),
            statusAttributions: attributions
        };
    }
    if (output.addYours !== undefined && output.addYours !== null) {
        carried.push('addYours');
        output.messageAssociation = makeStatusAddYoursAssociation(output.addYours);
        delete output.addYours;
    }
    else if (output.messageAssociation !== undefined && output.messageAssociation !== null) {
        carried.push('messageAssociation');
        output.messageAssociation = makeMessageAssociation(output.messageAssociation);
    }
    for (const [key, builder] of modernBuilders) {
        if (output[key] !== undefined && output[key] !== null) {
            if (carried.length) {
                throw new TypeError(
                    `${carried.join(' and ')} cannot be combined with ${key}: ${key} builds its own message and keeps no room for them. `
                    + 'Build it with the low-level makers and generateWAMessageFromContent instead.'
                );
            }
            return {
                raw: true,
                ...builder(output[key])
            };
        }
    }
    return output;
};

module.exports = {
    STATUS_NOTIFICATION_TYPES,
    STATUS_AUDIENCE_DEFAULT_LIST_NAME,
    STATUS_AUDIENCE_DEFAULT_EMOJI,
    makeQuestionMessage,
    makeQuestionResponseMessage,
    makeQuestionReplyMessage,
    makeStatusQuestionAnswerMessage,
    makeStatusQuotedMessage,
    makeStatusStickerInteractionMessage,
    makeStatusNotificationMessage,
    makeNewsletterAdminInviteMessage,
    makeNewsletterFollowerInviteMessage,
    makePollAddOptionMessage,
    makeCommentMessage,
    makeEventInviteMessage,
    makeScheduledCallCreationMessage,
    makeScheduledCallEditMessage,
    makeGroupStatusReactionMessage,
    makeNewsletterStatusAttribution,
    makeGroupStatusAttribution,
    makeStatusAudienceMetadata,
    makeStatusCloseSharingAttribution,
    makeMessageAssociation,
    makeStatusAddYoursAssociation,
    makeStatusMentionMessage,
    prepareModernMessageContent
};