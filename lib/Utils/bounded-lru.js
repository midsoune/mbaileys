"use strict"

// Original #3479: bounded LRU caches that cost nothing while empty.

const { LRUCache } = require("lru-cache")

const countEntry = () => 1

/**
 * An LRU cache holding at most `maxEntries` entries. `maxSize` with a size of 1 per entry, not `max`:
 * `max` makes lru-cache preallocate its index arrays for the whole limit, so an empty cache with a
 * limit of 10,000 already takes a few hundred KB.
 */
const makeBoundedLRU = (maxEntries, options) =>
    new LRUCache({ ...options, maxSize: maxEntries, sizeCalculation: countEntry })

/**
 * A cache like that for a socket, made with its first entry. Even an empty one takes more than 1 KB, and a socket has
 * about 15 of which most stay empty.
 */
class OnDemandLRU {
    constructor(maxEntries, options) {
        this.maxEntries = maxEntries
        this.options = options
        this.cache = undefined
    }

    get size() {
        return this.cache?.size ?? 0
    }

    get(key) {
        return this.cache?.get(key)
    }

    peek(key) {
        return this.cache?.peek(key)
    }

    has(key) {
        return !!this.cache?.has(key)
    }

    set(key, value) {
        this.cache ??= makeBoundedLRU(this.maxEntries, this.options)
        this.cache.set(key, value)
    }

    delete(key) {
        return !!this.cache?.delete(key)
    }

    clear() {
        this.cache?.clear()
        this.cache = undefined
    }

    keys() {
        return this.cache?.keys() ?? []
    }

    // Fork adaptation: the retry manager hands group-status ids over to the next socket of the same
    // account (#3125), which needs the lru-cache dump/load pair the original wrapper does not expose.
    dump() {
        return this.cache?.dump() ?? []
    }

    load(entries) {
        if (!entries?.length) return
        this.cache ??= makeBoundedLRU(this.maxEntries, this.options)
        this.cache.load(entries)
    }
}

module.exports = { makeBoundedLRU, OnDemandLRU }
