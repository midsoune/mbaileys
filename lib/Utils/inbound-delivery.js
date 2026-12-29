"use strict"
// #3591 equivalent: a replacement socket with the same creds waits (max 60s)
// for the previous socket's in-flight message delivery, preserving order.
const MAX_USED_MESSAGE_WAIT_MS = 60000
const receivers = new WeakMap()
const registerReceiver = (creds, receiver) => {
  if (!creds || typeof creds !== 'object') return () => {}
  let group = receivers.get(creds)
  if (!group) { group = new Set(); receivers.set(creds, group) }
  group.add(receiver)
  return () => { group.delete(receiver); if (!group.size) receivers.delete(creds) }
}
const waitForDelivery = (creds, own, connect, timeoutMs = MAX_USED_MESSAGE_WAIT_MS) => {
  const group = creds && typeof creds === 'object' ? receivers.get(creds) : undefined
  if (!group) return undefined
  const waiting = new Set([...group].filter(r => r !== own && r.hasPending()))
  if (!waiting.size) return undefined
  let timer
  const cancel = () => { clearTimeout(timer); for (const r of waiting) r.waiters?.delete(done); waiting.clear() }
  const resume = () => { cancel(); connect() }
  const done = (r) => { if (waiting.delete(r) && !waiting.size) resume() }
  timer = setTimeout(resume, timeoutMs); timer.unref?.()
  for (const r of waiting) { r.waiters ??= new Set(); r.waiters.add(done) }
  return cancel
}
const notifyDelivered = (receiver) => {
  if (!receiver.waiters?.size || receiver.hasPending()) return
  const waiters = [...receiver.waiters]; receiver.waiters.clear()
  for (const done of waiters) done(receiver)
}
module.exports = { MAX_USED_MESSAGE_WAIT_MS, registerReceiver, waitForDelivery, notifyDelivered }
