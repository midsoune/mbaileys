/**
 * Newsletter (channel) socket methods. Server ids are strings everywhere.
 * Raw MEX payloads are typed as Record<string, unknown> where their shape
 * has not been captured/verified; mutations may resolve null when the
 * change was applied but the reply could not be decoded (Argo).
 */
export interface NewsletterMetadata {
    id: string;
    state?: string;
    creation_time: number;
    name: string;
    nameTime: number;
    description: string;
    descriptionTime: number;
    invite: string;
    handle: string | null;
    picture: string;
    pictureId?: string;
    pictureDirectPath?: string;
    preview: string;
    previewId?: string;
    previewDirectPath?: string;
    reaction_codes?: string;
    /** undefined when the reply carries no usable count (never NaN). */
    subscribers?: number;
    verification?: unknown;
    /** 'ON' | 'OFF' when reported (viewer mute or MUTE_ADMIN_ACTIVITY setting) */
    mute_state?: 'ON' | 'OFF';
    viewer_metadata: { mute: string; view_role: string };
}

export interface NewsletterPostInsights {
    server_id?: string; views?: number;
    reactions: Array<{ count: number; code: string }>;
    reactionTotal: number;
    /** undefined when the server does not report it (unknown, not 0). */
    forwards?: number; stars?: number;
}
export type NewsletterReactionMode = 'ALL' | 'BASIC' | 'NONE';
export type NewsletterUserSettingType =
    | 'FOLLOWER_NOTIFICATIONS' | 'ADMIN_NOTIFICATIONS'
    | 'MUTE_FOLLOWER_ACTIVITY' | 'MUTE_ADMIN_ACTIVITY';
export type RawMexPayload = Record<string, unknown> | unknown[] | null;

