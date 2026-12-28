"use strict"

var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod }
}

Object.defineProperty(exports, "__esModule", { value: true })

const WAProto_1 = require("../../WAProto")
const Defaults_1 = require("../Defaults")
const LabelAssociation_1 = require("../Types/LabelAssociation")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const Store_1 = require("./make-ordered-dictionary")
const object_repository_1 = require("./object-repository")

const waChatKey = (pin) => ({
    key: (c) => (pin ? (c.pinned ? '1' : '0') : '') + (c.archived ? '0' : '1') + (c.conversationTimestamp ? c.conversationTimestamp.toString(16).padStart(8, '0') : '') + c.id,
    compare: (k1, k2) => k2.localeCompare(k1)
})

const waMessageID = (m) => m.key.id || ''

const waLabelAssociationKey = {
    key: (la) => (la.type === LabelAssociation_1.LabelAssociationType.Chat ? la.chatId + la.labelId : la.chatId + la.messageId + la.labelId),
    compare: (k1, k2) => k2.localeCompare(k1)
}

const makeMessagesDictionary = () => Store_1.makeOrderedDictionary(waMessageID)

// Ids and update fields below come from the wire. Null-prototype dicts
// make an id like '__proto__' an ordinary key instead of a prototype
// write (contacts['__proto__'] used to Object.assign onto
// Object.prototype itself), and safeAssign refuses to copy
// __proto__/constructor/prototype fields out of remote objects.
const nullDict = () => Object.create(null)
const safeAssign = (target, source) => {
    for (const key of Object.keys(source || {})) {
        if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
            target[key] = source[key]
        }
    }
    return target
}

