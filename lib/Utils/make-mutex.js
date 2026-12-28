"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { LiveMap } = require("./live-map")

// F10: queues are bounded; past the cap the caller gets a rejection
// (backpressure) instead of unbounded memory growth behind a stuck task.
const MAX_MUTEX_PENDING = 10000
const makeMutex = (maxPending = MAX_MUTEX_PENDING) => {
    let task = Promise.resolve()
    let taskTimeout
    let pending = 0
    return {
        mutex(code) {
            if (pending >= maxPending) {
                return Promise.reject(new Error('mutex queue is full'))
            }
            pending++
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
                    pending--
                    clearTimeout(taskTimeout)
                }
            })()
            // we replace the existing task, appending the new piece of execution to it
            // so the next task will have to wait for this one to finish
            return task
        },
    }
}

const makeKeyedMutex = (maxKeys = MAX_MUTEX_PENDING) => {
    const map = new LiveMap()
    return {
        mutex(key, task) {
            let entry = map.get(key)
            if (!entry && map.size >= maxKeys) {
                return Promise.reject(new Error('keyed mutex queue is full'))
            }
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