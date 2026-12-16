"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const auth_utils_1 = require("./auth-utils")
const generics_1 = require("./generics")

/*
code from amiruldev readjusted by @irull2nd, don't delete WM!
*/
const useMongoFileAuthState = async (collection) => {
  // Values are stored serialized under a single field. The old format spread
  // the value into the document ({ ...value }), which corrupted every
  // non-object value: a lid-mapping string "123" became {0:'1',1:'2',2:'3'},
  // arrays became index-keyed objects and numbers/booleans became {}.
  // Serializing also keeps nested keys containing '.'/'$' (sender-key-memory
  // is keyed by JID) out of MongoDB field-name restrictions.
  const writeData = (data,id) => {
    const update = {
      $set: {
        __baileysSerializedValue: JSON.stringify(data, generics_1.BufferJSON.replacer),
      },
    }

    return collection.updateOne({_id: id},update, {upsert: true})
  }

  const readData = async (id) => {
    // Errors propagate: swallowing them made a Mongo outage look like a
    // fresh install, silently generating (and later saving) a new identity
    // over the real one.
    const doc = await collection.findOne({_id: id})
    if (!doc) {
      return null
    }
    if (typeof doc.__baileysSerializedValue === 'string') {
      return JSON.parse(doc.__baileysSerializedValue, generics_1.BufferJSON.reviver)
    }
    // Legacy document written by the old spread format: the value is the
    // document itself, minus _id. (Legacy string/array values were already
    // corrupted on write and cannot be recovered here.)
    const { _id, ...legacyValue } = doc
    return JSON.parse(JSON.stringify(legacyValue), generics_1.BufferJSON.reviver)
  }

  const removeData = async (id) => {
    // propagate: a silently failed delete resurrects the key on next read
    await collection.deleteOne({_id: id})
  }

  const storedCreds = await readData('creds')
  if (storedCreds && (!storedCreds.noiseKey || !storedCreds.signedIdentityKey)) {
    throw new Error('Stored MongoDB creds are corrupt (missing noiseKey/signedIdentityKey); refusing to silently generate a new identity over them')
  }
  const creds = storedCreds || auth_utils_1.initAuthCreds()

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
          const prefix = `${type}-`
          const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          // a longer type sharing the prefix (sender-key-memory for
          // sender-key) is not ours
          const longer = ['sender-key-memory']
            .filter(other => other !== type && other.startsWith(`${type}-`))
            .map(other => `${other}-`)
          const cursor = collection.find(
            { _id: { $regex: `^${escaped}` } },
            { projection: { _id: 1 } }
          )
          for await (const doc of cursor) {
            const docId = String(doc._id)
            if (longer.some(p => docId.startsWith(p))) {
              continue
            }
            yield docId.slice(prefix.length)
          }
        },
        // clear all key documents, keep creds (identity survives)
        clear: async () => {
          await collection.deleteMany({ _id: { $ne: 'creds' } })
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
