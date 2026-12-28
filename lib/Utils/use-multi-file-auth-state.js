"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const async_mutex_1 = __importDefault(require("async-mutex"))
const promises_1 = require("fs/promises")
const path_1 = require("path")
const crypto_1 = require("crypto")
const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const auth_encryption_1 = require("./auth-encryption")
const generics_1 = require("./generics")
// We need to lock files due to the fact that we are using async functions to read and write files
// https://github.com/WhiskeySockets/Baileys/issues/794
// https://github.com/nodejs/node/issues/26338
// Mutex per file path, refcounted: the old Map kept one entry per file
// ever touched (every session/sender-key/message-secret id), unbounded
// for the life of the process. Entries drop when the last user finishes.
const fileLocks = new Map()

const withFileLock = async (path, fn) => {
	let entry = fileLocks.get(path)
	if (!entry) {
		entry = { mutex: new async_mutex_1.Mutex(), users: 0 }
		fileLocks.set(path, entry)
	}
	entry.users += 1
	try {
		return await entry.mutex.runExclusive(fn)
	} finally {
		entry.users -= 1
		if (entry.users === 0 && fileLocks.get(path) === entry) {
			fileLocks.delete(path)
		}
	}
}

/**
 * stores the full authentication state in a single folder.
 * Far more efficient than singlefileauthstate
 *
 * Again, I wouldn't endorse this for any production level use other than perhaps a bot.
 * Would recommend writing an auth state for use with a proper SQL or No-SQL DB
 * */
