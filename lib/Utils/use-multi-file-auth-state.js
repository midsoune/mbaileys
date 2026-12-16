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
const useMultiFileAuthState = async (folder) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const writeData = async (data, file) => {
        const filePath = path_1.join(folder, fixFileName(file))
        return withFileLock(filePath, async () => {
            // Atomic tmp+rename with fsync: writing in place truncated the
            // file first, so a crash mid-write corrupted creds/session
            // files. 0600 because these files hold private keys (they were
            // created 0644). The tmp name never ends in .json, so listIds
            // and the startup chmod sweep ignore leftovers.
            const tmpPath = `${filePath}.tmp-${process.pid}-${crypto_1.randomBytes(6).toString('hex')}`
            try {
                const handle = await promises_1.open(tmpPath, 'w', 0o600)
                try {
                    await handle.writeFile(JSON.stringify(data, generics_1.BufferJSON.replacer))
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
            } catch (error) {
                await promises_1.unlink(tmpPath).catch(() => {})
                throw error
            }
        })
    }
    const readData = async (file) => {
        const filePath = path_1.join(folder, fixFileName(file))
        let data
        try {
            data = await withFileLock(filePath, () => promises_1.readFile(filePath, { encoding: 'utf-8' }))
        } catch (error) {
            if (error?.code === 'ENOENT') {
                return null
            }
            throw error
        }
        try {
            return JSON.parse(data, generics_1.BufferJSON.reviver)
        } catch (error) {
            // Corrupt/truncated JSON must not look like "no data": that made
            // creds.json silently regenerate a brand-new identity (and
            // session files silently vanish). Fail loudly instead; a truly
            // fresh install has no file and takes the ENOENT path above.
            throw new Error(`Auth state file ${filePath} is corrupt (${error.message}); refusing to silently treat it as missing`, { cause: error })
        }
    }
    const removeData = async (file) => {
        const filePath = path_1.join(folder, fixFileName(file))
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
            if (entry.endsWith('.json')) {
                await promises_1.chmod(path_1.join(folder, entry), 0o600).catch(() => {})
            }
        }
    } catch {}
    // '\\' is a path separator on Windows, so it has to be escaped like '/'
    const fixFileName = (file) => {
        return file?.replace(/\//g, '__')?.replace(/\\/g, '__')?.replace(/:/g, '-')
    }
    /**
     * Reverse `fixFileName` for the only id spaces that actually use the two
     * mangled characters:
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
     * `fixFileName` is identity, so reversal is also identity.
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
        const prefix = `${fixFileName(type)}-`
        // A type whose name extends this one (`sender-key-memory` for
        // `sender-key`) shares the prefix; its files are not ours.
        const longerPrefixes = ['sender-key-memory'].filter(other => other !== type && other.startsWith(`${type}-`)).map(other => `${fixFileName(other)}-`)
        for (const filename of entries) {
            if (!filename.startsWith(prefix) || !filename.endsWith('.json')) {
                continue
            }
            if (longerPrefixes.some(p => filename.startsWith(p))) {
                continue
            }
            const encodedId = filename.slice(prefix.length, -'.json'.length)
            yield { id: decodeIdForType(type, encodedId), filename }
        }
    }
    const storedCreds = await readData('creds.json')
    if (storedCreds && (!storedCreds.noiseKey || !storedCreds.signedIdentityKey)) {
        throw new Error(`Auth state file ${path_1.join(folder, 'creds.json')} is corrupt (missing noiseKey/signedIdentityKey); refusing to silently generate a new identity over it`)
    }
    const creds = storedCreds || auth_utils_1.initAuthCreds()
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
                // clear all key files, keep creds.json (identity survives)
                clear: async () => {
                    const entries = await promises_1.readdir(folder)
                    await Promise.all(entries
                        .filter(name => name.endsWith('.json') && name !== 'creds.json')
                        .map(name => removeData(name)))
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
