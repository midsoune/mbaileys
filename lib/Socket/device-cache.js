"use strict"

// Original #3462: resolving the devices that need no USync query, without building a string per device.

const node_cache_1 = require("@cacheable/node-cache")
const NodeCache = node_cache_1.default || node_cache_1
const { isJidBot, isJidMetaAI, jidDecode, jidEncode, jidNormalizedUser } = require("../WABinary")

const cacheServer = (server) =>
    server === "hosted.lid" ? "lid" : server === "hosted" || server === "c.us" ? "s.whatsapp.net" : server

// Hosted devices share their account's roster. A phone number and a LID
// with the same digits belong to separate namespaces.
const deviceCacheKey = ({ user, server }) => jidEncode(user, cacheServer(server))

/** The same as `deviceCacheKey(device) === key`, without a new string for each device of a large group */
const hasCacheKey = (device, key) => {
    const user = String(device.user || "")
    const server = String(cacheServer(device.server))
    const { length } = user
    return (
        key.length === length + 1 + server.length && key[length] === "@" && key.startsWith(user) && key.endsWith(server)
    )
}

const matchesDeviceRoster = (key, devices) =>
    Array.isArray(devices) && devices.every(device => device && hasCacheKey(device, key))

/** A plain phone number or LID is its own cache key */
const plainUser = /^\d+@(?:lid|s\.whatsapp\.net)$/

/**
 * Finds the devices that need no query: explicit devices and bots first, then the cached rosters.
 *
 * Fork adaptations: devices carry `wireJid` (the fork's name for the wire JID), bots keep the fork's
 * wider check (`isJidBot`, addressed as given, not normalized), and `isOwnDevice` drops this device
 * from a cached roster (PR #3203 guard) without touching explicit devices.
 *
 * @returns the devices, and the users to ask WhatsApp about
 */
const resolveCachedDevices = async (jids, useCache, cache, logger, isOwnDevice) => {
    const deviceResults = []
    const users = []
    const keys = []
    for (const jid of jids) {
        if (plainUser.test(jid)) {
            users.push(jid)
            keys.push(jid)
            continue
        }

        const decoded = jidDecode(jid)
        if (!decoded?.user) continue
        const { user, device } = decoded
        // Meta AI / bot JIDs have no USync device list: they are a
        // single virtual device 0 (whatsmeow/xhclintohn pattern).
        if (isJidBot(jid) || isJidMetaAI(jid)) {
            deviceResults.push({ user, device: device || 0, wireJid: jid })
        } else if (device !== undefined && device >= 0) {
            deviceResults.push({ user, device, wireJid: jid })
        } else {
            users.push(jidNormalizedUser(jid))
            keys.push(deviceCacheKey(decoded))
        }
    }

    if (!useCache || !users.length) return { deviceResults, toFetch: users }

    const toFetch = []
    // NodeCache answers at once, and its own mget only collects what get returns
    const isSync = cache instanceof NodeCache && cache.mget === NodeCache.prototype.mget
    const rosters = cache.mget && !isSync ? ((await cache.mget(keys)) ?? {}) : undefined
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        const devices = rosters ? rosters[key] : isSync ? cache.get(key) : await cache.get(key)
        if (!devices || !matchesDeviceRoster(key, devices)) {
            toFetch.push(users[i])
            continue
        }

        for (const device of devices) {
            if (isOwnDevice?.(device)) continue
            // the JID of a phone is the key itself
            const isKey = !device.device && cacheServer(device.server) === device.server
            deviceResults.push({ ...device, wireJid: isKey ? key : jidEncode(device.user, device.server, device.device) })
        }

        if (logger.level === "trace") logger.trace({ key }, "using cache for devices")
    }

    return { deviceResults, toFetch }
}

// #3675: device queries not answered yet; an answer can be older than a change we hear of,
// so lists that changed meanwhile are not cached from it
const makeDeviceLookups = () => {
    const pending = new Set()
    return {
        start: (users) => {
            const lookup = {
                keys: users.map(jid => (plainUser.test(jid) ? jid : deviceCacheKey(jidDecode(jid)))),
                changed: new Set()
            }
            pending.add(lookup)
            return { changed: lookup.changed, end: () => pending.delete(lookup) }
        },
        markChanged: (keys) => {
            if (!pending.size) return
            for (const key of keys) for (const { changed } of pending) changed.add(key)
        },
        keys: () => [...pending].flatMap(({ keys }) => keys)
    }
}

module.exports = { cacheServer, deviceCacheKey, matchesDeviceRoster, resolveCachedDevices, makeDeviceLookups }
