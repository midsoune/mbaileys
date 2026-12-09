"use strict"
// Call stanza handler types (upstream PR #3039, ported for baileys-voip).
// This file is type-only upstream; in this CJS fork the contract is kept as
// documentation. The runtime hook lives in lib/Socket/messages-recv.js.

Object.defineProperty(exports, "__esModule", { value: true })

/**
 * What a CallStanzaHandler decided about acknowledging a `<call>` stanza.
 * - 'baileys': Baileys sends its usual generic `<ack>` once it has processed the stanza.
 * - 'handled': the handler sends its own (typed) ack, so Baileys sends none.
 * @typedef {'baileys' | 'handled'} CallStanzaAck
 */

/**
 * @typedef {{ ack: CallStanzaAck }} CallStanzaDecision
 */

/**
 * Sees every `<call>` stanza Baileys processes, before Baileys parses it, and
 * may take over its ack. Register one with `sock.setCallStanzaHandler(handler)`.
 *
 * The handler is called synchronously, in the order stanzas arrive (live and
 * offline), before Baileys starts its own processing. Baileys does not wait
 * for it: it still parses the stanza and emits its `call` event as before.
 * Before acking, Baileys waits for the returned promise:
 * - `{ ack: 'handled' }`: Baileys sends no ack for the stanza; the handler must send one.
 * - `{ ack: 'baileys' }`, `undefined`, a throw or a rejection: Baileys sends its
 *   generic ack, as it does without a handler.
 *
 * The returned promise must settle, since the server holds back later stanzas
 * until the ack. Stanzas from JIDs that `shouldIgnoreJid` drops are acked
 * without reaching the handler.
 *
 * @typedef {(node: object) => CallStanzaDecision | undefined | void | Promise<CallStanzaDecision | undefined | void>} CallStanzaHandler
 */
