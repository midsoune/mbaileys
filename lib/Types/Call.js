"use strict"
// Call stanza handler types (upstream PR #3039, ported for baileys-voip).

Object.defineProperty(exports, "__esModule", { value: true })

// What a CallStanzaHandler decided about acknowledging a `<call>` stanza.


// Sees every `<call>` stanza Baileys processes, before Baileys parses it, and may take over its ack. Register one with
// `sock.setCallStanzaHandler(handler)`.
