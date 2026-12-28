"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const auth_encryption_1 = require("./auth-encryption")
const generics_1 = require("./generics")

/*
code from amiruldev readjusted by @irull2nd, don't delete WM!
*/
// Key categories this store writes (`${type}-${id}` documents). clear()
// is scoped to these prefixes (or to the namespace below) instead of
// deleting every document in the collection except creds, which wiped
// other tenants'/apps' documents sharing the collection.
const KNOWN_KEY_TYPES = [
  'session', 'pre-key', 'sender-key', 'sender-key-memory',
  'app-state-sync-key', 'app-state-sync-version', 'lid-mapping',
  'tctoken', 'message-secret', 'status-audience', 'retry-audience',
  'baileys-message-security', 'device-list', 'identity-key'
]
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Optional namespace (string or { namespace }): prefixes every document
// id with `${namespace}:`, so several auth states can share one
// collection and clear() only ever touches its own documents. Without
// a namespace the legacy unprefixed ids are used and clear() is scoped
// to the known key-type prefixes above.
const useMongoFileAuthState = async (collection, options) => {
  const namespace = typeof options === 'string' ? options : options?.namespace
  if (namespace !== undefined && (typeof namespace !== 'string' || !namespace)) {
    throw new Error('useMongoFileAuthState namespace must be a non-empty string')
  }
  const prefix = namespace ? `${namespace}:` : ''
  const encryptionKey = auth_encryption_1.resolveAuthEncryptionKey(typeof options === 'object' ? options : undefined)
  const docId = (id) => `${prefix}${id}`
  // Values are stored serialized under a single field. The old format spread
  // the value into the document ({ ...value }), which corrupted every
  // non-object value: a lid-mapping string "123" became {0:'1',1:'2',2:'3'},
  // arrays became index-keyed objects and numbers/booleans became {}.
  // Serializing also keeps nested keys containing '.'/'$' (sender-key-memory
  // is keyed by JID) out of MongoDB field-name restrictions.
  const writeData = (data,id) => {
    const update = {
      $set: {
        __baileysSerializedValue: JSON.stringify(
          encryptionKey ? auth_encryption_1.encryptAuthValue(data, docId(id), encryptionKey, generics_1.BufferJSON.replacer) : data,
          generics_1.BufferJSON.replacer),
      },
    }

    return collection.updateOne({_id: docId(id)},update, {upsert: true})
  }

  const readData = async (id, meta) => {
    // Errors propagate: swallowing them made a Mongo outage look like a
    // fresh install, silently generating (and later saving) a new identity
    // over the real one.
    const doc = await collection.findOne({_id: docId(id)})
    if (!doc) {
      return undefined
    }
    if (meta) meta.exists = true
    if (typeof doc.__baileysSerializedValue === 'string') {
      const parsed = JSON.parse(doc.__baileysSerializedValue, generics_1.BufferJSON.reviver)
      if (meta) meta.encrypted = auth_encryption_1.isEncryptedAuthValue(parsed)
      return auth_encryption_1.decryptAuthValue(parsed, docId(id), encryptionKey, generics_1.BufferJSON.reviver)
    }
    // Legacy document written by the old spread format: the value is the
    // document itself, minus _id. (Legacy string/array values were already
    // corrupted on write and cannot be recovered here.)
    const { _id, ...legacyValue } = doc
    return JSON.parse(JSON.stringify(legacyValue), generics_1.BufferJSON.reviver)
  }

  const removeData = async (id) => {
    // propagate: a silently failed delete resurrects the key on next read
    await collection.deleteOne({_id: docId(id)})
  }

  const credsMeta = {}
  const storedCreds = await readData('creds', credsMeta)
  const creds = credsMeta.exists
    ? auth_encryption_1.assertValidCreds(storedCreds, 'MongoDB auth collection')
    : auth_utils_1.initAuthCreds()
  if (encryptionKey && credsMeta.exists && !credsMeta.encrypted) {
    await writeData(creds, 'creds') // F3 migration
  }

   return{
    state:{
      creds,
      keys: {
        // get contract (all stores): missing ids are OMITTED,
        // never present-with-null
        get: async (type,ids)=> {
          const data = {}
          await Promise
          .all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}`)
              if (value === null || value === undefined) {
                return
              }
              if(type === "app-state-sync-key"){
                value = WAProto_1.proto.Message.AppStateSyncKeyData.fromObject(value)
              }
              data[id] = value
            })
          )
          return data
        },
        set: async (data) => {
          const tasks = []
          for (const category of Object.keys(data)){
            for (const id of Object.keys(data[category])){
              const value = data[category][id]
              const key = `${category}-${id}`
              // only null/undefined deletes; falsy values are values
              tasks.push(value === null || value === undefined ? removeData(key) : writeData(value,key))
            }
          }
          await Promise.all(tasks)
        },
        // enumeration (message-secret cleanup drives off this; mongo
        // was the one store that hid it, so cleanup silently skipped
        // everything not in memory)
        listIds: async function* (type) {
          const typePrefix = `${prefix}${type}-`
          const escaped = escapeRegExp(typePrefix)
          // a longer type sharing the prefix (sender-key-memory for
          // sender-key) is not ours
          const longer = ['sender-key-memory']
            .filter(other => other !== type && other.startsWith(`${type}-`))
            .map(other => `${prefix}${other}-`)
          const cursor = collection.find(
            { _id: { $regex: `^${escaped}` } },
            { projection: { _id: 1 } }
          )
          for await (const doc of cursor) {
            const id = String(doc._id)
            if (longer.some(p => id.startsWith(p))) {
              continue
            }
            yield id.slice(typePrefix.length)
          }
        },
        // clear this auth state's key documents only, keep creds
        // (identity survives) and never touch other documents
        clear: async () => {
          if (prefix) {
            // Prefix `a:` also matches tenant `a:b`'s documents
            // (`a:b:creds`, `a:b:session-...`), so a regex deleteMany
            // wiped that tenant too. Fetch candidate ids and filter
            // client-side: ours are `creds` (kept) or a known
            // `${type}-${id}`; anything whose remainder contains a
            // further namespace separator before a known type belongs
            // to a sub-namespace tenant.
            const cursor = collection.find(
              { _id: { $regex: `^${escapeRegExp(prefix)}` } },
              { projection: { _id: 1 } }
            )
            const own = []
            for await (const doc of cursor) {
              const rest = String(doc._id).slice(prefix.length)
              if (rest === 'creds') continue
              if (KNOWN_KEY_TYPES.some(type => rest.startsWith(`${type}-`)) || !rest.includes(':')) {
                own.push(doc._id)
              }
            }
            if (own.length) {
              await collection.deleteMany({ _id: { $in: own } })
            }
          } else {
            await collection.deleteMany({
              $or: KNOWN_KEY_TYPES.map(type => ({
                _id: { $regex: `^${escapeRegExp(`${type}-`)}` }
              }))
            })
          }
        },
      },
    },
    saveCreds: () => {
      return writeData(creds, "creds")
    }
  }
}

// assign onto exports (not module.exports = {...}) so the exports object
// identity stays stable for circular requires that captured it early
exports.useMongoFileAuthState = useMongoFileAuthState
