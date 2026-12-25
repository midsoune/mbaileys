"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

/**
 * A map of what is going on right now (locks, waiters, pending writes).
 * It is often empty; then it lets go of its Map, so a long-lived process
 * does not keep every old hash table (and its keys) alive until a major
 * GC (#3412). Copy entries before iterating if they can change meanwhile.
 */
class LiveMap {
    #map
    get size() { return this.#map?.size ?? 0 }
    get(key) { return this.#map?.get(key) }
    has(key) { return !!this.#map?.has(key) }
    set(key, value) { (this.#map ??= new Map()).set(key, value); return this }
    delete(key) {
        const map = this.#map
        if (!map?.has(key)) return false
        if (map.size === 1) this.#map = undefined
        else map.delete(key)
        return true
    }
    clear() { this.#map = undefined }
    keys() { return this.#map?.keys() ?? [] }
    values() { return this.#map?.values() ?? [] }
    [Symbol.iterator]() { return (this.#map ?? [])[Symbol.iterator]() }
}

module.exports = { LiveMap }