export interface NewsletterSocket {
    newsletterCreate(name: string, description?: string | null, picture?: unknown, options?: { skipTosNotice?: boolean }): Promise<NewsletterMetadata>;
    newsletterUpdate(jid: string, updates: {
        name?: string;
        description?: string | null;
        picture?: string | null;
        settings?: { reaction_codes?: { value: NewsletterReactionMode } };
    }): Promise<RawMexPayload>;
    newsletterSubscribers(jid: string): Promise<{ subscribers: number }>;
    newsletterMetadata(type: 'jid' | 'invite' | 'handle', key: string, role?: 'GUEST' | 'FOLLOWER' | 'ADMIN' | 'OWNER'): Promise<NewsletterMetadata>;
    newsletterFollow(jid: string): Promise<RawMexPayload>;
    newsletterUnfollow(jid: string): Promise<RawMexPayload>;
    newsletterMute(jid: string): Promise<RawMexPayload>;
    newsletterUnmute(jid: string): Promise<RawMexPayload>;
    newsletterReactionMode(jid: string, mode: NewsletterReactionMode): Promise<RawMexPayload>;
    newsletterUpdateName(jid: string, name: string): Promise<RawMexPayload>;
    newsletterUpdateDescription(jid: string, description: string): Promise<RawMexPayload>;
    newsletterUpdatePicture(jid: string, content: unknown): Promise<NewsletterMetadata>;
    newsletterRemovePicture(jid: string): Promise<NewsletterMetadata | RawMexPayload>;
    newsletterAction(jid: string, action: 'follow' | 'unfollow' | 'mute' | 'unmute'): Promise<RawMexPayload>;
    newsletterFetchAllParticipating(): Promise<Record<string, NewsletterMetadata>>;
    newsletterAdminCount(jid: string): Promise<number>;
    newsletterChangeOwner(jid: string, newOwnerJid: string): Promise<RawMexPayload>;
    newsletterDemote(jid: string, userJid: string): Promise<RawMexPayload>;
    newsletterDelete(jid: string): Promise<RawMexPayload>;
    newsletterReactMessage(jid: string, serverId: string | number, reaction?: string): Promise<void>;
    /** Latest posts unless a cursor is given; after/before are server ids (0 = no cursor), never both. Invite key may be a full whatsapp.com/channel link. */
    newsletterFetchMessages(type: 'jid' | 'invite', key: string, count?: number, after?: string | number, before?: string | number): Promise<Array<{
        server_id?: string; views?: number;
        reactions: Array<{ count: number; code: string }>;
        /** undefined when the server does not report it (unknown, not 0). */
        forwards?: number; stars?: number; message?: unknown;
    }>>;
    newsletterFetchUpdates(jid: string, count?: number, after?: string | number, since?: number): Promise<Array<{
        server_id?: string; views?: number;
        reactions: Array<{ count: number; code: string }>;
        forwards?: number; stars?: number;
    }>>;
    subscribeNewsletterUpdates(jid: string): Promise<{ duration: number } | null>;
    newsletterSubscribed(options?: { fetchStatusMetadata?: boolean; fetchWamoSub?: boolean }): Promise<unknown[]>;
    newsletterUpdateUserSetting(jid: string, type: NewsletterUserSettingType, muted: boolean): Promise<{ id: string; state?: string }>;
    newsletterFetchMessageUpdates(jid: string, options?: { count?: number; since?: number; before?: string | number; after?: string | number }): Promise<{ jid: string; messages: unknown[] }>;
    newsletterQuestionResponses(jid: string, serverId: string | number, options?: { count?: number; before?: string | number; filter?: string; searchText?: string }): Promise<{
        jid: string; serverId: string;
        responses: Array<{
            id?: string; t?: number; isSender: boolean; responseServerId?: string;
            sender: { lid?: string; notifyName?: string; pictureDirectPath?: string };
            replied: boolean; starred: boolean; message?: unknown; decodeError?: string;
        }>;
    }>;
    newsletterMyAddOns(options?: { limit?: number; jid?: string; type?: string }, type?: string): Promise<Array<{
        jid?: string;
        messages: Array<{
            serverId?: string;
            reaction?: { code?: string; t?: number };
            pollVote?: { t?: number; hashes: string[] };
        }>;
    }>>;
    newsletterAdminCapabilities(jid: string): Promise<string[]>;
    newsletterCanPostStatus(jid: string): Promise<{ canPost: boolean; canPostMusic: boolean; capabilities: string[] }>;
    newsletterAdminInfo(jid: string): Promise<{
        id: string; adminCount: number;
        adminProfile?: { id?: string; name: string; picture?: { id?: string; directPath?: string; url: string } };
        adminProfilesEnabled?: boolean;
    }>;
    newsletterLabelAiContent(jid: string, serverId: string | number, messageType?: string): Promise<RawMexPayload>;
    newsletterLabelPaidPartnership(jid: string, serverId: string | number, messageType?: string): Promise<RawMexPayload>;
    newsletterDirectorySearch(searchText: string, options?: { fetchStatusMetadata?: boolean; categories?: string[]; limit?: number; cursorToken?: string }): Promise<Record<string, unknown>>;
    newsletterFollowers(jid: string, options?: { count?: number }): Promise<Record<string, unknown>>;
    newsletterRecommended(options?: { fetchStatusMetadata?: boolean; limit?: number; countryCodes?: string | string[] }): Promise<Record<string, unknown>>;
    newsletterPinMessages(jid: string, serverIds: string | number | Array<string | number>, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterUnpinMessages(jid: string, serverIds: string | number | Array<string | number>, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterPollVoters(jid: string, serverId: string | number, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterReactionSenderList(jid: string, serverId: string | number, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterCreateAdminInvite(jid: string, userJid?: string | Record<string, unknown>, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterRevokeAdminInvite(jid: string, userJid?: string | Record<string, unknown>, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterAcceptAdminInvite(jid: string, userJid?: string | Record<string, unknown>, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterPendingAdminInvites(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterAdminInsights(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterPostInsights(jid: string, serverId: string | number, options?: { count?: number; since?: number }): Promise<NewsletterPostInsights & { id: string }>;
    newsletterInsights(jid: string, options?: {
        count?: number; after?: string | number; since?: number;
        role?: 'GUEST' | 'FOLLOWER' | 'ADMIN' | 'OWNER';
        adminInsights?: boolean; adminInsightsVariables?: Record<string, unknown>;
    }): Promise<{
        id: string; name: string; subscribers?: number; role?: string;
        posts: NewsletterPostInsights[];
        totals: { posts: number; views: number; reactions: number; forwards: number; stars: number };
        adminInsights?: Record<string, unknown>; adminInsightsError?: string;
    }>;
    newsletterSimilar(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterQuestionResponseState(jid: string, serverId: string | number, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterEnforcements(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterReports(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterCreateReportAppeal(jid: string, variables?: Record<string, unknown>): Promise<RawMexPayload>;
    newsletterLinkPreview(jid: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterDirectoryList(options?: Record<string, unknown>): Promise<Record<string, unknown>>;
    newsletterDirectoryCategories(options?: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export declare const makeNewsletterSocket: (config: unknown) => NewsletterSocket & Record<string, unknown>;
export declare const parseNewsletterMetadata: (metadata: unknown) => NewsletterMetadata;
