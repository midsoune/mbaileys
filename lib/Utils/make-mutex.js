"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { LiveMap } = require("./live-map")

const makeMutex = () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let task = Promise.resolve()
    let taskTimeout
    return {
        mutex(code) {
            task = (async () => {
                // wait for the previous task to complete
                // if there is an error, we swallow so as to not block the queue
                try {
                    await task
                }
                catch (_a) { }
                try {
                    // execute the current task
                    const result = await code()
                    return result
                }
                finally {
                    clearTimeout(taskTimeout)
                }
            })()
            // we replace the existing task, appending the new piece of execution to it
            // so the next task will have to wait for this one to finish
            return task
        },
    }
}

const makeKeyedMutex = () => {
    const map = new LiveMap()
    return {
        mutex(key, task) {
            let entry = map.get(key)
            if (!entry) {
                entry = { mutex: makeMutex(), pending: 0 }
                map.set(key, entry)
            }
            entry.pending++
            const result = entry.mutex.mutex(task)
            // drop the key once its queue empties, else every chat/call id
            // ever seen leaks an entry for the life of the socket (#3116)
            const done = () => {
                entry.pending--
                if (entry.pending === 0 && map.get(key) === entry) {
                    map.delete(key)
                }
            }
            result.then(done, done)
            return result
        }
    }
}

module.exports = {
  makeMutex, 
  makeKeyedMutex
}