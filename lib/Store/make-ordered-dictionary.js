"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

function makeOrderedDictionary(idGetter) {
    const array = []
    // null-prototype: ids come from the wire (message/contact ids), so an
    // id like '__proto__' must be an ordinary key, never a prototype write
    const dict = Object.create(null)
    const get = (id) => dict[id]
    const update = (item) => {
        const id = idGetter(item)
        const idx = array.findIndex(i => idGetter(i) === id)
        if (idx >= 0) {
            array[idx] = item
            dict[id] = item
            return true
        }
        return false
    }
    const upsert = (item, mode) => {
        const id = idGetter(item)
        if (get(id)) {
            update(item)
        }
        else {
            if (mode === 'append') {
                array.push(item)
            }
            else {
                array.splice(0, 0, item)
            }
            dict[id] = item
        }
    }
    const remove = (item) => {
        const id = idGetter(item)
        const idx = array.findIndex(i => idGetter(i) === id)
        if (idx >= 0) {
            array.splice(idx, 1)
            delete dict[id]
            return true
        }
        return false
    }
    return {
        array,
        get,
        upsert,
        update,
        remove,
        updateAssign: (id, update) => {
            const item = get(id)
            if (item) {
                // update fields come from the wire; never let them write
                // through __proto__/constructor/prototype
                for (const key of Object.keys(update || {})) {
                    if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
                        item[key] = update[key]
                    }
                }
                delete dict[id]
                dict[idGetter(item)] = item
                return true
            }
            return false
        },
        clear: () => {
            array.splice(0, array.length)
            for (const key of Object.keys(dict)) {
                delete dict[key]
            }
        },
        filter: (contain) => {
            let i = 0
            while (i < array.length) {
                if (!contain(array[i])) {
                    delete dict[idGetter(array[i])]
                    array.splice(i, 1)
                }
                else {
                    i += 1
                }
            }
        },
        toJSON: () => array,
        fromJSON: (newItems) => {
            // rebuild BOTH structures: the old version replaced the array
            // only, so get() kept answering from the pre-load dict (stale
            // hits for removed items, misses for everything just loaded)
            array.splice(0, array.length)
            for (const key of Object.keys(dict)) {
                delete dict[key]
            }
            for (const item of newItems || []) {
                const id = idGetter(item)
                if (id in dict) {
                    const idx = array.findIndex(i => idGetter(i) === id)
                    if (idx >= 0) {
                        array[idx] = item
                    }
                }
                else {
                    array.push(item)
                }
                dict[id] = item
            }
        }
    }
}

module.exports = {
  makeOrderedDictionary
}