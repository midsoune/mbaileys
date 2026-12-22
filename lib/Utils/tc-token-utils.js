"use strict";
/**
 * Trusted-contact (tc) token helpers for calls.
 * Ported from upstream Baileys 7.2.0 (src/Utils/tc-token-utils.ts, PR #3039).
 * baileys-voip imports `readTcToken` / `issueTcTokenIfNeeded` from 'baileys'.
 *
 * - `readTcToken` is REAL: the fork already receives + stores tc-tokens
 *   (messages-recv.js persists `privacy_token` notifications into the
 *   `tctoken` key store) and attaches them to outgoing 1:1 messages
 *   (messages-send.js), so this reads the same store, trying the PN JID
 *   then the bare LID, and skips expired tokens (7-day buckets, upstream).
 * - `issueTcTokenIfNeeded` is a NO-OP here: issuing needs
 *   `sock.issuePrivacyTokens`, `keys.transactWith` and
 *   `serverProps.lidTrustedTokenIssueToLid` — none of which the fork
 *   implements. Calls work without issuing; only the token refresh after
 *   a send is skipped.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeCsToken = exports.readTcToken = exports.issueTcTokenIfNeeded = exports.isTcTokenExpired = exports.resolveTcTokenJid = exports.isRegularUser = exports.TC_TOKEN_INDEX_KEY = void 0;
const crypto_1 = require("crypto");
const WABinary_1 = require("../WABinary");
/** Sentinel key under `tctoken` store holding a JSON array of tracked storage JIDs. */
const TC_TOKEN_INDEX_KEY = '__index';
exports.TC_TOKEN_INDEX_KEY = TC_TOKEN_INDEX_KEY;
// Same phone-number pattern as WABinary's isJidBot, applied against the user
// part so the check is invariant to @c.us <-> @s.whatsapp.net normalization.
const BOT_PHONE_REGEX = /^1313555\d{4}$|^131655500\d{2}$/
const AI_HUB_LID_USER = '165332417282214'
/**
 * Mirrors WA Web's `Wid.isRegularUser()` (user and not PSA, Bot or AiHub). (#3296)
 * Works for both pre- and post-normalized JIDs (`@c.us` vs `@s.whatsapp.net`).
 */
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
const TC_TOKEN_BUCKET_DURATION = 604800; // 7 days
const TC_TOKEN_NUM_BUCKETS = 4; // ~28-day rolling window
const isTcTokenExpired = (timestamp) => {
    if (timestamp === null || timestamp === undefined)
        return true;
    const ts = typeof timestamp === 'string' ? parseInt(timestamp) : timestamp;
    if (isNaN(ts))
        return true;
    const now = Math.floor(Date.now() / 1000);
    const currentBucket = Math.floor(now / TC_TOKEN_BUCKET_DURATION);
    const cutoffBucket = currentBucket - (TC_TOKEN_NUM_BUCKETS - 1);
    const cutoffTimestamp = cutoffBucket * TC_TOKEN_BUCKET_DURATION;
    return ts < cutoffTimestamp;
};
exports.isTcTokenExpired = isTcTokenExpired;
/** Resolve JID to LID for tctoken storage (WA Web stores under LID, bare — no device suffix). */
const resolveTcTokenJid = async (jid, getLIDForPN) => {
    if ((0, WABinary_1.isLidUser)(jid))
        return jid.replace(/:(\d+)@lid$/, '@lid');
    const lid = await getLIDForPN(jid).catch(() => null);
    return lid ? lid.replace(/:(\d+)@lid$/, '@lid') : jid;
};
exports.resolveTcTokenJid = resolveTcTokenJid;
/** Read the unexpired trusted-contact token for a peer in its storage namespace. */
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
            if (entry?.token?.length && !isTcTokenExpired(entry.timestamp)) {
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
/** Issue a trusted-contact token after a send if the peer is eligible and the token is due. */
const issueTcTokenIfNeeded = async (sock, jid, logger) => {
    // No-op in this fork (see header): no issuePrivacyTokens / transactWith / serverProps.
    return;
};
exports.issueTcTokenIfNeeded = issueTcTokenIfNeeded;
/** Client-side fallback token when recipient hasn't issued a tctoken. Mirrors WA Web genCsTokenBody (upstream PR #2438). */
const computeCsToken = (nctSalt, recipientLid) => new Uint8Array(crypto_1.createHmac('sha256', nctSalt).update(recipientLid, 'utf8').digest());
exports.computeCsToken = computeCsToken;
