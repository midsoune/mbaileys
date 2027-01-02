"use strict"
Object.defineProperty(exports, "__esModule", { value: true })
exports.makeOfflineNodeProcessor = void 0
// Original #3493: the first nodes after a connect take much longer than later ones, so a turn of the event loop
// has a time limit too
const MAX_TURN_MS = 10
// Creates a processor for offline stanza nodes that:
// - Queues nodes for sequential processing
// - Yields to the event loop periodically to avoid blocking
// - Catches handler errors to prevent the processing loop from crashing
// deps: { isWsOpen, onUnexpectedError, yieldToEventLoop, onEmpty? } -- onEmpty is called when no node waits any more
function makeOfflineNodeProcessor(nodeProcessorMap, deps, batchSize = 10) {
    let nodes = []
    let isProcessing = false
    // Original #3618: goes up when a connection ends, so a handler that is
    // stuck doesn't hold up the nodes of the next one. The fork already
    // keeps same-chat order with this one arrival queue; what it lacked is
    // that the queue itself ends with its connection.
    let run = 0
    const enqueue = (type, node) => {
        nodes.push({ type, node })
        start()
    }
    // Handles the nodes that wait. Does nothing if that is going on already.
    const start = () => {
        if (isProcessing || !nodes.length) {
            return
        }
        isProcessing = true
        const ownRun = run
        const promise = async () => {
            let processedInBatch = 0
            let turnStartedAt = performance.now()
            try {
                while (ownRun === run && nodes.length && deps.isWsOpen()) {
                    const { type, node } = nodes.shift()
                    const nodeProcessor = nodeProcessorMap.get(type)
                    if (!nodeProcessor) {
                        deps.onUnexpectedError(new Error(`unknown offline node type: ${type}`), 'processing offline node')
                        continue
                    }
                    try {
                        await nodeProcessor(node)
                    }
                    catch (err) {
                        deps.onUnexpectedError(err, `processing offline ${type}`)
                    }
                    processedInBatch++
                    // Yield to event loop after processing a batch. This prevents blocking the event loop for too
                    // long when there are many offline nodes.
                    if (processedInBatch >= batchSize || performance.now() - turnStartedAt >= MAX_TURN_MS) {
                        processedInBatch = 0
                        await deps.yieldToEventLoop()
                        turnStartedAt = performance.now()
                    }
                }
            }
            finally {
                if (ownRun === run) isProcessing = false
            }
            if (ownRun === run && !nodes.length) deps.onEmpty?.()
        }
        promise().catch(error => deps.onUnexpectedError(error, 'processing offline nodes'))
    }
    // Forgets the nodes of a connection that ended, except those to keep. The server sends them again, as nothing
    // answered them. Returns how many were forgotten (fork addition, for the caller's backpressure count).
    const clear = (isKept) => {
        const before = nodes.length
        nodes = nodes.filter(({ node }) => isKept(node))
        // #3618: the handler still running belongs to the ended connection;
        // what was kept, and what arrives next, goes on without it. It must
        // not take nodes from the new run or report the queue empty.
        run++
        isProcessing = false
        const removed = before - nodes.length
        start()
        return removed
    }
    return {
        enqueue,
        start,
        clear,
        get isProcessing() {
            return isProcessing
        }
    }
}
exports.makeOfflineNodeProcessor = makeOfflineNodeProcessor
