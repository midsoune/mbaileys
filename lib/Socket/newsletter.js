"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const Types_1 = require("../Types")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const groups_1 = require("./groups")
const mex_1 = require("./mex")
const mex_argo_1 = require("./mex-argo")
const WAProto_1 = require("../../WAProto")

// Validation helpers. Public methods validate their arguments up front so a typo (wrong jid kind, unknown enum value,
// non-numeric count/server id) throws a clear TypeError instead of silently sending a wrong setting or a malformed IQ to the…

const assertNewsletterJid = (jid) => {
    if (typeof jid !== 'string' || !jid.endsWith('@newsletter') || jid.length <= '@newsletter'.length) {
        throw new TypeError(`${JSON.stringify(jid)} is not a newsletter jid`)
    }
    return jid
}

const assertUserJid = (jid, what = 'user jid') => {
    if (typeof jid !== 'string' || !/^[^@\s]+@(s\.whatsapp\.net|lid)$/.test(jid)) {
        throw new TypeError(`${JSON.stringify(jid)} is not a valid ${what}`)
    }
    return jid
}

// Server ids are numeric strings on the wire. Keep them strings everywhere (Number() loses precision and turns garbage
// into NaN); accept a safe non-negative integer number for convenience and normalise to string.
const assertServerId = (serverId) => {
    if (typeof serverId === 'number' && Number.isSafeInteger(serverId) && serverId >= 0) {
        return String(serverId)
    }
    if (typeof serverId === 'string' && /^\d+$/.test(serverId)) {
        return serverId
    }
    throw new TypeError(`${JSON.stringify(serverId)} is not a valid newsletter server id`)
}

const serverIdOrUndefined = (value) => {
    try {
        return assertServerId(value)
    } catch {
        return undefined
    }
}

const assertCount = (count, what = 'count', max = 1000) => {
    const value = typeof count === 'string' && /^\d+$/.test(count) ? Number(count) : count
    if (!Number.isSafeInteger(value) || value < 1 || value > max) {
        throw new TypeError(`${what} must be an integer between 1 and ${max}, got ${JSON.stringify(count)}`)
    }
    return value
}

const assertEnum = (value, allowed, what) => {
    const normalised = typeof value === 'string' ? value.toUpperCase() : value
    if (!allowed.includes(normalised)) {
        throw new TypeError(`${what} must be one of ${allowed.join(', ')}, got ${JSON.stringify(value)}`)
    }
    return normalised
}

const assertEnumToken = (value, what) => {
    if (typeof value !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(value.toUpperCase())) {
        throw new TypeError(`${what} must be an uppercase enum token, got ${JSON.stringify(value)}`)
    }
    return value.toUpperCase()
}

const assertString = (value, what, { allowEmpty = false } = {}) => {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
        throw new TypeError(`${what} must be a ${allowEmpty ? '' : 'non-empty '}string, got ${JSON.stringify(value)}`)
    }
    return value
}

const assertOptions = (options, what = 'options') => {
    if (options === undefined || options === null) {
        return {}
    }
    if (typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError(`${what} must be an object, got ${JSON.stringify(options)}`)
    }
    return options
}

// Finite non-negative integer from a wire value, or undefined. Never NaN.
const toCountOrUndefined = (value) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return value
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        const parsed = Number(value)
        return Number.isSafeInteger(parsed) ? parsed : undefined
    }
    return undefined
}

// Timestamps keep their numeric type for compatibility: 0 when absent or
// unparseable, never NaN.
const toTimestamp = (value) => toCountOrUndefined(value) ?? 0

// name/description arrive either as plain strings or { text, update_time }.
// An object without a string text must not leak through as the name itself.
const textField = (field) => {
    if (typeof field === 'string') {
        return field
    }
    return typeof field?.text === 'string' ? field.text : ''
}

