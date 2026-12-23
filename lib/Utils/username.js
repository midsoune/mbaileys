"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.resolveMessageTarget = exports.isJidTarget = exports.isUsernameTarget = exports.validateUsername = exports.isValidUsername = exports.normalizeUsername = void 0;
exports.usernameOwner = exports.getMessageKeyUsernames = exports.createKnownUsernames = exports.KNOWN_USERNAMES_MAX = void 0;

const Username_1 = require("../Types/Username");
const { isHostedLidUser, isHostedPnUser, isLidUser, jidDecode, jidEncode, jidNormalizedUser } = require("../WABinary");

/**
 * Normalizes a WhatsApp username by stripping leading '@', trimming whitespace,
 * and converting to lower case.
 */
const normalizeUsername = (username) => {
    if (typeof username !== 'string') {
        throw new Username_1.UsernameInvalidError(String(username), 'Username must be a string');
    }
    let normalized = username.trim();
    if (normalized.startsWith('@')) {
        normalized = normalized.slice(1).trim();
    }
    return normalized.toLowerCase();
};
exports.normalizeUsername = normalizeUsername;

/**
 * Validates whether a username conforms to WhatsApp username rules:
 * - 3 to 30 characters
 * - Only lowercase alphanumeric, '.', and '_'
 * - Cannot start or end with '.' or '_'
 * - Cannot contain consecutive dots '..'
 * - Cannot be purely numeric
 */
const isValidUsername = (username) => {
    if (typeof username !== 'string') {
        return false;
    }
    let u = username.trim();
    if (u.startsWith('@')) {
        u = u.slice(1).trim();
    }
    u = u.toLowerCase();
    if (u.length < 3 || u.length > 30) {
        return false;
    }
    // Purely numeric is rejected (treated as phone number)
    if (/^\d+$/.test(u)) {
        return false;
    }
    // Must start and end with alphanumeric, middle can contain . and _
    if (!/^[a-z0-9][a-z0-9._]*[a-z0-9]$/.test(u)) {
        return false;
    }
    // No consecutive dots
    if (u.includes('..')) {
        return false;
    }
    return true;
};
exports.isValidUsername = isValidUsername;

/**
 * Validates and normalizes a username, throwing UsernameInvalidError if invalid.
 */
const validateUsername = (username) => {
    const normalized = (0, exports.normalizeUsername)(username);
    if (!normalized || normalized.length < 3) {
        throw new Username_1.UsernameInvalidError(username, 'Username must be at least 3 characters long');
    }
    if (normalized.length > 30) {
        throw new Username_1.UsernameInvalidError(username, 'Username cannot exceed 30 characters');
    }
    if (/^\d+$/.test(normalized)) {
        throw new Username_1.UsernameInvalidError(username, 'Username cannot be purely numeric');
    }
    if (normalized.includes('..')) {
        throw new Username_1.UsernameInvalidError(username, 'Username cannot contain consecutive dots');
    }
    if (!/^[a-z0-9][a-z0-9._]*[a-z0-9]$/.test(normalized)) {
        throw new Username_1.UsernameInvalidError(username, 'Username must start and end with letters or numbers and contain only letters, numbers, dots, and underscores');
    }
    return normalized;
};
exports.validateUsername = validateUsername;

/**
 * Returns true if the target represents an unambiguous username:
 * - An object with { type: 'username', username: string }
 * - A string starting with '@' (e.g. '@javed')
 */
const isUsernameTarget = (target) => {
    if (typeof target === 'object' && target !== null && 'type' in target) {
        return target.type === 'username' && typeof target.username === 'string';
    }
    if (typeof target === 'string') {
        const trimmed = target.trim();
        return trimmed.startsWith('@') && trimmed.length > 1;
    }
    return false;
};
exports.isUsernameTarget = isUsernameTarget;

/**
 * Returns true if the target represents a JID target.
 */
const isJidTarget = (target) => {
    if (typeof target === 'object' && target !== null && 'type' in target) {
        return target.type === 'jid' && typeof target.jid === 'string';
    }
    if (typeof target === 'string') {
        return target.trim().length > 0 && !target.trim().startsWith('@');
    }
    return false;
};
exports.isJidTarget = isJidTarget;