const useMultiFileAuthState = async (folder, options) => {
    // F3: optional AES-256-GCM at-rest encryption (see auth-encryption.js)
    const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(options)
    // Key categories this store writes (`${type}-${id}.json` files).
    // clear() and the chmod sweep are scoped to these names instead of
    // every .json in the folder, which deleted unrelated files when
    // the auth folder was shared.
    const KNOWN_KEY_TYPES = [
        'session', 'pre-key', 'sender-key', 'sender-key-memory',
        'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
        'tctoken', 'message-secret', 'status-audience', 'retry-audience',
        'baileys-message-security', 'device-list', 'identity-key'
    ]
    const isOwnAuthFile = (name) => name === 'creds.json' ||
        (name.endsWith('.json') && KNOWN_KEY_TYPES.some(type =>
            name.startsWith(`${type}-`) && name.length > type.length + 1 + '.json'.length))
    // Collision-proof filename encoding: '%' is escaped first, then the
    // path separators / ':' / Windows-illegal and control characters.
    // The old scheme (/ and \ -> '__', ':' -> '-') mapped distinct ids
    // to the same file (a/b vs a__b, a:b vs a-b), so one key silently
    // overwrote another. Legacy-named files are still read (and removed
    // on write/delete) so existing auth folders keep working.
    const encodeFileName = (file) => file
        ?.replace(/%/g, '%25')
        .replace(/\//g, '%2F')
        .replace(/\\/g, '%5C')
        .replace(/:/g, '%3A')
        .replace(/[<>"|?*\u0000-\u001f]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
    const legacyFixFileName = (file) => file?.replace(/\//g, '__')?.replace(/\\/g, '__')?.replace(/:/g, '-')
    const decodeEncodedId = (encodedId) =>
        encodedId.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    // A filename counts as new-encoded only if decoding and re-encoding
    // round-trips with uppercase escapes; legacy ids that merely
    // contain '%xx' text (message-secret ids carry lowercase escapes)
    // keep their legacy decoding.
    const isNewEncodedId = (encodedId) =>
        /%[0-9A-F]{2}/.test(encodedId) && encodeFileName(decodeEncodedId(encodedId)) === encodedId
    // The legacy name space overlaps the new one: the legacy file for
    // id 'a/b' (session-a__b.json) is also the live new file for id
    // 'a__b'. Reading/deleting it as a legacy copy could return or
    // destroy another key's value, so legacy fallback/migration only
    // applies where the legacy name cannot be a live new file for the
    // id spaces that actually contain mangled characters:
    // sender-key ids always contain '::' (new name has %3A%3A, legacy
    // has '--'), app-state-sync-key ids are base64 (never '_', legacy
    // '/' became '__'), message-secret ids carry lowercase %xx escapes
    // (the new encoder only emits uppercase, and escapes '%' itself).
    const isUnambiguousLegacyName = (file, legacyName) =>
        legacyName !== encodeFileName(file) && (
            (file.startsWith('sender-key-') && legacyName.includes('--')) ||
            (file.startsWith('app-state-sync-key-') && legacyName.includes('__')) ||
            /%(?![0-9A-F]{2})/.test(legacyName) ||
            /%[0-9A-F]*[a-f]/.test(legacyName)
        )
    const writeData = async (data, file) => {
        const filePath = path_1.join(folder, encodeFileName(file))
        return withFileLock(filePath, async () => {
            // Atomic tmp+rename with fsync: writing in place truncated the
            // file first, so a crash mid-write corrupted creds/session
            // files. 0600 because these files hold private keys (they were
            // created 0644). The tmp name never ends in .json, so listIds
            // and the startup chmod sweep ignore leftovers.
            const tmpPath = `${filePath}.tmp-${process.pid}-${crypto_1.randomBytes(6).toString('hex')}`
            try {
                // 'wx': never follow a pre-planted symlink at the tmp path
                const handle = await promises_1.open(tmpPath, 'wx', 0o600)
                try {
                    await handle.writeFile(JSON.stringify(
                        encryptionKey ? auth_encryption_1.encryptAuthValue(data, file, encryptionKey, generics_1.BufferJSON.replacer) : data,
                        generics_1.BufferJSON.replacer))
                    await handle.sync()
                } finally {
                    await handle.close()
                }
                await promises_1.rename(tmpPath, filePath)
                // best effort: make the rename itself durable
                try {
                    const dirHandle = await promises_1.open(folder, 'r')
                    try { await dirHandle.sync() } finally { await dirHandle.close() }
                } catch {}
                // migrate: drop the legacy-named copy so a stale value
                // cannot resurrect if the new file is later deleted
                // (only where that name cannot be another id's live file)
                const legacyName = legacyFixFileName(file)
                if (isUnambiguousLegacyName(file, legacyName)) {
                    await promises_1.unlink(path_1.join(folder, legacyName)).catch(() => {})
                }
            } catch (error) {
                await promises_1.unlink(tmpPath).catch(() => {})
                throw error
            }
        })
    }
    const readData = async (file, meta) => {
        const filePath = path_1.join(folder, encodeFileName(file))
        let data
        try {
            data = await withFileLock(filePath, () => promises_1.readFile(filePath, { encoding: 'utf-8' }))
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                throw error
            }
            // legacy-named file from before the encoding change
            const legacyName = legacyFixFileName(file)
            if (!isUnambiguousLegacyName(file, legacyName)) {
                return undefined
            }
            const legacyPath = path_1.join(folder, legacyName)
            try {
                data = await withFileLock(legacyPath, () => promises_1.readFile(legacyPath, { encoding: 'utf-8' }))
            } catch (legacyError) {
                if (legacyError?.code === 'ENOENT') {
                    return undefined
                }
                throw legacyError
            }
        }
        let parsed
        try {
            parsed = JSON.parse(data, generics_1.BufferJSON.reviver)
        } catch (error) {
            // Corrupt/truncated JSON must not look like "no data": that made
            // creds.json silently regenerate a brand-new identity (and
            // session files silently vanish). Fail loudly instead; a truly
            // fresh install has no file and takes the ENOENT path above.
            throw new Error(`Auth state file ${filePath} is corrupt (${error.message}); refusing to silently treat it as missing`, { cause: error })
        }
        if (meta) {
            meta.exists = true
            meta.encrypted = auth_encryption_1.isEncryptedAuthValue(parsed)
        }
        return auth_encryption_1.decryptAuthValue(parsed, file, encryptionKey, generics_1.BufferJSON.reviver)
    }
    const removeData = async (file) => {
        // remove the current name, plus the legacy name where it
        // cannot be another id's live file (leaving an unambiguous
        // legacy copy would resurrect the key on next read)
        const legacyName = legacyFixFileName(file)
        const names = isUnambiguousLegacyName(file, legacyName)
            ? [encodeFileName(file), legacyName]
            : [encodeFileName(file)]
        for (const name of names) {
            const filePath = path_1.join(folder, name)
            await withFileLock(filePath, async () => {
                try {
                    await promises_1.unlink(filePath)
                } catch (error) {
                    if (error?.code !== 'ENOENT') {
                        // a silently failed delete resurrects the key on next read
                        throw error
                    }
                }
            })
        }
    }
    const folderInfo = await promises_1.stat(folder).catch(() => { })
    if (folderInfo) {
        if (!folderInfo.isDirectory()) {
            throw new Error(`found something that is not a directory at ${folder}, either delete it or specify a different location`)
        }
    }
    else {
        await promises_1.mkdir(folder, { recursive: true, mode: 0o700 })
    }
    // The folder holds private keys: tighten permissions on the folder and
    // on files written by older versions (0644). Best effort (no-op where
    // chmod is unsupported, e.g. Windows).
    await promises_1.chmod(folder, 0o700).catch(() => {})
    try {
        for (const entry of await promises_1.readdir(folder)) {
            if (isOwnAuthFile(entry)) {
                // lstat first: chmod follows symlinks, so a planted link
                // named like an auth file would chmod its target instead
                const info = await promises_1.lstat(path_1.join(folder, entry)).catch(() => null)
                if (info?.isFile()) {
                    await promises_1.chmod(path_1.join(folder, entry), 0o600).catch(() => {})
                }
            }
        }
    } catch {}
    /**
     * Reverse the LEGACY filename mangling for the only id spaces that
     * actually use the two mangled characters (new-encoded names are
     * percent-decoded instead, see isNewEncodedId):
     *
     *   - `sender-key`: ids are `SenderKeyName.toString()` →
     *     `${groupId}::${signalAddr}`. `groupId` is `${creator}-${timestamp}@g.us`
     *     (one literal `-`), `signalAddr` is `{user}[_{domain}].{device}`
     *     (no `-`, at most one `_`). Therefore `--` in a filename is
     *     unambiguously the mangled `::` separator, and single `-` is
     *     original. Replace `--` with `::`.
     *   - `app-state-sync-key`: ids are standard base64 of the binary key id
     *     (alphabet `A-Za-z0-9+/=`). `_` is not in that alphabet, so `__`
     *     in a filename is unambiguously the mangled `/`. Replace `__`
     *     with `/`.
     *
     * Every other type's ids are either purely numeric (`pre-key`), bare JIDs
     * without device suffixes (`tctoken`, `lid-mapping`, `device-list`,
     * `app-state-sync-version`), signal-protocol-addresses without any
     * mangled characters (`session`, `identity-key`), or escaped so they never
     * contain them (`message-secret`, see `getMessageSecretKeyId`). For those
     * the legacy mangling is identity, so reversal is also identity.
     *
     * The `tctoken` exception: its sentinel id `__index` contains a literal
     * `__` that must NOT be decoded to `/index`. Per-type dispatch keeps
     * that intact.
     */
    const decodeIdForType = (type, encodedId) => {
        if (type === 'sender-key') {
            return encodedId.replace(/--/g, '::')
        }
        if (type === 'app-state-sync-key') {
            return encodedId.replace(/__/g, '/')
        }
        return encodedId
    }
    /**
     * Iterate every file in the folder that belongs to `type`. Yields the
     * decoded id (the same logical id callers passed to `get`/`set` originally)
     * via `decodeIdForType`, plus the on-disk filename for read access.
     */
    const iterateType = async function* (type) {
        const entries = await promises_1.readdir(folder)
        const prefix = `${type}-`
        // A type whose name extends this one (`sender-key-memory` for
        // `sender-key`) shares the prefix; its files are not ours.
        const longerPrefixes = ['sender-key-memory'].filter(other => other !== type && other.startsWith(`${type}-`)).map(other => `${other}-`)
        const byId = new Map()
        for (const filename of entries) {
            if (!filename.startsWith(prefix) || !filename.endsWith('.json')) {
                continue
            }
            if (longerPrefixes.some(p => filename.startsWith(p))) {
                continue
            }
            const encodedId = filename.slice(prefix.length, -'.json'.length)
            const id = isNewEncodedId(encodedId)
                ? decodeEncodedId(encodedId)
                : decodeIdForType(type, encodedId)
            // the same id may exist under both names during migration;
            // the new-encoded file is the live one
            const existing = byId.get(id)
            if (!existing || (isNewEncodedId(encodedId) && !existing.isNew)) {
                byId.set(id, { id, filename, isNew: isNewEncodedId(encodedId) })
            }
        }
        for (const { id, filename } of byId.values()) {
            yield { id, filename }
        }
    }
    const credsMeta = {}
    const storedCreds = await readData('creds.json', credsMeta)
    // F16: present-but-null/primitive creds are corruption, not absence
    const creds = credsMeta.exists
        ? auth_encryption_1.assertValidCreds(storedCreds, path_1.join(folder, 'creds.json'))
        : auth_utils_1.initAuthCreds()
    if (encryptionKey && credsMeta.exists && !credsMeta.encrypted) {
        // F3 migration: rewrite plaintext creds encrypted right away;
        // key records migrate on their next write
        await writeData(creds, 'creds.json')
    }
    return {
        state: {
            creds,
            keys: {
                // get contract (all stores): missing ids are OMITTED,
                // never present-with-null
                get: async (type, ids) => {
                    const data = {}
                    await Promise.all(ids.map(async (id) => {
                        let value = await readData(`${type}-${id}.json`)
                        if (value === null || value === undefined) {
                            return
                        }
                        if (type === 'app-state-sync-key') {
                            value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
                        }
                        data[id] = value
                    }))
                    return data
                },
                set: async (data) => {
                    const tasks = []
                    for (const category in data) {
                        for (const id in data[category]) {
                            const value = data[category][id]
                            const file = `${category}-${id}.json`
                            // only null/undefined deletes; falsy values
                            // (0, '', false) are values, not deletions
                            tasks.push(value === null || value === undefined ? removeData(file) : writeData(value, file))
                        }
                    }
                    await Promise.all(tasks)
                },
                listIds: async function* (type) {
                    for await (const entry of iterateType(type)) {
                        yield entry.id
                    }
                },
                // clear this store's key files only (known type
                // prefixes), keep creds.json (identity survives) and
                // never delete unrelated .json files sharing the folder.
                // Unlink by filename directly: removeData(name) would
                // re-encode the already-encoded name.
                clear: async () => {
                    const entries = await promises_1.readdir(folder)
                    await Promise.all(entries
                        .filter(name => name !== 'creds.json' && isOwnAuthFile(name))
                        .map(async (name) => {
                            const filePath = path_1.join(folder, name)
                            await withFileLock(filePath, async () => {
                                try {
                                    await promises_1.unlink(filePath)
                                } catch (error) {
                                    if (error?.code !== 'ENOENT') {
                                        throw error
                                    }
                                }
                            })
                        }))
                }
            }
        },
        saveCreds: async () => {
            return writeData(creds, 'creds.json')
        }
    }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.useMultiFileAuthState = useMultiFileAuthState