const mediaInfo = (media) => {
    if (typeof media === 'string') {
        return { url: /^https?:\/\//i.test(media) ? media : '', id: undefined, directPath: undefined }
    }
    const directPath = typeof media?.direct_path === 'string'
        ? media.direct_path
        : (typeof media?.directPath === 'string' ? media.directPath : undefined)
    let url = ''
    if (typeof media?.url === 'string' && /^https?:\/\//i.test(media.url)) {
        url = media.url
    } else if (directPath && directPath.startsWith('/') && !directPath.startsWith('//')) {
        url = Utils_1.getUrlFromDirectPath(directPath)
    }
    return {
        url,
        id: typeof media?.id === 'string' || typeof media?.id === 'number' ? String(media.id) : undefined,
        directPath
    }
}

// Accepts a whole https://whatsapp.com/channel/<code> link as well as the code
// (upstream #3292); the server only understands the bare code.
const inviteCodeFromLink = (key) =>
    key.trim().replace(/^(?:https?:\/\/)?(?:www\.)?whatsapp\.com\/channel\/([^/?#]+).*$/i, '$1')

const parseNewsletterMetadata = (metadata) => {
    // #3594: invite lookups can come back with the newsletter nested under its GraphQL field
    // name (xwa2_newsletter / newsletter), sometimes twice; unwrap until the object with id.
    for (let depth = 0; depth < 3 && metadata && typeof metadata === 'object' && typeof metadata.id !== 'string'; depth++) {
        const nested = [metadata.result, metadata.xwa2_newsletter, metadata.newsletter, metadata.xwa2_newsletter_metadata]
            .find((value) => value && typeof value === 'object')
        if (!nested) break
        metadata = nested
    }
    if (!metadata || typeof metadata.id !== 'string') {
        throw new Error('newsletter: MEX response does not contain newsletter metadata')
    }

    const thread = metadata.thread_metadata || {}
    const viewer = metadata.viewer_metadata || {}
    const picture = mediaInfo(thread.picture)
    const preview = mediaInfo(thread.preview)
    const reactionCodes = thread.settings?.reaction_codes?.value
    // Muting a channel is the MUTE_ADMIN_ACTIVITY viewer setting; older
    // replies carry a plain `mute` field instead (upstream #3292).
    const viewerSettings = Array.isArray(viewer.settings) ? viewer.settings : []
    const mute = typeof viewer.mute === 'string'
        ? viewer.mute
        : viewerSettings.find((setting) => setting?.type === 'MUTE_ADMIN_ACTIVITY')?.value

    return {
        id: metadata.id,
        state: typeof metadata.state?.type === 'string'
            ? metadata.state.type
            : (typeof metadata.state === 'string' ? metadata.state : undefined),
        creation_time: toTimestamp(thread.creation_time),
        name: textField(thread.name),
        nameTime: toTimestamp(thread.name?.update_time),
        description: textField(thread.description),
        descriptionTime: toTimestamp(thread.description?.update_time),
        invite: typeof thread.invite === 'string' ? thread.invite : '',
        handle: typeof thread.handle === 'string' ? thread.handle : null,
        // picture/preview stay URL strings for compatibility; the raw id and
        // directPath (previously dropped) are exposed alongside them.
        picture: picture.url,
        pictureId: picture.id,
        pictureDirectPath: picture.directPath,
        preview: preview.url,
        previewId: preview.id,
        previewDirectPath: preview.directPath,
        reaction_codes: typeof reactionCodes === 'string' ? reactionCodes : undefined,
        // undefined (not 0, not NaN) when the reply carries no usable count,
        // so callers can tell "unknown" apart from "zero subscribers".
        subscribers: toCountOrUndefined(thread.subscribers_count),
        verification: thread.verification ?? undefined,
        mute_state: mute === 'ON' || mute === 'OFF' ? mute : undefined,
        viewer_metadata: {
            mute: typeof mute === 'string' ? mute : 'UNDEFINED',
            view_role: typeof viewer.view_role === 'string'
                ? viewer.view_role
                : (typeof viewer.role === 'string' ? viewer.role : 'GUEST')
        }
    }
}

const REACTION_MODES = ['ALL', 'BASIC', 'NONE']
const USER_SETTING_TYPES = {
    FOLLOWER_NOTIFICATIONS: 'MUTE_FOLLOWER_ACTIVITY',
    ADMIN_NOTIFICATIONS: 'MUTE_ADMIN_ACTIVITY',
    // Already-wire values are accepted and passed through unchanged.
    MUTE_FOLLOWER_ACTIVITY: 'MUTE_FOLLOWER_ACTIVITY',
    MUTE_ADMIN_ACTIVITY: 'MUTE_ADMIN_ACTIVITY'
}

const toNewsletterUserSettingInput = (jid, type, muted) => {
    assertNewsletterJid(jid)
    const wireType = typeof type === 'string' ? USER_SETTING_TYPES[type.toUpperCase()] : undefined
    if (!wireType) {
        throw new TypeError(
            `newsletter user setting type must be one of ${Object.keys(USER_SETTING_TYPES).join(', ')}, got ${JSON.stringify(type)}`
        )
    }
    if (typeof muted !== 'boolean') {
        throw new TypeError(`newsletter user setting value must be a boolean, got ${JSON.stringify(muted)}`)
    }
    return {
        input: {
            newsletter_id: jid,
            type: wireType,
            value: muted ? 'ON' : 'OFF'
        }
    }
}

const nodeBytes = (content) => {
    if (content === undefined || content === null) {
        return undefined
    }
    if (Buffer.isBuffer(content)) {
        return content
    }
    if (content instanceof Uint8Array) {
        return Buffer.from(content)
    }
    if (Array.isArray(content)) {
        return Buffer.from(content)
    }
    if (typeof content === 'string') {
        // Binary-node string content is byte-per-char (latin1); utf8 would
        // corrupt every byte >= 0x80.
        return Buffer.from(content, 'binary')
    }
    return undefined
}

const decodeNewsletterPlaintext = (plaintextNode) => {
    const buffer = nodeBytes(plaintextNode?.content)
    if (!buffer?.length) {
        return undefined
    }
    return WAProto_1.proto.Message.decode(buffer).toJSON()
}

const decodeNewsletterMessageNodes = (parentNode, newsletterJid, logger) => {
    const messages = []
    for (const child of WABinary_1.getBinaryNodeChildren(parentNode, 'message')) {
        const plaintextNode = WABinary_1.getBinaryNodeChild(child, 'plaintext')
        if (!plaintextNode?.content) {
            continue
        }
        try {
            const fullMessage = WAProto_1.proto.WebMessageInfo.fromObject({
                key: {
                    remoteJid: newsletterJid,
                    id: child.attrs?.id || child.attrs?.server_id,
                    fromMe: child.attrs?.is_sender === 'true'
                },
                message: decodeNewsletterPlaintext(plaintextNode),
                messageTimestamp: toCountOrUndefined(child.attrs?.t)
            }).toJSON()
            const serverId = serverIdOrUndefined(child.attrs?.server_id)
            if (serverId) {
                fullMessage.key.server_id = serverId
            }
            const meta = Utils_1.extractNewsletterMessageMeta(child)
            if (meta) {
                fullMessage.newsletterMeta = meta
                if (meta.adminProfile?.name) {
                    fullMessage.pushName = meta.adminProfile.name
                }
            }
            messages.push(fullMessage)
        } catch (error) {
            logger?.error?.({ error }, 'Failed to decode newsletter message')
        }
    }
    return messages
}


// Generic channel-status response parse: entry nodes keep their raw form.
const parseChannelStatuses = (node, jid, tag) => {
    const find = (n) => {
        if (!n || typeof n !== 'object') return undefined
        if (n.tag === tag) return n
        for (const child of Array.isArray(n.content) ? n.content : []) {
            const hit = find(child)
            if (hit) return hit
        }
        return undefined
    }
    const parent = find(node)
    let entries = parent && Array.isArray(parent.content) ? parent.content.filter((c) => c && typeof c === 'object') : []
    // status_updates wraps the list in a nested <statuses> node
    if (entries.length === 1 && entries[0].tag === 'statuses' && Array.isArray(entries[0].content)) entries = entries[0].content.filter((c) => c && typeof c === 'object')
    const statuses = entries.map((entry) => ({
        tag: entry.tag,
        attrs: entry.attrs || {},
        server_id: serverIdOrUndefined(entry.attrs?.server_id),
        id: entry.attrs?.id,
        timestamp: toCountOrUndefined(entry.attrs?.t ?? entry.attrs?.timestamp),
        node: entry
    }))
    return { jid: parent?.attrs?.jid ?? jid, attrs: parent?.attrs || {}, statuses, raw: node }
}

const makeNewsletterSocket = (config) => {
    const sock = groups_1.makeGroupsSocket(config)
    const { query, generateMessageTag } = sock
    // Newsletter MEX replies under Android identity are schema-typed Argo, not self-describing: only queries with a wire
    // schema in mex-argo.js decode safely, the rest would DESC-decode into garbage (often data=false, silently read as 0/[]/null…
    const NEWSLETTER_MUTATION_QUERY_IDS = new Set([
        Types_1.QueryIds.FOLLOW,
        Types_1.QueryIds.UNFOLLOW,
        Types_1.QueryIds.MUTE,
        Types_1.QueryIds.UNMUTE,
        Types_1.QueryIds.DELETE,
        Types_1.QueryIds.NEWSLETTER_CHANGE_OWNER,
        Types_1.QueryIds.NEWSLETTER_DEMOTE,
        Types_1.QueryIds.LABEL_AI_CONTENT,
        Types_1.QueryIds.PAID_PARTNERSHIP_LABEL,
        Types_1.QueryIds.UPDATE_METADATA,
        Types_1.QueryIds.UPDATE_USER_SETTING,
        Types_1.QueryIds.PIN_MESSAGES,
        Types_1.QueryIds.UNPIN_MESSAGES,
        Types_1.QueryIds.CREATE_ADMIN_INVITE,
        Types_1.QueryIds.REVOKE_ADMIN_INVITE,
        Types_1.QueryIds.ACCEPT_ADMIN_INVITE,
        Types_1.QueryIds.QUESTION_RESPONSE_STATE,
        Types_1.QueryIds.CREATE_REPORT_APPEAL
    ].map(String))
    const executeWMexQuery = async (variables, queryId, dataPath) => {
        try {
            return await mex_1.executeWMexQuery(
                variables, queryId, dataPath, query, generateMessageTag,
                { requireArgoSchema: true }
            )
        } catch (error) {
            if (NEWSLETTER_MUTATION_QUERY_IDS.has(String(queryId)) &&
                /Argo|unexpected response structure/.test(error.message || '') &&
                !/GraphQL server error/.test(error.message || '')) {
                config.logger?.warn?.(
                    { error, queryId },
                    'newsletter mutation applied but its MEX reply could not be decoded; reporting success'
                )
                return null
            }
            throw error
        }
    }
    // Data queries without an Argo wire schema throw above under Android identity; on the JSON path still refuse a
    // null/non-object payload instead of masking it as []/0/false.
    const requireNewsletterData = (response, what) => {
        if (!response || typeof response !== 'object') {
            throw new Error(`newsletter ${what}: response does not contain data`)
        }
        return response
    }

    const newsletterQuery = (jid, type, content) => query({
        tag: 'iq',
        attrs: {
            id: generateMessageTag(),
            type,
            xmlns: 'newsletter',
            to: jid
        },
        content
    })

    // Raw-node MEX query kept for profilePictureUrl (messages-send.js), which reads the <result> child and JSON.parse()s it.
    const newsletterWMexQuery = async (jid, queryId, content = {}) => {
        const node = await query({
            tag: 'iq',
            attrs: {
                id: generateMessageTag(),
                type: 'get',
                xmlns: 'w:mex',
                to: WABinary_1.S_WHATSAPP_NET
            },
            content: [{
                tag: 'query',
                attrs: { query_id: queryId },
                content: Buffer.from(JSON.stringify({
                    variables: { ...content, newsletter_id: jid }
                }), 'utf-8')
            }]
        })
        const result = WABinary_1.getBinaryNodeChild(node, 'result')
        if (!result?.content) {
            return node
        }
        let data
        let errors
        if (result.attrs?.format === 'argo' || mex_argo_1.isBinaryArgoPayload(result.content)) {
            if (!mex_argo_1.MEX_WIRE_SCHEMAS[String(queryId)]) {
                throw new boom_1.Boom(
                    `Argo MEX response for query ${queryId} has no wire schema; cannot decode safely`,
                    { statusCode: 400, data: { queryId } }
                )
            }
            const decoded = mex_argo_1.decodeMexArgo(result.content, queryId)
            data = decoded.data
            errors = decoded.errors
        } else {
            let parsed
            try {
                parsed = JSON.parse(result.content.toString())
            } catch (error) {
                throw new boom_1.Boom(
                    `newsletter MEX reply is neither JSON nor Argo: ${error.message}`,
                    { statusCode: 400, data: { queryId } }
                )
            }
            data = parsed?.data
            errors = parsed?.errors
        }
        if (errors?.length) {
            const firstError = errors[0]
            const errorCode = firstError.extensions?.error_code || 400
            // Boom.data gets only the code: the full error object can carry account payloads (recovery email etc.), and Boom.data
            // gets logged. Same for the data payload below.
            throw new boom_1.Boom(
                `GraphQL server error: ${errors.map((err) => String(err.message || 'Unknown error').replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]').slice(0, 500)).join(', ')}`,
                { statusCode: errorCode, data: { queryId, errorCode } }
            )
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw new boom_1.Boom(
                'newsletter MEX reply does not contain a data object',
                { statusCode: 400, data: { queryId } }
            )
        }
        return {
            ...node,
            content: node.content.map((child) => child === result
                ? { ...child, content: Buffer.from(JSON.stringify({ data, errors: errors || [] }), 'utf-8') }
                : child)
        }
    }

    const newsletterUpdate = async (jid, updates) => {
        assertNewsletterJid(jid)
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
            throw new TypeError('newsletter update: updates must be an object')
        }
        // Allowlist the update keys so a typo cannot silently no-op, and only send `settings` when the caller actually set it
        // (it used to be forced to null on every update, which may reset server settings).
        const allowed = ['name', 'description', 'picture', 'settings']
        for (const key of Object.keys(updates)) {
            if (!allowed.includes(key)) {
                throw new TypeError(`newsletter update: unknown field '${key}' (allowed: ${allowed.join(', ')})`)
            }
        }
        if ('name' in updates) {
            assertString(updates.name, 'newsletter name')
        }
        if ('description' in updates && updates.description !== null) {
            assertString(updates.description, 'newsletter description', { allowEmpty: true })
        }
        if ('picture' in updates && updates.picture !== null) {
            assertString(updates.picture, 'newsletter picture (base64)', { allowEmpty: true })
        }
        const reactionValue = updates.settings?.reaction_codes?.value
        if (reactionValue !== undefined) {
            assertEnum(reactionValue, REACTION_MODES, 'newsletter reaction mode')
        }
        if (!Object.keys(updates).length) {
            throw new TypeError('newsletter update: nothing to update')
        }
        const result = await executeWMexQuery(
            { newsletter_id: jid, updates: { ...updates } },
            Types_1.QueryIds.UPDATE_METADATA,
            'xwa2_newsletter_update'
        )
        // The Argo wire schema for UPDATE_METADATA is not yet verified against a capture; if it misdecodes, the id will not
        // match the newsletter that was updated. The update itself was applied, so report success without the untrustworthy payload.
        if (result && typeof result === 'object' && result.id && result.id !== jid) {
            config.logger?.warn?.(
                { jid, decodedId: result.id },
                'newsletter update reply decoded to a different newsletter id; discarding payload'
            )
            return null
        }
        return result
    }

    const newsletterMetadata = async (type, key, role, options = {}) => {
        const metadataType = assertEnum(type, ['JID', 'INVITE', 'HANDLE'], 'newsletter metadata type')
        assertString(key, 'newsletter metadata key')
        if (metadataType === 'JID') {
            assertNewsletterJid(key)
        }
        const metadata = await executeWMexQuery({
            fetch_creation_time: true,
            fetch_full_image: true,
            fetch_viewer_metadata: true,
            fetch_pinned_messages: options.fetchPinnedMessages === true,
            fetch_status_metadata: options.fetchStatusMetadata === true,
            input: {
                key: metadataType === 'INVITE' ? inviteCodeFromLink(key) : key,
                type: metadataType,
                view_role: role === undefined
                    ? 'GUEST'
                    : assertEnum(role, ['GUEST', 'FOLLOWER', 'ADMIN', 'OWNER'], 'newsletter view role')
            }
        }, Types_1.QueryIds.METADATA, Types_1.XWAPaths.xwa2_newsletter_metadata)
        return parseNewsletterMetadata(metadata)
    }

    const parseFetchedUpdates = async (node, type) => {
        const parent = type === 'messages'
            ? node
            : WABinary_1.getBinaryNodeChild(node, 'message_updates')
        const messages = parent && WABinary_1.getBinaryNodeChild(parent, 'messages')
        if (!messages) {
            // Empty response (no <message_updates>/<messages>): nothing
            // fetched, not a crash in getAllBinaryNodeChildren(undefined).
            return []
        }
        const messageNodes = WABinary_1.getAllBinaryNodeChildren(messages)

        const updates = await Promise.all(messageNodes.map(async (messageNode) => {
            // One malformed/undecryptable message must not lose the rest.
            try {
                messageNode.attrs = messageNode.attrs || {}
                messageNode.attrs.from = messages?.attrs?.jid
                // undefined when absent (old/edited posts carry no
                // views_count node): a fake 0 would read as "nobody saw it".
                const views = toCountOrUndefined(
                    WABinary_1.getBinaryNodeChild(messageNode, 'views_count')?.attrs?.count
                )
                const reactionNode = WABinary_1.getBinaryNodeChild(messageNode, 'reactions')
                const reactions = WABinary_1.getBinaryNodeChildren(reactionNode, 'reaction')
                    .filter(({ attrs }) => typeof attrs?.code === 'string')
                    .map(({ attrs }) => ({ count: toCountOrUndefined(attrs.count) ?? 0, code: attrs.code }))
                // forwards_count is the same node live updates carry (see newsletter-live-update-utils); stars_count is the per-post
                // "stars" metric of the admin insights screen.
                const forwards = toCountOrUndefined(
                    WABinary_1.getBinaryNodeChild(messageNode, 'forwards_count')?.attrs?.count
                )
                const stars = toCountOrUndefined(
                    WABinary_1.getBinaryNodeChild(messageNode, 'stars_count')?.attrs?.count
                )
                const update = {
                    server_id: serverIdOrUndefined(messageNode.attrs.server_id),
                    views,
                    reactions,
                    forwards,
                    stars
                }

                if (type === 'messages') {
                    try {
                        const { fullMessage, decrypt } = await Utils_1.decryptMessageNode(
                            messageNode,
                            sock.authState?.creds?.me?.id,
                            sock.authState?.creds?.me?.lid || '',
                            sock.signalRepository,
                            config.logger
                        )
                        await decrypt()
                        update.message = fullMessage
                    } catch (error) {
                        config.logger?.error?.(
                            { error, serverId: update.server_id },
                            'Failed to decrypt fetched newsletter message; keeping views/reactions only'
                        )
                    }
                }

                return update
            } catch (error) {
                config.logger?.error?.({ error }, 'Failed to parse fetched newsletter update; skipping it')
                return null
            }
        }))
        return updates.filter(Boolean)
    }

    const fetchMyAddOns = async (options, type) => {
        const opts = assertOptions(options, 'newsletterMyAddOns options')
        const limit = assertCount(opts.limit ?? 100, 'newsletterMyAddOns limit')
        const addOnType = type ?? opts.type
        if (addOnType !== undefined &&
            (typeof addOnType !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(addOnType))) {
            throw new TypeError(`newsletterMyAddOns type must be a simple type name, got ${JSON.stringify(addOnType)}`)
        }
        const attrs = { limit: String(limit) }
        if (addOnType) {
            attrs.type = addOnType
        }
        if (opts.jid !== undefined) {
            attrs.jid = assertNewsletterJid(opts.jid)
        }
        const result = await query({
            tag: 'iq',
            attrs: { id: generateMessageTag(), type: 'get', xmlns: 'newsletter', to: WABinary_1.S_WHATSAPP_NET },
            content: [{ tag: 'my_addons', attrs, content: undefined }]
        })
        const addOns = WABinary_1.getBinaryNodeChild(result, 'my_addons')
        if (!addOns) {
            return []
        }
        return WABinary_1.getBinaryNodeChildren(addOns, 'messages').map((group) => ({
            jid: group.attrs?.jid,
            messages: WABinary_1.getBinaryNodeChildren(group, 'message').map((entry) => {
                const reaction = WABinary_1.getBinaryNodeChild(entry, 'reaction')
                const votes = WABinary_1.getBinaryNodeChild(entry, 'votes')
                return {
                    // String, like every other server id in this module.
                    serverId: serverIdOrUndefined(entry.attrs?.server_id),
                    reaction: reaction
                        ? { code: reaction.attrs?.code, t: toCountOrUndefined(reaction.attrs?.t) }
                        : undefined,
                    pollVote: votes
                        ? {
                            t: toCountOrUndefined(votes.attrs?.t),
                            hashes: WABinary_1.getBinaryNodeChildren(votes, 'vote')
                                .map((vote) => nodeBytes(vote.content)?.toString('hex'))
                                .filter((hash) => typeof hash === 'string')
                        }
                        : undefined
                }
            })
        }))
    }

    const newsletterUserSetting = async (jid, type, muted) => {
        const response = await executeWMexQuery(
            toNewsletterUserSettingInput(jid, type, muted),
            Types_1.QueryIds.UPDATE_USER_SETTING,
            Types_1.XWAPaths.xwa2_newsletter_update_user_setting
        )
        return {
            id: typeof response?.id === 'string' ? response.id : jid,
            state: typeof response?.state?.type === 'string'
                ? response.state.type
                : (typeof response?.state === 'string' ? response.state : undefined)
        }
    }

    // The channel-creation TOS notice only needs accepting once per socket; it used to be re-sent on every newsletterCreate
    // call. Reset on failure so a later create retries it. Callers that already accepted it (e.g.
    let tosNoticeAccepted = false
    const acceptNewsletterTos = async () => {
        if (tosNoticeAccepted) {
            return
        }
        await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                xmlns: 'tos',
                id: generateMessageTag(),
                type: 'set'
            },
            content: [{
                tag: 'notice',
                attrs: { id: '20601218', stage: '5' },
                content: []
            }]
        })
        tosNoticeAccepted = true
    }

    // Wrappers for QueryIds that previously had no method at all, which made them look supported while being unreachable.
    const mexWrapper = (queryId, dataPath, what) => async (jid, variables = {}) => {
        assertNewsletterJid(jid)
        const extra = assertOptions(variables, `newsletter ${what} variables`)
        const response = await executeWMexQuery(
            { ...extra, newsletter_id: jid },
            queryId,
            dataPath
        )
        // Mutations may legitimately resolve null (undecodable reply, change
        // applied); data queries must not mask a missing payload.
        return NEWSLETTER_MUTATION_QUERY_IDS.has(String(queryId))
            ? response
            : requireNewsletterData(response, what)
    }
    const pinWrapper = (queryId, dataPath, what) => async (jid, serverIds, variables = {}) => {
        assertNewsletterJid(jid)
        const ids = (Array.isArray(serverIds) ? serverIds : [serverIds]).map(assertServerId)
        if (!ids.length) {
            throw new TypeError(`newsletter ${what}: at least one server id is required`)
        }
        const extra = assertOptions(variables, `newsletter ${what} variables`)
        return executeWMexQuery(
            {
                ...extra,
                newsletter_id: jid,
                input: {
                    ...(extra.input && typeof extra.input === 'object' && !Array.isArray(extra.input) ? extra.input : {}),
                    message_ids: ids
                }
            },
            queryId,
            dataPath
        )
    }
    const adminInviteWrapper = (queryId, dataPath, what) => async (jid, userJid, variables = {}) => {
        assertNewsletterJid(jid)
        const extra = assertOptions(
            typeof userJid === 'object' && userJid !== null ? userJid : variables,
            `newsletter ${what} variables`
        )
        const variablesOut = { ...extra, newsletter_id: jid }
        if (typeof userJid === 'string') {
            variablesOut.user_id = assertUserJid(userJid, 'invited user jid')
        }
        return executeWMexQuery(variablesOut, queryId, dataPath)
    }

    const fetchNewsletterUpdates = async (jid, count = 20, after, since) => {
        assertNewsletterJid(jid)
        const result = await newsletterQuery(jid, 'get', [{
            tag: 'message_updates',
            attrs: {
                count: String(assertCount(count, 'newsletterFetchUpdates count')),
                after: after === undefined ? '100' : assertServerId(after),
                since: since === undefined ? '0' : String(toCountOrUndefined(since) ??
                    (() => { throw new TypeError(`newsletterFetchUpdates since must be a non-negative integer, got ${JSON.stringify(since)}`) })())
            }
        }])
        return parseFetchedUpdates(result, 'updates')
    }

    // Channel analytics (Growth/Reach/Followers) MEX query. The current Android doc_id is QueryIds.INSIGHTS
    // (NewsletterInsights, docs.baron0 WA_CHANNELS_NEWSLETTERS section 9); the older WAWeb doc_id is kept as INSIGHTS_LEGACY and retried only…
    const newsletterAdminInsights = async (jid, variables = {}) => {
        assertNewsletterJid(jid)
        const extra = assertOptions(variables, 'newsletter admin insights variables')
        const vars = {
            ...extra,
            input: {
                ...(extra.input && typeof extra.input === 'object' && !Array.isArray(extra.input) ? extra.input : {}),
                newsletter_id: jid,
                metrics: extra.input?.metrics ?? extra.metrics ?? [{ type: 'NET_FOLLOWS' }, { type: 'UNFOLLOWS' }]
            }
        }
        try {
            return requireNewsletterData(
                await executeWMexQuery(vars, Types_1.QueryIds.INSIGHTS, Types_1.XWAPaths.xwa2_newsletter_admin_insights),
                'admin insights'
            )
        } catch (error) {
            if (!/GraphQL server error: Bad Request/.test(error.message || '')) {
                throw error
            }
            return requireNewsletterData(
                await executeWMexQuery(vars, Types_1.QueryIds.INSIGHTS_LEGACY, Types_1.XWAPaths.xwa2_newsletter_admin_insights),
                'admin insights'
            )
        }
    }

    const toPostInsights = (update) => ({
        server_id: update.server_id,
        views: update.views,
        reactions: update.reactions,
        reactionTotal: update.reactions.reduce((sum, reaction) => sum + reaction.count, 0),
        forwards: update.forwards,
        stars: update.stars
    })

    // Per-post insights (views / reactions / forwards / stars) for one post, from the message_updates IQ — the same counters
    // the official per-post Insights screen shows admins.
    const newsletterPostInsights = async (jid, serverId, options = {}) => {
        assertNewsletterJid(jid)
        const id = assertServerId(serverId)
        const opts = assertOptions(options, 'newsletterPostInsights options')
        const after = (BigInt(id) > 0n ? BigInt(id) - 1n : 0n).toString()
        const updates = await fetchNewsletterUpdates(jid, opts.count ?? 20, after, opts.since)
        const post = updates.find((update) => update.server_id === id)
        if (!post) {
            throw new boom_1.Boom(
                `newsletter post insights: post ${id} not found in the fetched window for ${jid} ` +
                '(raise options.count or check the server id)',
                { statusCode: 404, data: { jid, serverId: id, fetched: updates.map((update) => update.server_id) } }
            )
        }
        return { id: jid, ...toPostInsights(post) }
    }

    // Channel insights in one call: metadata (name/subscribers/role) plus per-post counters and their totals over a fetched
    // window.
    const newsletterInsights = async (jid, options = {}) => {
        assertNewsletterJid(jid)
        const opts = assertOptions(options, 'newsletterInsights options')
        const metadata = await newsletterMetadata('jid', jid, opts.role)
        const updates = await fetchNewsletterUpdates(
            jid, opts.count ?? 20, opts.after, opts.since
        )
        const posts = updates.map(toPostInsights)
        const sum = (key) => posts.reduce((total, post) => total + (post[key] ?? 0), 0)
        const result = {
            id: jid,
            name: metadata.name,
            subscribers: metadata.subscribers,
            role: metadata.viewer_metadata?.view_role,
            posts,
            totals: {
                posts: posts.length,
                views: sum('views'),
                reactions: sum('reactionTotal'),
                forwards: sum('forwards'),
                stars: sum('stars')
            }
        }
        if (opts.adminInsights) {
            try {
                result.adminInsights = await newsletterAdminInsights(jid, opts.adminInsightsVariables ?? {})
            } catch (error) {
                result.adminInsightsError = error.message
            }
        }
        return result
    }

    return {
        ...sock,
        newsletterQuery,
        newsletterWMexQuery,
        newsletterCreate: async (name, description, picture, options = {}) => {
            assertString(name, 'newsletter name')
            if (description !== undefined && description !== null) {
                assertString(description, 'newsletter description', { allowEmpty: true })
            }
            const opts = assertOptions(options, 'newsletterCreate options')
            if (!opts.skipTosNotice) {
                await acceptNewsletterTos()
            }

            let metadata
            try {
                metadata = await executeWMexQuery({
                    input: {
                        name,
                        description: description ?? null,
                        picture: picture
                            ? (await Utils_1.generateProfilePicture(picture)).img.toString('base64')
                            : null,
                        settings: { reaction_codes: { value: 'ALL' } }
                    }
                }, Types_1.QueryIds.NEWSLETTER_CREATE, Types_1.XWAPaths.xwa2_newsletter_create)
            } catch (error) {
                if (/Argo|unexpected response structure/.test(error.message || '')) {
                    throw new Error(
                        `newsletter create: reply could not be decoded (${error.message}); ` +
                        'the channel may have been created — check subscribed newsletters',
                        { cause: error }
                    )
                }
                throw error
            }
            const created = parseNewsletterMetadata(metadata)
            // The Argo wire schema for CREATE is not yet verified against a capture; a misdecode shifts fields, which the
            // name/description the caller just set will not survive.
            if ((name && created.name !== name) ||
                (description && created.description !== description)) {
                throw new Error(
                    `newsletter create: reply decoded to unexpected metadata ` +
                    `(id=${created.id}, name=${JSON.stringify(created.name)}); ` +
                    'the channel may have been created — check subscribed newsletters'
                )
            }
            return created
        },
        newsletterUpdate,
        newsletterSubscribers: async (jid) => {
            assertNewsletterJid(jid)
            // #3449: WhatsApp Web reads the count from metadata; old subscribers query is fallback
            try {
                const metadata = await newsletterMetadata('jid', jid, 'OWNER')
                if (metadata.subscribers !== undefined && !Number.isNaN(metadata.subscribers)) {
                    return { subscribers: metadata.subscribers }
                }
            } catch (_) {}
            // executeWMexQuery decodes Argo binary replies (Android identity);
            // the old direct JSON.parse threw «Unexpected token» on them.
            const response = await executeWMexQuery(
                { newsletter_id: jid },
                Types_1.QueryIds.SUBSCRIBERS,
                Types_1.XWAPaths.xwa2_newsletter_subscribers
            )
            // Only explicit subscriber-count keys are trusted. The previous heuristic also accepted generic count/total keys
            // anywhere in the payload, so e.g. an admin count could be returned as the subscriber count.
            const findCount = (root) => {
                const direct = toCountOrUndefined(root)
                if (direct !== undefined) {
                    return direct
                }
                if (!root || typeof root !== 'object') {
                    return undefined
                }
                const queue = [root]
                const seen = new Set(queue)
                while (queue.length) {
                    const node = queue.shift()
                    for (const key of ['subscribers_count', 'subscriber_count', 'subscribers']) {
                        const count = toCountOrUndefined(node[key])
                        if (count !== undefined) {
                            return count
                        }
                    }
                    for (const [key, nested] of Object.entries(node)) {
                        if (nested && typeof nested === 'object' && !seen.has(nested) &&
                            /subscriber|newsletter|result|data/i.test(key)) {
                            seen.add(nested)
                            queue.push(nested)
                        }
                    }
                }
                return undefined
            }
            const subscribers = findCount(response)
            if (subscribers === undefined) {
                try {
                    const metadata = await newsletterMetadata('jid', jid, 'OWNER')
                    if (metadata.subscribers !== undefined) {
                        return { subscribers: metadata.subscribers }
                    }
                } catch (error) {
                    throw new Error(
                        `newsletter subscribers: response does not contain a subscriber count; metadata fallback failed: ${error.message}`,
                        { cause: error }
                    )
                }
                throw new Error('newsletter subscribers: response does not contain a subscriber count')
            }
            return { subscribers }
        },
        newsletterMetadata,
        newsletterFollow: (jid) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { newsletter_id: jid },
                Types_1.QueryIds.FOLLOW,
                Types_1.XWAPaths.xwa2_newsletter_join_v2
            )
        },
        newsletterUnfollow: (jid) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { newsletter_id: jid },
                Types_1.QueryIds.UNFOLLOW,
                Types_1.XWAPaths.xwa2_newsletter_leave_v2
            )
        },
        newsletterMute: (jid) => newsletterUserSetting(jid, 'MUTE_ADMIN_ACTIVITY', true),
        newsletterUnmute: (jid) => newsletterUserSetting(jid, 'MUTE_ADMIN_ACTIVITY', false),
        newsletterReactionMode: (jid, mode) =>
            newsletterUpdate(jid, {
                settings: { reaction_codes: { value: assertEnum(mode, REACTION_MODES, 'newsletter reaction mode') } }
            }),
        newsletterUpdateName: (jid, name) => newsletterUpdate(jid, { name: assertString(name, 'newsletter name') }),
        newsletterUpdateDescription: (jid, description) =>
            newsletterUpdate(jid, {
                description: assertString(description, 'newsletter description', { allowEmpty: true })
            }),
        newsletterUpdatePicture: async (jid, content) => {
            assertNewsletterJid(jid)
            if (content === undefined || content === null) {
                throw new TypeError('newsletterUpdatePicture: picture content is required (use newsletterRemovePicture to remove it)')
            }
            const { img } = await Utils_1.generateProfilePicture(content)
            await newsletterUpdate(jid, { picture: img.toString('base64') })
            return newsletterMetadata('jid', jid, 'OWNER')
        },
        newsletterRemovePicture: async (jid) => {
            assertNewsletterJid(jid)
            // Removal used to send picture:'' with no confirmation that the server honoured it.
            const result = await newsletterUpdate(jid, { picture: null })
            try {
                const metadata = await newsletterMetadata('jid', jid, 'OWNER')
                if (metadata.picture || metadata.pictureDirectPath) {
                    throw new Error(
                        'newsletter remove picture: server still reports a picture after the update; removal was not applied'
                    )
                }
                return metadata
            } catch (error) {
                if (/removal was not applied/.test(error.message || '')) {
                    throw error
                }
                config.logger?.warn?.(
                    { error, jid },
                    'newsletter remove picture: could not verify removal via metadata; returning update result'
                )
                return result
            }
        },
        newsletterAction: async (jid, action) => {
            assertNewsletterJid(jid)
            // Allowlist only: this used to accept ANY QueryIds key (DELETE, CHANGE_OWNER, DEMOTE, CREATE, ...) and fire it with just
            // a newsletter_id and no dataPath. Destructive/admin operations must go through their dedicated methods.
            const actions = {
                FOLLOW: [Types_1.QueryIds.FOLLOW, Types_1.XWAPaths.xwa2_newsletter_join_v2],
                UNFOLLOW: [Types_1.QueryIds.UNFOLLOW, Types_1.XWAPaths.xwa2_newsletter_leave_v2],
                MUTE: [Types_1.QueryIds.MUTE, Types_1.XWAPaths.xwa2_newsletter_mute_v2],
                UNMUTE: [Types_1.QueryIds.UNMUTE, Types_1.XWAPaths.xwa2_newsletter_unmute_v2]
            }
            const entry = actions[String(action).toUpperCase()]
            if (!entry) {
                throw new Error(
                    `newsletter: unsupported action '${action}' ` +
                    '(allowed: follow, unfollow, mute, unmute; use the dedicated methods for admin/destructive operations)'
                )
            }
            return executeWMexQuery({ newsletter_id: jid }, entry[0], entry[1])
        },
        newsletterFetchAllParticipating: async () => {
            const newsletters = await executeWMexQuery(
                {},
                Types_1.QueryIds.SUBSCRIBED,
                Types_1.XWAPaths.SUBSCRIBED
            )
            if (!Array.isArray(newsletters)) {
                throw new Error('newsletter: subscribed MEX response does not contain a newsletter list')
            }

            // Bounded-parallel metadata fetches (was N+1 sequential, and a single failure lost the whole list). Per-item failures
            // are logged and skipped; return shape/order are preserved.
            const ids = newsletters
                .map((newsletter) => newsletter?.id)
                .filter((id) => WABinary_1.isJidNewsletter(id))
            const fetched = new Array(ids.length)
            let nextIndex = 0
            const worker = async () => {
                while (nextIndex < ids.length) {
                    const index = nextIndex++
                    try {
                        fetched[index] = await newsletterMetadata('jid', ids[index])
                    } catch (error) {
                        config.logger?.warn?.(
                            { error, jid: ids[index] },
                            'newsletterFetchAllParticipating: skipping newsletter whose metadata failed to load'
                        )
                    }
                }
            }
            await Promise.all(
                Array.from({ length: Math.min(5, ids.length) }, () => worker())
            )
            const participating = {}
            for (const metadata of fetched) {
                if (metadata) {
                    participating[metadata.id] = metadata
                }
            }
            return participating
        },
        newsletterAdminCount: async (jid) => {
            assertNewsletterJid(jid)
            const response = await executeWMexQuery(
                { newsletter_id: jid },
                Types_1.QueryIds.NEWSLETTER_ADMIN_INFO,
                Types_1.XWAPaths.xwa2_newsletter_admin_count
            )
            // No Argo wire schema yet: under Android identity this now throws in executeWMexQuery instead of silently returning 0.
            const count = toCountOrUndefined(response?.admin_count)
            if (count === undefined) {
                throw new Error('newsletter admin count: response does not contain a valid admin_count')
            }
            return count
        },
        // These used to discard the MEX response (always resolving undefined); return it so callers can inspect the result. A
        // null still means "applied, reply undecodable" (see executeWMexQuery).
        newsletterChangeOwner: async (jid, newOwnerJid) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { newsletter_id: jid, user_id: assertUserJid(newOwnerJid, 'new owner jid') },
                Types_1.QueryIds.CHANGE_OWNER,
                Types_1.XWAPaths.xwa2_newsletter_change_owner
            )
        },
        newsletterDemote: async (jid, userJid) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { newsletter_id: jid, user_id: assertUserJid(userJid, 'demoted user jid') },
                Types_1.QueryIds.DEMOTE,
                Types_1.XWAPaths.xwa2_newsletter_demote
            )
        },
        newsletterDelete: async (jid) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { newsletter_id: jid },
                Types_1.QueryIds.DELETE,
                Types_1.XWAPaths.xwa2_newsletter_delete_v2
            )
        },
        newsletterReactMessage: async (jid, serverId, reaction) => {
            assertNewsletterJid(jid)
            if (reaction !== undefined && reaction !== null && reaction !== '') {
                assertString(reaction, 'newsletter reaction')
            }
            // #3141 WASmaxMessagePublishNewsletterRPC expects a message stanza ID, not an IQ tag,
            // and reports rejections on the <ack error="..."> attribute rather than an <error> child node.
            const result = await query({
                tag: 'message',
                attrs: {
                    to: jid,
                    ...(reaction ? {} : { edit: '7' }),
                    type: 'reaction',
                    server_id: assertServerId(serverId),
                    id: Utils_1.generateMessageID(sock.authState?.creds?.me?.id)
                },
                content: [{ tag: 'reaction', attrs: reaction ? { code: reaction } : {} }]
            })
            if (result?.attrs?.error) {
                throw new boom_1.Boom('Server rejected the newsletter reaction', {
                    statusCode: Number(result.attrs.error) || 502,
                    data: { error: result.attrs.error }
                })
            }
        },
        // Latest posts unless a cursor is given: `after` pages forward from a server id, `before` pages back (upstream #3292).
        newsletterFetchMessages: async (type, key, count = 20, after, before) => {
            const fetchType = assertEnum(type, ['JID', 'INVITE'], 'newsletterFetchMessages type').toLowerCase()
            assertString(key, 'newsletterFetchMessages key')
            if (fetchType === 'jid') {
                assertNewsletterJid(key)
            }
            const cursor = (value) => value === undefined || value === null || value === 0 || value === '0'
                ? undefined
                : assertServerId(value)
            const afterId = cursor(after)
            const beforeId = cursor(before)
            if (afterId && beforeId) {
                throw new boom_1.Boom('Pass either after or before, not both', { statusCode: 400 })
            }
            const result = await newsletterQuery(WABinary_1.S_WHATSAPP_NET, 'get', [{
                tag: 'messages',
                attrs: {
                    type: fetchType,
                    ...(fetchType === 'invite' ? { key: inviteCodeFromLink(key) } : { jid: key }),
                    count: String(assertCount(count, 'newsletterFetchMessages count')),
                    ...(afterId ? { after: afterId } : {}),
                    ...(beforeId ? { before: beforeId } : {})
                }
            }])
            return parseFetchedUpdates(result, 'messages')
        },
        newsletterFetchUpdates: fetchNewsletterUpdates,
        // Channel statuses (sniffer): statuses list is queried on s.whatsapp.net with the channel jid,
        // status_updates pages on the channel itself. Response shape is preserved raw.
        newsletterFetchStatuses: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletterFetchStatuses options')
            const viewRole = String(opts.viewRole ?? 'owner').toLowerCase()
            if (!/^[a-z_]+$/.test(viewRole)) throw new TypeError(`newsletterFetchStatuses viewRole is invalid: ${JSON.stringify(opts.viewRole)}`)
            const result = await newsletterQuery(WABinary_1.S_WHATSAPP_NET, 'get', [{
                tag: 'statuses',
                attrs: { count: String(assertCount(opts.count ?? 100, 'newsletterFetchStatuses count')), jid, type: 'jid', view_role: viewRole }
            }])
            return parseChannelStatuses(result, jid, 'statuses')
        },
        newsletterFetchStatusUpdates: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletterFetchStatusUpdates options')
            const result = await newsletterQuery(jid, 'get', [{
                tag: 'status_updates',
                attrs: { after: opts.after === undefined ? '99' : assertServerId(opts.after), count: String(assertCount(opts.count ?? 100, 'newsletterFetchStatusUpdates count')) }
            }])
            return parseChannelStatuses(result, jid, 'status_updates')
        },
        // Single definition (this used to be declared twice in the returned object; the second silently replaced the first).
        // Resolves { duration: <seconds, number> } or null when the server does not report a duration.
        subscribeNewsletterUpdates: async (jid) => {
            assertNewsletterJid(jid)
            const result = await newsletterQuery(jid, 'set', [{
                tag: 'live_updates',
                attrs: {},
                content: []
            }])
            const duration = WABinary_1.getBinaryNodeChild(result, 'live_updates')?.attrs?.duration
            const seconds = toCountOrUndefined(duration)
            return seconds === undefined ? null : { duration: seconds }
        },

        // Raw MEX list of subscribed newsletters (array). Validated to be an
        // array instead of returning whatever shape the server sent.
        newsletterSubscribed: async (options = {}) => {
            const opts = assertOptions(options, 'newsletterSubscribed options')
            const newsletters = await executeWMexQuery({
                fetch_status_metadata: opts.fetchStatusMetadata === true,
                fetch_wamo_sub: opts.fetchWamoSub === true
            }, Types_1.QueryIds.SUBSCRIBED, Types_1.XWAPaths.xwa2_newsletter_subscribed)
            if (!Array.isArray(newsletters)) {
                throw new Error('newsletter: subscribed MEX response does not contain a newsletter list')
            }
            return newsletters
        },

        newsletterUpdateUserSetting: (jid, type, value) => newsletterUserSetting(jid, type, value),

        // Message updates with decoded plaintext messages. Note: this IQ shape is unverified against a capture; an empty/absent
        // <message_updates> reply resolves an empty list rather than throwing, and undecodable messages are skipped (logged).
        newsletterFetchMessageUpdates: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletterFetchMessageUpdates options')
            const attrs = { count: String(assertCount(opts.count ?? 20, 'newsletterFetchMessageUpdates count')) }
            if (opts.since !== undefined) {
                const since = toCountOrUndefined(opts.since)
                if (since === undefined) {
                    throw new TypeError(`newsletterFetchMessageUpdates since must be a non-negative integer, got ${JSON.stringify(opts.since)}`)
                }
                attrs.since = String(since)
            }
            if (opts.before !== undefined && opts.after !== undefined) {
                throw new boom_1.Boom('Pass either after or before, not both', { statusCode: 400 })
            }
            if (opts.before !== undefined) {
                attrs.before = assertServerId(opts.before)
            } else if (opts.after !== undefined) {
                attrs.after = assertServerId(opts.after)
            }
            // message_updates only answers with a cursor; since alone hangs
            // until the query times out (upstream #3292).
            if (attrs.since !== undefined && !attrs.before && !attrs.after) {
                throw new boom_1.Boom('Fetching updates with since needs after or before', { statusCode: 400 })
            }
            const result = await query({
                tag: 'iq',
                attrs: { id: generateMessageTag(), type: 'get', xmlns: 'newsletter', to: jid },
                content: [{ tag: 'message_updates', attrs, content: undefined }]
            })
            const updates = WABinary_1.getBinaryNodeChild(result, 'message_updates')
            const messages = updates && WABinary_1.getBinaryNodeChild(updates, 'messages')
            return {
                jid: messages?.attrs?.jid ?? jid,
                messages: messages ? decodeNewsletterMessageNodes(messages, messages.attrs?.jid ?? jid, config.logger) : []
            }
        },

        newsletterQuestionResponses: async (jid, serverId, options = {}) => {
            assertNewsletterJid(jid)
            const questionServerId = assertServerId(serverId)
            const opts = assertOptions(options, 'newsletterQuestionResponses options')
            const attrs = {
                server_id: questionServerId,
                count: String(assertCount(opts.count ?? 20, 'newsletterQuestionResponses count'))
            }
            if (opts.before !== undefined) {
                attrs.before = assertServerId(opts.before)
            }
            const content = []
            if (opts.filter !== undefined) {
                // The filter becomes a child tag name on the wire; only allow a plain tag-shaped token so arbitrary strings cannot
                // inject unexpected nodes into the IQ.
                if (typeof opts.filter !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(opts.filter)) {
                    throw new TypeError(`newsletterQuestionResponses filter must be a simple filter name, got ${JSON.stringify(opts.filter)}`)
                }
                content.push({ tag: 'filters', attrs: {}, content: [{ tag: opts.filter, attrs: {}, content: undefined }] })
            }
            if (opts.searchText !== undefined) {
                content.push({
                    tag: 'search',
                    attrs: { text: assertString(opts.searchText, 'newsletterQuestionResponses searchText', { allowEmpty: true }) },
                    content: undefined
                })
            }
            const result = await query({
                tag: 'iq',
                attrs: { id: generateMessageTag(), type: 'get', xmlns: 'newsletter', to: jid },
                content: [{ tag: 'question_responses', attrs, content: content.length ? content : undefined }]
            })
            const responses = WABinary_1.getBinaryNodeChild(result, 'question_responses')
            if (!responses) {
                return { jid, serverId: questionServerId, responses: [] }
            }
            return {
                jid: result.attrs?.from ?? jid,
                // String, like every other server id in this module.
                serverId: serverIdOrUndefined(responses.attrs?.server_id) ?? questionServerId,
                responses: WABinary_1.getBinaryNodeChildren(responses, 'question_response').map((entry) => {
                    const messageNode = WABinary_1.getBinaryNodeChild(entry, 'message')
                    const sender = WABinary_1.getBinaryNodeChild(entry, 'sender')
                    const picture = sender && WABinary_1.getBinaryNodeChild(sender, 'picture')
                    const flags = WABinary_1.getBinaryNodeChild(entry, 'flags')
                    const plaintext = messageNode && WABinary_1.getBinaryNodeChild(messageNode, 'plaintext')
                    // One undecodable response must not lose the whole list.
                    let message
                    let decodeError
                    try {
                        message = decodeNewsletterPlaintext(plaintext)
                    } catch (error) {
                        decodeError = error.message
                        config.logger?.error?.({ error }, 'Failed to decode newsletter question response; keeping its metadata only')
                    }
                    return {
                        id: messageNode?.attrs?.id,
                        t: toCountOrUndefined(messageNode?.attrs?.t),
                        isSender: messageNode?.attrs?.is_sender === 'true',
                        responseServerId: serverIdOrUndefined(messageNode?.attrs?.response_server_id),
                        sender: {
                            lid: sender?.attrs?.lid,
                            notifyName: sender?.attrs?.notify_name,
                            pictureDirectPath: picture?.attrs?.direct_path
                        },
                        replied: flags ? !!WABinary_1.getBinaryNodeChild(flags, 'replied') : false,
                        starred: flags ? !!WABinary_1.getBinaryNodeChild(flags, 'starred') : false,
                        message,
                        ...(decodeError ? { decodeError } : {})
                    }
                })
            }
        },

        // options: { limit?, jid?, type? }; type may also be passed as the second argument. (The type filter existed internally
        // but was not reachable through the public API.)
        newsletterMyAddOns: async (options = {}, type) => fetchMyAddOns(options, type),

        newsletterAdminCapabilities: async (jid) => {
            if (!jid) {
                // #3397: every managed channel at once; null when none
                const channels = await executeWMexQuery({}, '29854140540934001', 'xwa2_newsletters_admin_capabilities')
                const capabilities = {}
                for (const channel of channels ?? []) {
                    if (channel?.id) capabilities[channel.id] = (channel.capabilities ?? []).filter(name => name !== null)
                }
                return capabilities
            }
            assertNewsletterJid(jid)
            const response = requireNewsletterData(
                await executeWMexQuery({ newsletter_id: jid }, Types_1.QueryIds.ADMIN_CAPABILITIES, Types_1.XWAPaths.xwa2_newsletter_admin_capabilities),
                'admin capabilities'
            )
            if (!Array.isArray(response.capabilities)) {
                throw new Error('newsletter admin capabilities: response does not contain a capabilities list')
            }
            return response.capabilities
        },

        newsletterCanPostStatus: async (jid) => {
            assertNewsletterJid(jid)
            const capabilities = requireNewsletterData(
                await executeWMexQuery({ newsletter_id: jid }, Types_1.QueryIds.ADMIN_CAPABILITIES, Types_1.XWAPaths.xwa2_newsletter_admin_capabilities),
                'admin capabilities'
            )
            if (!Array.isArray(capabilities.capabilities)) {
                throw new Error('newsletter admin capabilities: response does not contain a capabilities list')
            }
            const list = capabilities.capabilities
            return {
                canPost: list.includes('CHANNEL_STATUS_PRODUCER'),
                canPostMusic: list.includes('CHANNEL_STATUS_MUSIC'),
                capabilities: list
            }
        },

        newsletterAdminInfo: async (jid) => {
            assertNewsletterJid(jid)
            const response = requireNewsletterData(
                await executeWMexQuery({ newsletter_id: jid }, Types_1.QueryIds.ADMIN_INFO, Types_1.XWAPaths.xwa2_newsletter_admin_info),
                'admin info'
            )
            // A missing/invalid admin_count is an error, not 0 (0 is a real value a caller might act on). Same for
            // adminProfilesEnabled: undefined when the reply does not carry it, not a fake false.
            const adminCount = toCountOrUndefined(response.admin_count)
            if (adminCount === undefined) {
                throw new Error('newsletter admin info: response does not contain a valid admin_count')
            }
            const profilesEnabled = response.admin_settings?.admin_profiles_enabled
            if (profilesEnabled !== undefined && typeof profilesEnabled !== 'boolean') {
                throw new Error('newsletter admin info: admin_profiles_enabled is not a boolean')
            }
            const adminPicture = response.admin_profile?.picture
                ? mediaInfo(response.admin_profile.picture)
                : undefined
            return {
                id: typeof response.id === 'string' ? response.id : jid,
                adminCount,
                adminProfile: response.admin_profile
                    ? {
                        id: response.admin_profile.id,
                        name: textField(response.admin_profile.name),
                        picture: adminPicture
                            ? { id: adminPicture.id, directPath: adminPicture.directPath, url: adminPicture.url }
                            : undefined
                    }
                    : undefined,
                adminProfilesEnabled: profilesEnabled
            }
        },

        newsletterLabelAiContent: async (jid, serverId, messageType = 'MESSAGE') => {
            assertNewsletterJid(jid)
            return executeWMexQuery({
                newsletter_id: jid,
                server_id: assertServerId(serverId),
                message_type: assertEnumToken(messageType, 'newsletter label message type')
            }, Types_1.QueryIds.LABEL_AI_CONTENT, Types_1.XWAPaths.xwa2_newsletter_label_ai_content)
        },

        newsletterLabelPaidPartnership: async (jid, serverId, messageType = 'MESSAGE') => {
            assertNewsletterJid(jid)
            return executeWMexQuery({
                newsletter_id: jid,
                server_id: assertServerId(serverId),
                message_type: assertEnumToken(messageType, 'newsletter label message type')
            }, Types_1.QueryIds.PAID_PARTNERSHIP_LABEL, Types_1.XWAPaths.xwa2_newsletter_label_paid_partnership)
        },

        // Directory/followers/recommended return the raw MEX payload object (not normalised into an invented shape); a
        // missing/non-object payload throws instead of being masked.
        newsletterDirectorySearch: async (searchText, options = {}) => {
            assertString(searchText, 'newsletterDirectorySearch searchText')
            const opts = assertOptions(options, 'newsletterDirectorySearch options')
            if (opts.categories !== undefined &&
                (!Array.isArray(opts.categories) || opts.categories.some((c) => typeof c !== 'string'))) {
                throw new TypeError('newsletterDirectorySearch categories must be an array of strings')
            }
            if (opts.cursorToken !== undefined && typeof opts.cursorToken !== 'string') {
                throw new TypeError('newsletterDirectorySearch cursorToken must be a string')
            }
            return requireNewsletterData(await executeWMexQuery({
                fetch_status_metadata: opts.fetchStatusMetadata === true,
                input: {
                    search_text: searchText,
                    categories: opts.categories ?? [],
                    limit: assertCount(opts.limit ?? 20, 'newsletterDirectorySearch limit'),
                    start_cursor: opts.cursorToken
                }
            }, Types_1.QueryIds.DIRECTORY_SEARCH, Types_1.XWAPaths.xwa2_newsletters_directory_search), 'directory search')
        },

        newsletterFollowers: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletterFollowers options')
            return requireNewsletterData(await executeWMexQuery({
                input: {
                    newsletter_id: jid,
                    count: assertCount(opts.count ?? 100, 'newsletterFollowers count')
                }
            }, Types_1.QueryIds.FOLLOWERS, Types_1.XWAPaths.xwa2_newsletter_followers), 'followers')
        },

        newsletterRecommended: async (options = {}) => {
            const opts = assertOptions(options, 'newsletterRecommended options')
            // No country is assumed: this used to default to ["MA"], which silently localised recommendations for every npm
            // consumer.
            let countryCodes
            if (opts.countryCodes !== undefined) {
                countryCodes = [opts.countryCodes].flat().map((code) => {
                    if (typeof code !== 'string' || !/^[a-z]{2}$/i.test(code)) {
                        throw new TypeError(`newsletterRecommended countryCodes must be ISO 3166-1 alpha-2 codes, got ${JSON.stringify(code)}`)
                    }
                    return code.toUpperCase()
                })
            }
            return requireNewsletterData(await executeWMexQuery({
                fetch_status_metadata: opts.fetchStatusMetadata === true,
                input: {
                    limit: assertCount(opts.limit ?? 20, 'newsletterRecommended limit'),
                    ...(countryCodes ? { country_codes: countryCodes } : {})
                }
            }, Types_1.QueryIds.RECOMMENDED, Types_1.XWAPaths.xwa2_newsletters_recommended), 'recommended')
        },

        // Wrappers for the remaining newsletter QueryIds (pin/unpin, poll voters, reaction senders, admin invites, insights,
        // similar, directory list/categories, question-response state, enforcements, reports/appeal, link preview).
        newsletterPinMessages: pinWrapper(
            Types_1.QueryIds.PIN_MESSAGES, Types_1.XWAPaths.xwa2_newsletter_pin_messages, 'pin messages'
        ),
        newsletterUnpinMessages: pinWrapper(
            Types_1.QueryIds.UNPIN_MESSAGES, Types_1.XWAPaths.xwa2_newsletter_unpin_messages, 'unpin messages'
        ),
        newsletterPollVoters: async (jid, serverId, variables = {}) => {
            assertNewsletterJid(jid)
            return requireNewsletterData(await executeWMexQuery(
                { input: { limit: 10, server_id: String(assertServerId(serverId)), newsletter_id: jid, vote_hash: variables.vote_hash ?? variables.input?.vote_hash ?? null } },
                Types_1.QueryIds.POLL_VOTERS,
                Types_1.XWAPaths.voter_list
            ), 'poll voters')
        },
        newsletterFetchPinnedMessages: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletterFetchPinnedMessages options')
            const metadata = await executeWMexQuery({
                input: { key: jid, type: 'JID', view_role: opts.role ?? 'OWNER' },
                fetch_viewer_metadata: true, fetch_full_image: true, fetch_creation_time: false,
                fetch_wamo_sub: false, fetch_status_metadata: opts.fetchStatusMetadata !== false,
                fetch_pinned_messages: true
            }, Types_1.QueryIds.NEWSLETTER_CAPTURED_27456920720571478, Types_1.XWAPaths.xwa2_newsletter_metadata)
            const findPinned = (o) => { if (!o || typeof o !== 'object') return null; if (Array.isArray(o.pinned_messages)) return o.pinned_messages; for (const v of Object.values(o)) { const r = findPinned(v); if (r) return r } return null }
            return findPinned(metadata) ?? []
        },
        newsletterQuizVoters: async (jid, serverId, variables = {}) => {
            assertNewsletterJid(jid)
            return requireNewsletterData(await executeWMexQuery(
                { input: { limit: 10, server_id: String(assertServerId(serverId)), newsletter_id: jid, vote_hash: variables.vote_hash ?? variables.input?.vote_hash ?? null } },
                Types_1.QueryIds.POLL_VOTERS, Types_1.XWAPaths.voter_list
            ), 'quiz voters')
        },
        newsletterReactionSenderList: async (jid, serverId, variables = {}) => {
            assertNewsletterJid(jid)
            return requireNewsletterData(await executeWMexQuery(
                (() => {
                    const extra = assertOptions(variables, 'newsletter reaction sender list variables')
                    return {
                        ...extra,
                        input: {
                            ...(extra.input && typeof extra.input === 'object' && !Array.isArray(extra.input) ? extra.input : {}),
                            id: jid,
                            server_id: assertServerId(serverId)
                        }
                    }
                })(),
                Types_1.QueryIds.REACTION_SENDER_LIST,
                Types_1.XWAPaths.xwa2_newsletters_reaction_sender_list
            ), 'reaction sender list')
        },
        newsletterCreateAdminInvite: adminInviteWrapper(
            Types_1.QueryIds.CREATE_ADMIN_INVITE, Types_1.XWAPaths.xwa2_newsletter_admin_invite_create, 'create admin invite'
        ),
        newsletterRevokeAdminInvite: adminInviteWrapper(
            Types_1.QueryIds.REVOKE_ADMIN_INVITE, Types_1.XWAPaths.xwa2_newsletter_admin_invite_revoke, 'revoke admin invite'
        ),
        newsletterAcceptAdminInvite: adminInviteWrapper(
            Types_1.QueryIds.ACCEPT_ADMIN_INVITE, Types_1.XWAPaths.xwa2_newsletter_admin_invite_accept, 'accept admin invite'
        ),
        newsletterPendingAdminInvites: mexWrapper(
            Types_1.QueryIds.PENDING_ADMIN_INVITES, Types_1.XWAPaths.pending_admin_invites, 'pending admin invites'
        ),
        newsletterAdminInsights,
        newsletterInsights,
        newsletterPostInsights,
        newsletterSimilar: async (jid, options = {}) => {
            assertNewsletterJid(jid)
            const opts = assertOptions(options, 'newsletter similar options')
            return requireNewsletterData(await executeWMexQuery({
                fetch_status_metadata: opts.fetchStatusMetadata === true,
                input: {
                    newsletter_id: jid,
                    limit: assertCount(opts.limit ?? 20, 'newsletter similar limit'),
                    ...(opts.countryCodes ? { country_codes: [opts.countryCodes].flat() } : {})
                }
            }, Types_1.QueryIds.SIMILAR, Types_1.XWAPaths.xwa2_newsletters_similar), 'similar newsletters')
        },
        newsletterQuestionResponseState: async (jid, serverId, variables = {}) => {
            assertNewsletterJid(jid)
            return executeWMexQuery(
                { ...assertOptions(variables, 'newsletter question response state variables'), newsletter_id: jid, server_id: assertServerId(serverId) },
                Types_1.QueryIds.QUESTION_RESPONSE_STATE,
                Types_1.XWAPaths.xwa2_newsletter_question_response_state_update
            )
        },
        newsletterEnforcements: mexWrapper(
            Types_1.QueryIds.ENFORCEMENTS, Types_1.XWAPaths.xwa2_channel_enforcements, 'channel enforcements'
        ),
        newsletterReports: mexWrapper(
            Types_1.QueryIds.CHANNEL_REPORTS, Types_1.XWAPaths.xwa2_channels_reports, 'channel reports'
        ),
        newsletterCreateReportAppeal: mexWrapper(
            Types_1.QueryIds.CREATE_REPORT_APPEAL, Types_1.XWAPaths.xwa2_create_channel_report_appeal_v2, 'create channel report appeal'
        ),
        newsletterLinkPreview: mexWrapper(
            Types_1.QueryIds.PLAINTEXT_LINK_PREVIEW, Types_1.XWAPaths.xwa2_newsletter_link_preview, 'newsletter link preview'
        ),
        newsletterDirectoryList: async (options = {}) => {
            const opts = assertOptions(options, 'newsletterDirectoryList options')
            return requireNewsletterData(await executeWMexQuery(
                opts.input ? { ...opts } : {
                    fetch_status_metadata: opts.fetchStatusMetadata !== false,
                    input: {
                        view: opts.view ?? 'RECOMMENDED',
                        filters: opts.filters ?? { categories: opts.categories ?? [], country_codes: opts.countryCodes ?? [] },
                        limit: assertCount(opts.limit ?? 20, 'newsletterDirectoryList limit'),
                        start_cursor: opts.cursorToken
                    }
                },
                Types_1.QueryIds.DIRECTORY_LIST,
                Types_1.XWAPaths.xwa2_newsletters_directory_list
            ), 'directory list')
        },
        newsletterRecordExposures: async (exposures) => {
            if (!Array.isArray(exposures) || !exposures.length || exposures.some(x => !x || typeof x !== 'object' || Array.isArray(x))) throw new TypeError('newsletterRecordExposures requires a non-empty array of exposure objects')
            return executeWMexQuery({ input: { exposures } }, Types_1.QueryIds.NEWSLETTER_EXPOSURES)
        },
        // F14: raw MEX is limited to known newsletter QueryIds, so a queryId arriving from untrusted input cannot aim the socket
        // at an arbitrary GraphQL document. A genuinely new doc_id needs the explicit allowUnknownQueryId opt-in.
        newsletterMexQuery: async (queryId, variables = {}, options = {}) => {
            const id = String(queryId)
            if (!Object.values(Types_1.QueryIds).includes(id) && options?.allowUnknownQueryId !== true) {
                throw new TypeError(`newsletterMexQuery: unknown queryId ${id}; pass { allowUnknownQueryId: true } only for a verified new doc_id`)
            }
            return executeWMexQuery(assertOptions(variables, 'newsletterMexQuery variables'), id)
        },
        newsletterDirectoryCategories: async (options = {}) => {
            const opts = assertOptions(options, 'newsletterDirectoryCategories options')
            if (!opts.input && (!Array.isArray(opts.categories) || !opts.categories.length)) {
                throw new TypeError("newsletterDirectoryCategories requires categories, e.g. ['NEWS'] (empty list is rejected by the server)")
            }
            return requireNewsletterData(await executeWMexQuery(
                opts.input ? { ...opts } : {
                    fetch_status_metadata: opts.fetchStatusMetadata === true,
                    input: {
                        categories: opts.categories ?? [],
                        country_code: opts.countryCode,
                        per_category_limit: assertCount(opts.perCategoryLimit ?? 10, 'newsletterDirectoryCategories perCategoryLimit')
                    }
                },
                Types_1.QueryIds.DIRECTORY_CATEGORIES,
                Types_1.XWAPaths.xwa2_newsletters_directory_category_preview
            ), 'directory categories')
        }
    }
}

module.exports = { makeNewsletterSocket, parseNewsletterMetadata }