/**
 * Resolves a MessageTarget into a typed target descriptor.
 */
const resolveMessageTarget = (target) => {
    if (typeof target === 'object' && target !== null && 'type' in target) {
        if (target.type === 'username') {
            return {
                type: 'username',
                username: (0, exports.validateUsername)(target.username)
            };
        }
        if (target.type === 'jid' && typeof target.jid === 'string') {
            return {
                type: 'jid',
                jid: target.jid
            };
        }
    }
    if (typeof target === 'string') {
        if ((0, exports.isUsernameTarget)(target)) {
            return {
                type: 'username',
                username: (0, exports.validateUsername)(target)
            };
        }
        return {
            type: 'jid',
            jid: target
        };
    }
    throw new Username_1.UsernameInvalidError(String(target), 'Invalid message target');
};
exports.resolveMessageTarget = resolveMessageTarget;

// #3334 (partial): deleted-username learning. The memory of who has which
// username is capped; the oldest entry is evicted, never the whole map.
const KNOWN_USERNAMES_MAX = 5000;
exports.KNOWN_USERNAMES_MAX = KNOWN_USERNAMES_MAX;

/** hosted devices belong to the plain user, as message keys and WA Web have it */
const usernameOwner = (jid) => {
    const id = jidNormalizedUser(jid);
    if (!id) return id;
    if (isHostedLidUser(id)) return jidEncode(jidDecode(id).user, 'lid');
    if (isHostedPnUser(id)) return jidEncode(jidDecode(id).user, 's.whatsapp.net');
    return id;
};
exports.usernameOwner = usernameOwner;

const preferLid = (jid, alt) => (isLidUser(alt) || isHostedLidUser(alt) ? alt : jid);

/** usernames a message key carries, keyed by the LID when the key has one */
const getMessageKeyUsernames = (key) => {
    if (!key) return [];
    return [
        { id: preferLid(key.remoteJid, key.remoteJidAlt), username: key.remoteJidUsername },
        { id: preferLid(key.participant, key.participantAlt), username: key.participantUsername }
    ].filter((update) => !!update.id && !!update.username);
};
exports.getMessageKeyUsernames = getMessageKeyUsernames;

/**
 * Last username seen per user ('' once removed), so a username repeated on
 * every message is emitted once and a later removal is emitted once too.
 * `learn` returns the contacts to emit as `contacts.update`; `remember`
 * seeds from synced contacts without emitting and never replaces a newer
 * value WhatsApp already told us.
 */
const createKnownUsernames = ({ max = KNOWN_USERNAMES_MAX, shouldIgnoreJid } = {}) => {
    const known = new Map();
    const set = (id, username) => {
        known.delete(id);
        known.set(id, username);
        while (known.size > max) {
            known.delete(known.keys().next().value);
        }
    };
    const learn = (updates) => {
        const contacts = [];
        for (const update of updates || []) {
            if (!update?.id || update.username === undefined || update.username === '') continue;
            if (update.username !== null && typeof update.username !== 'string') continue;
            const id = usernameOwner(update.id);
            const username = update.username === null ? null : normalizeUsername(update.username);
            if (!id || shouldIgnoreJid?.(id) || known.get(id) === (username ?? '')) continue;
            set(id, username ?? '');
            contacts.push({ id, username });
        }
        return contacts;
    };
    const remember = (contacts) => {
        for (const contact of contacts || []) {
            if (typeof contact?.username !== 'string' || !contact.username) continue;
            const owner = usernameOwner(contact.lid || contact.id);
            // synced contacts can be old, so this never replaces what WhatsApp told us since
            if (owner && isLidUser(owner) && !known.has(owner)) {
                set(owner, normalizeUsername(contact.username));
            }
        }
    };
    const get = (jid) => {
        const id = usernameOwner(jid);
        if (!id || !known.has(id)) return undefined;
        const username = known.get(id);
        set(id, username);
        return username || undefined;
    };
    return { learn, remember, get, get size() { return known.size; } };
};
exports.createKnownUsernames = createKnownUsernames;
