"use strict";
// Trusted-contact (tc) token helpers for calls.
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeCsToken = exports.participantNodesWithTcTokens = exports.readTcTokens = exports.readTcToken = exports.issueTcTokenIfNeeded = exports.parseTcTokenLifetime = exports.shouldSendNewTcToken = exports.canDeleteTcToken = exports.isTcTokenExpired = exports.DEFAULT_TC_TOKEN_LIFETIME = exports.resolveTcTokenJid = exports.isRegularUser = exports.TC_TOKEN_INDEX_KEY = void 0;
const crypto_1 = require("crypto");
const WABinary_1 = require("../WABinary");
// Sentinel key under `tctoken` store holding a JSON array of tracked storage JIDs.
const TC_TOKEN_INDEX_KEY = '__index';
exports.TC_TOKEN_INDEX_KEY = TC_TOKEN_INDEX_KEY;
// Same phone-number pattern as WABinary's isJidBot, applied against the user
// part so the check is invariant to @c.us <-> @s.whatsapp.net normalization.
const BOT_PHONE_REGEX = /^1313555\d{4}$|^131655500\d{2}$/
const AI_HUB_LID_USER = '165332417282214'
// Mirrors WA Web's `Wid.isRegularUser()` (user and not PSA, Bot or AiHub). (#3296) Works for both pre- and
// post-normalized JIDs (`@c.us` vs `@s.whatsapp.net`).
const isRegularUser = (jid) => {
    const decoded = (0, WABinary_1.jidDecode)(jid)
    const user = decoded?.user
    if (!jid || !user) return false
    if (user === '0') return false // PSA
    if (BOT_PHONE_REGEX.test(user)) return false // Bot by phone pattern
    if ((0, WABinary_1.isJidMetaAI)(jid)) return false // MetaAI (@bot server)
    if (user === AI_HUB_LID_USER && decoded.server === 'lid') return false // AiHub (WAWebWid.isAiHub)
    return !!((0, WABinary_1.isPnUser)(jid) || (0, WABinary_1.isLidUser)(jid) || (0, WABinary_1.isHostedPnUser)(jid) || (0, WABinary_1.isHostedLidUser)(jid) || jid.endsWith('@c.us'))
}
exports.isRegularUser = isRegularUser
// WA Web's defaults (AB props 865/909 and 996/997): 4 weeks. The server can send others (#3646).
const DEFAULT_TC_TOKEN_LIFETIME = { duration: 604800, buckets: 4 };
exports.DEFAULT_TC_TOKEN_LIFETIME = DEFAULT_TC_TOKEN_LIFETIME;
// What the server sent in December 2026: 26 weeks. Until it tells us the real lifetime, only delete past this.
const UNKNOWN_TC_TOKEN_LIFETIME = { duration: 604800, buckets: 26 };
// WAWebTrustedContactsUtils caps one period at 180 days.
const TC_TOKEN_MAX_BUCKET_DURATION = 15552000;
// Server prop values -> lifetime, or undefined while the server has not told
// us both: unknown must stay unknown so deletion keeps waiting 26 weeks.
const parseTcTokenLifetime = (durationValue, bucketsValue) => {
    const duration = Number(durationValue);
    const buckets = Number(bucketsValue);
    return Number.isInteger(duration) && duration > 0 && Number.isInteger(buckets) && buckets > 0
        ? { duration, buckets }
        : undefined;
};
exports.parseTcTokenLifetime = parseTcTokenLifetime;
const normalizeLifetime = (lifetime) => {
    const duration = Number(lifetime?.duration);
    const buckets = Number(lifetime?.buckets);
    return {
        duration: Number.isInteger(duration) && duration > 0 ? Math.min(duration, TC_TOKEN_MAX_BUCKET_DURATION) : DEFAULT_TC_TOKEN_LIFETIME.duration,
        buckets: Number.isInteger(buckets) && buckets > 0 ? buckets : DEFAULT_TC_TOKEN_LIFETIME.buckets
    };
};
// Bucket-aligned, not age-aligned: a token counts for its own period plus the previous buckets-1.
// Second argument is the server lifetime; a plain number is still accepted as "now" for older callers.
const isTcTokenExpired = (timestamp, lifetime, nowSeconds) => {
    if (timestamp === null || timestamp === undefined)
        return true;
    const ts = typeof timestamp === 'string' ? parseInt(timestamp) : timestamp;
    if (isNaN(ts))
        return true;
    if (typeof lifetime === 'number') {
        nowSeconds = lifetime;
        lifetime = undefined;
    }
    const { duration, buckets } = normalizeLifetime(lifetime);
    const now = Number.isFinite(nowSeconds) ? Math.floor(nowSeconds) : Math.floor(Date.now() / 1000);
    const currentBucket = Math.floor(now / duration);
    return ts < (currentBucket - (buckets - 1)) * duration;
};
exports.isTcTokenExpired = isTcTokenExpired;
// Whether a token may be deleted. Without the server lifetime, only what is too old in any case.
const canDeleteTcToken = (timestamp, lifetime, nowSeconds) => isTcTokenExpired(timestamp, lifetime ?? UNKNOWN_TC_TOKEN_LIFETIME, nowSeconds);
exports.canDeleteTcToken = canDeleteTcToken;
const shouldSendNewTcToken = (senderTimestamp, lifetime, nowSeconds) => {
    if (senderTimestamp === undefined || senderTimestamp === null)
        return true;
    const { duration } = normalizeLifetime(lifetime);
    const now = Number.isFinite(nowSeconds) ? Math.floor(nowSeconds) : Math.floor(Date.now() / 1000);
    return Math.floor(now / duration) > Math.floor(Number(senderTimestamp) / duration);
};
exports.shouldSendNewTcToken = shouldSendNewTcToken;
// Resolve JID to LID for tctoken storage (WA Web stores under LID, bare — no device suffix).
const resolveTcTokenJid = async (jid, getLIDForPN) => {
    if ((0, WABinary_1.isLidUser)(jid))
        return jid.replace(/:(\d+)@lid$/, '@lid');
    const lid = await getLIDForPN(jid).catch(() => null);
    return lid ? lid.replace(/:(\d+)@lid$/, '@lid') : jid;
};
exports.resolveTcTokenJid = resolveTcTokenJid;
// Read the unexpired trusted-contact token for a peer in its storage namespace.
const readTcToken = async (sock, jid, logger, options) => {
    try {
        const userJid = (0, WABinary_1.jidNormalizedUser)(jid);
        const keysArr = [userJid];
        if (!(0, WABinary_1.isLidUser)(userJid) && sock.signalRepository?.lidMapping?.getLIDForPN) {
            try {
                const lidMapping = sock.signalRepository.lidMapping;
                const storageJid = await resolveTcTokenJid(userJid, (pn) => lidMapping.getLIDForPN(pn, options));
                if (storageJid !== userJid)
                    keysArr.push(storageJid);
            }
            catch (_) { }
        }
        const map = await sock.authState.keys.get('tctoken', keysArr);
        for (const k of keysArr) {
            const entry = map?.[k];
            if (entry?.token?.length && !isTcTokenExpired(entry.timestamp, options?.lifetime ?? sock.serverProps?.tcTokenLifetime)) {
                return entry.token;
            }
        }
    }
    catch (err) {
        // A token-store failure must not prevent placing a call.
        logger?.debug({ err, jid }, 'failed to read tctoken');
    }
    return undefined;
};
exports.readTcToken = readTcToken;
// #3648: tokens of several people at once, checking both PN and LID storage keys like readTcToken.
const readTcTokens = async (sock, jids, logger) => {
    const tokens = new Map();
    await Promise.all(jids.map(async jid => {
        const token = await readTcToken(sock, jid, logger, { useUSync: false });
        if (token) tokens.set(jid, token);
    }));
    return tokens;
};
exports.readTcTokens = readTcTokens;
const participantNodesWithTcTokens = async (sock, jids, enabled, logger) => {
    const tokens = enabled ? await readTcTokens(sock, jids, logger) : undefined;
    return jids.map(jid => {
        const token = tokens?.get(jid);
        return { tag: 'participant', attrs: { jid }, ...(token ? { content: [{ tag: 'privacy', attrs: {}, content: token }] } : {}) };
    });
};
exports.participantNodesWithTcTokens = participantNodesWithTcTokens;
// Issue a trusted-contact token after a send if the peer is eligible and the token is due.
const issueTcTokenIfNeeded = async (sock, jid, logger, options = {}) => {
    try {
        if (!jid || !isRegularUser(jid))
            return false;
        const userJid = (0, WABinary_1.jidNormalizedUser)(jid);
        const me = sock?.user || sock?.authState?.creds?.me;
        const meJids = [me?.id, me?.lid].filter(Boolean).map((j) => (0, WABinary_1.jidNormalizedUser)(j));
        if (meJids.includes(userJid))
            return false;
        // WA Web addresses the token to the peer's LID (capture 2026-12-24);
        // cache-only mapping, never a network lookup just to issue.
        let storageJid = userJid;
        if (!(0, WABinary_1.isLidUser)(userJid) && sock?.signalRepository?.lidMapping?.getLIDForPN) {
            storageJid = await resolveTcTokenJid(userJid, (pn) => sock.signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false }));
        }
        if (meJids.includes(storageJid))
            return false;
        const now = Number.isFinite(options.nowSeconds) ? Math.floor(options.nowSeconds) : Math.floor(Date.now() / 1000);
        const issuedKey = `issued-${storageJid}`;
        const keys = sock?.authState?.keys;
        if (!options.force && keys?.get) {
            const map = await keys.get('tctoken', [issuedKey]).catch(() => null);
            const ts = Number(map?.[issuedKey]?.timestamp);
            // one issue per server period is what the token window needs;
            // re-issuing on every send is just noise on the wire
            if (ts > 0 && !shouldSendNewTcToken(ts, options.lifetime ?? sock?.serverProps?.tcTokenSentLifetime, now))
                return false;
        }
        if (typeof sock?.getPrivacyTokens === 'function') {
            await sock.getPrivacyTokens([storageJid]);
        }
        else if (typeof sock?.query === 'function') {
            await sock.query({
                tag: 'iq',
                attrs: { to: WABinary_1.S_WHATSAPP_NET, type: 'set', xmlns: 'privacy' },
                content: [{
                        tag: 'tokens',
                        attrs: {},
                        content: [{ tag: 'token', attrs: { jid: storageJid, t: String(now), type: 'trusted_contact' } }]
                    }]
            });
        }
        else {
            return false;
        }
        if (keys?.set) {
            await keys.set({ tctoken: { [issuedKey]: { timestamp: String(now) } } })
                .catch((err) => logger?.debug({ err, jid: storageJid }, 'failed to store tctoken issued marker'));
        }
        logger?.debug({ jid: storageJid }, 'issued trusted_contact token');
        return true;
    }
    catch (err) {
        // Issuing must never break a send or a call.
        logger?.debug({ err, jid }, 'failed to issue tctoken');
        return false;
    }
};
exports.issueTcTokenIfNeeded = issueTcTokenIfNeeded;
// Client-side fallback token when recipient hasn't issued a tctoken. Mirrors WA Web genCsTokenBody (upstream PR #2438).
const computeCsToken = (nctSalt, recipientLid) => new Uint8Array(crypto_1.createHmac('sha256', nctSalt).update(recipientLid, 'utf8').digest());
exports.computeCsToken = computeCsToken;