const makeInMemoryStore = (config) => {
    const socket = config.socket
    const chatKey = config.chatKey || waChatKey(true)
    const labelAssociationKey = config.labelAssociationKey || waLabelAssociationKey
    const logger = config.logger || Defaults_1.DEFAULT_CONNECTION_CONFIG.logger.child({ stream: 'in-mem-store' })
    const KeyedDB = require('@adiwajshing/keyed-db').default
    const chats = new KeyedDB(chatKey, c => c.id)
    const messages = nullDict()
    const contacts = nullDict()
    const groupMetadata = nullDict()
    const presences = nullDict()
    const state = { connection: 'close' }
    const labels = new object_repository_1.ObjectRepository()
    const labelAssociations = new KeyedDB(labelAssociationKey, labelAssociationKey.key)
    const lidMappings = nullDict()
    const assertMessageList = (jid) => {
        if (!messages[jid]) {
            messages[jid] = makeMessagesDictionary()
        }
        return messages[jid]
    }
    const contactsUpsert = (newContacts) => {
        const oldContacts = new Set(Object.keys(contacts))
        for (const contact of newContacts) {
            oldContacts.delete(contact.id)
            contacts[contact.id] = safeAssign(contacts[contact.id] || {}, contact)
        }
        return oldContacts
    }
    const labelsUpsert = (newLabels) => {
        for (const label of newLabels) {
            labels.upsertById(label.id, label)
        }
    }
    /**
     * binds to a BaileysEventEmitter.
     * It listens to all events and constructs a state that you can query accurate data from.
     * Eg. can use the store to fetch chats, contacts, messages etc.
     * @param ev typically the event emitter from the socket connection
     */
    const bind = (ev) => {
        ev.on('connection.update', update => {
            Object.assign(state, update)
        })
        ev.on('messaging-history.set', ({ chats: newChats, contacts: newContacts, messages: newMessages, isLatest, syncType }) => {
            if (syncType === WAProto_1.proto.HistorySync.HistorySyncType.ON_DEMAND) {
                return // FOR NOW,
                //TODO: HANDLE
            }
            if (isLatest) {
                chats.clear()
                for (const id in messages) {
                    delete messages[id]
                }
            }
            const chatsAdded = chats.insertIfAbsent(...newChats).length
            logger.debug({ chatsAdded }, 'synced chats')
            const oldContacts = contactsUpsert(newContacts)
            if (isLatest) {
                for (const jid of oldContacts) {
                    delete contacts[jid]
                }
            }
            logger.debug({ deletedContacts: isLatest ? oldContacts.size : 0, newContacts }, 'synced contacts')
            for (const msg of newMessages) {
                const jid = WABinary_1.jidNormalizedUser(msg.key.remoteJid)
                const list = assertMessageList(jid)
                list.upsert(msg, 'prepend')
            }
            logger.debug({ messages: newMessages.length }, 'synced messages')
        })
        ev.on('contacts.upsert', contacts => {
            contactsUpsert(contacts)
        })
        ev.on('contacts.update', async (updates) => {
            for (const update of updates) {
                if (contacts[update.id]) {
                    safeAssign(contacts[update.id], update)
                }
                else {
                    logger.debug({ update }, 'got update for non-existant contact')
                }
            }
        })
        ev.on('chats.upsert', newChats => {
            chats.upsert(...newChats)
        })
        ev.on('chats.update', updates => {
            for (let update of updates) {
                const result = chats.update(update.id, chat => {
                    if (update.unreadCount > 0) {
                        update = { ...update }
                        update.unreadCount = (chat.unreadCount || 0) + update.unreadCount
                    }
                    safeAssign(chat, update)
                })
                if (!result) {
                    logger.debug({ update }, 'got update for non-existant chat')
                }
            }
        })
        ev.on('labels.edit', (label) => {
            if (label.deleted) {
                return labels.deleteById(label.id)
            }
            // WhatsApp can store only up to 20 labels
            if (labels.count() < 20) {
                return labels.upsertById(label.id, label)
            }
            logger.error('Labels count exceed')
        })
        ev.on('labels.association', ({ type, association }) => {
            switch (type) {
                case 'add':
                    labelAssociations.upsert(association)
                    break
                case 'remove':
                    labelAssociations.delete(association)
                    break
                default:
                    logger.error(`unknown operation type [${type}]`)
            }
        })
        ev.on('presence.update', ({ id, presences: update }) => {
            presences[id] = presences[id] || nullDict()
            safeAssign(presences[id], update)
        })
        ev.on('chats.delete', deletions => {
            for (const item of deletions) {
                if (chats.get(item)) {
                    chats.deleteById(item)
                }
            }
        })
        ev.on('messages.upsert', ({ messages: newMessages, type }) => {
            switch (type) {
                case 'append':
                case 'notify':
                    for (const msg of newMessages) {
                        const jid = WABinary_1.jidNormalizedUser(msg.key.remoteJid)
                        const list = assertMessageList(jid)
                        list.upsert(msg, 'append')
                        if (type === 'notify' && !chats.get(jid)) {
                            ev.emit('chats.upsert', [
                                {
                                    id: jid,
                                    conversationTimestamp: Utils_1.toNumber(msg.messageTimestamp),
                                    unreadCount: 1
                                }
                            ])
                        }
                    }
                    break
            }
        })
        ev.on('messages.update', updates => {
            for (const { update, key } of updates) {
                const list = assertMessageList(WABinary_1.jidNormalizedUser(key.remoteJid))
                if (update?.status) {
                    const listStatus = list.get(key.id)?.status
                    if (listStatus && update?.status <= listStatus) {
                        logger.debug({ update, storedStatus: listStatus }, 'status stored newer then update')
                        delete update.status
                        logger.debug({ update }, 'new update object')
                    }
                }
                const result = list.updateAssign(key.id, update)
                if (!result) {
                    logger.debug({ update }, 'got update for non-existent message')
                }
            }
        })
        ev.on('messages.delete', item => {
            if ('all' in item) {
                const list = messages[WABinary_1.jidNormalizedUser(item.jid)]
                list?.clear()
            }
            else {
                const jid = item.keys[0]
                    ? WABinary_1.jidNormalizedUser(item.keys[0].remoteJid)
                    : undefined
                const list = jid ? messages[jid] : undefined
                if (list) {
                    const idSet = new Set(item.keys.map(k => k.id))
                    list.filter(m => !idSet.has(m.key.id))
                }
            }
        })
        // Handle groups.upsert (new in latest Baileys)
        ev.on('groups.upsert', (newGroups) => {
            for (const group of newGroups) {
                groupMetadata[group.id] = group
                logger.debug({ id: group.id }, 'group metadata upserted')
            }
        })
        ev.on('groups.update', updates => {
            for (const update of updates) {
                const id = update.id
                if (groupMetadata[id]) {
                    safeAssign(groupMetadata[id], update)
                }
                else {
                    logger.debug({ update }, 'got update for non-existant group metadata')
                }
            }
        })
        // Updated: participants are now GroupParticipant[] objects (with .id, .isAdmin, etc.)
        // instead of string[] in the latest Baileys
        ev.on('group-participants.update', ({ id, participants, action }) => {
            const metadata = groupMetadata[id]
            if (metadata) {
                switch (action) {
                    case 'add':
                        metadata.participants.push(
                            ...participants.map(p => {
                                if (typeof p === 'string') {
                                    return { id: p, admin: null }
                                }
                                return {
                                    id: p.id || p.phoneNumber || p,
                                    phoneNumber: p.phoneNumber,
                                    lid: p.lid,
                                    admin: p.admin || null,
                                    notify: p.notify
                                }
                            })
                        )
                        break
                    case 'demote':
                    case 'promote':
                        for (const participant of metadata.participants) {
                            const participantIds = participants.map(p => typeof p === 'string' ? p : (p.id || p.phoneNumber))
                            if (participantIds.includes(participant.id)) {
                                participant.admin = action === 'promote' ? 'admin' : null
                            }
                        }
                        break
                    case 'remove':
                        const removeIds = participants.map(p => typeof p === 'string' ? p : (p.id || p.phoneNumber))
                        metadata.participants = metadata.participants.filter(
                            p => !removeIds.includes(p.id)
                        )
                        break
                }
            }
        })
        ev.on('lid-mapping.update', ({ lid, pn }) => {
            lidMappings[lid] = pn
            lidMappings[pn] = lid
            logger.debug({ lid, pn }, 'lid mapping updated in store')
        })
        ev.on('message-receipt.update', updates => {
            for (const { key, receipt } of updates) {
                const obj = messages[WABinary_1.jidNormalizedUser(key.remoteJid)]
                const msg = obj?.get(key.id)
                if (msg) {
                    Utils_1.updateMessageWithReceipt(msg, receipt)
                }
            }
        })
        ev.on('messages.reaction', (reactions) => {
            for (const { key, reaction } of reactions) {
                const obj = messages[WABinary_1.jidNormalizedUser(key.remoteJid)]
                const msg = obj?.get(key.id)
                if (msg) {
                    Utils_1.updateMessageWithReaction(msg, reaction)
                }
            }
        })
    }
    const toJSON = () => ({
        chats,
        contacts,
        messages,
        labels,
        labelAssociations,
        lidMappings
    })
    const fromJSON = (json) => {
        chats.upsert(...json.chats)
        labelAssociations.upsert(...json.labelAssociations || [])
        contactsUpsert(Object.values(json.contacts))
        labelsUpsert(Object.values(json.labels || {}))
        for (const jid in json.messages) {
            const list = assertMessageList(WABinary_1.jidNormalizedUser(jid))
            for (const msg of json.messages[jid]) {
                list.upsert(WAProto_1.proto.WebMessageInfo.fromObject(msg), 'append')
            }
        }
    }
    return {
        chats,
        contacts,
        messages,
        groupMetadata,
        state,
        presences,
        labels,
        labelAssociations,
        bind,
        /** loads messages from the store, if not found -- uses the legacy connection */
        loadMessages: async (jid, count, cursor) => {
            const normalizedJid = WABinary_1.jidNormalizedUser(jid)
            if (!normalizedJid) {
                return []
            }
            const list = assertMessageList(normalizedJid)
            const mode = !cursor || 'before' in cursor ? 'before' : 'after'
            const cursorKey = !!cursor ? ('before' in cursor ? cursor.before : cursor.after) : undefined
            const cursorValue = cursorKey ? list.get(cursorKey.id) : undefined
            let messages
            if (list && mode === 'before' && (!cursorKey || cursorValue)) {
                if (cursorValue) {
                    const msgIdx = list.array.findIndex(m => m.key.id === cursorKey?.id)
                    messages = list.array.slice(0, msgIdx)
                }
                else {
                    messages = list.array
                }
                const diff = count - messages.length
                if (diff < 0) {
                    messages = messages.slice(-count) // get the last X messages
                }
            }
            else {
                messages = []
            }
            return messages
        },
        /**
         * Get all available labels for profile
         *
         * Keep in mind that the list is formed from predefined tags and tags
         * that were "caught" during their editing.
         */
        getLabels: () => {
            return labels
        },
        /**
         * Get labels for chat
         *
         * @returns Label IDs
         **/
        getChatLabels: (chatId) => {
            return labelAssociations.filter((la) => la.chatId === chatId).all()
        },
        /**
         * Get labels for message
         *
         * @returns Label IDs
         **/
        getMessageLabels: (messageId) => {
            const associations = labelAssociations
                .filter((la) => la.messageId === messageId)
                .all()
            return associations.map(({ labelId }) => labelId)
        },
        loadMessage: async (jid, id) => messages[WABinary_1.jidNormalizedUser(jid)]?.get(id),
        mostRecentMessage: async (jid) => {
            const message = messages[WABinary_1.jidNormalizedUser(jid)]?.array.slice(-1)[0]
            return message
        },
        fetchImageUrl: async (jid, sock) => {
            const contact = contacts[jid]
            if (!contact) {
                return sock?.profilePictureUrl(jid)
            }
            if (typeof contact.imgUrl === 'undefined') {
                contact.imgUrl = await sock?.profilePictureUrl(jid)
            }
            return contact.imgUrl
        },
        fetchGroupMetadata: async (jid, sock) => {
            if (!groupMetadata[jid]) {
                const metadata = await sock?.groupMetadata(jid)
                if (metadata) {
                    groupMetadata[jid] = metadata
                }
            }
            return groupMetadata[jid]
        },
        // fetchBroadcastListInfo: async(jid: string, sock: WASocket | undefined) => {
        // 	if(!groupMetadata[jid]) {
        // 		const metadata = await sock?.getBroadcastListInfo(jid)
        // 		if(metadata) {
        // 			groupMetadata[jid] = metadata
        // 		}
        // 	}
        // 	return groupMetadata[jid]
        // },
        fetchMessageReceipts: async ({ remoteJid, id }) => {
            const list = messages[WABinary_1.jidNormalizedUser(remoteJid)]
            const msg = list?.get(id)
            return msg?.userReceipt
        },
        /**
         * Get a message from the store for retry/poll decryption purposes
         * This can be used as the `getMessage` option in makeWASocket
         */
        getMessage: async (key) => {
            const jid = WABinary_1.jidNormalizedUser(key.remoteJid)
            const msg = messages[jid]?.get(key.id)
            return msg?.message || undefined
        },
        getAllMessages: () => messages,
        toJSON,
        fromJSON,
        writeToFile: (path) => {
            // require fs here so that in case "fs" is not available -- the app does not crash
            // F22: chats/messages are private -- atomic tmp+rename at
            // 0600 with fsync, and never through a planted symlink
            // (was: in-place write at umask permissions, truncating
            // the only copy before the new content landed)
            const fs = require('fs')
            const pathModule = require('path')
            const { randomBytes } = require('crypto')
            try {
                if (fs.lstatSync(path).isSymbolicLink()) {
                    throw new Error(`Refusing to write store through symlink ${path}`)
                }
            } catch (err) {
                if (err?.code !== 'ENOENT') throw err
            }
            const tmpPath = pathModule.join(
                pathModule.dirname(pathModule.resolve(path)),
                `.store-${process.pid}-${randomBytes(8).toString('hex')}.tmp`)
            try {
                const fd = fs.openSync(tmpPath, 'wx', 0o600)
                try {
                    fs.writeSync(fd, JSON.stringify(toJSON()))
                    fs.fsyncSync(fd)
                } finally {
                    fs.closeSync(fd)
                }
                fs.renameSync(tmpPath, path)
            } catch (err) {
                try { fs.unlinkSync(tmpPath) } catch {}
                throw err
            }
        },
        readFromFile: (path) => {
            // require fs here so that in case "fs" is not available -- the app does not crash
            const { readFileSync, existsSync } = require('fs')
            if (existsSync(path)) {
                logger.debug({ path }, 'reading from file')
                const jsonStr = readFileSync(path, { encoding: 'utf-8' })
                const json = JSON.parse(jsonStr)
                fromJSON(json)
            }
        }
    }
}

module.exports = {
    waChatKey,
    waMessageID,
    waLabelAssociationKey,
    makeInMemoryStore
}