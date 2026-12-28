'use strict'

// lib/ is the source of truth (see CONTRIBUTING.md): hand-written CommonJS,
// no TypeScript build step. First export wins on a name clash, matching the
// old compiled __exportStar behaviour; test/exports.test.js fails on clashes
// between barrels so a clash is a deliberate, reviewed choice.
// __exportStar shape is deliberate: cjs-module-lexer follows it, so ESM
// named imports (import { generateWAMessageContent } from 'baileys') work.
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};

__exportStar(require('./Chat'), exports)
__exportStar(require('./State'), exports)
__exportStar(require('./MexUpdates'), exports)
__exportStar(require('./Message'), exports)
__exportStar(require('./Newsletter'), exports)
__exportStar(require('./LabelAssociation'), exports)
__exportStar(require('./RichType'), exports)
__exportStar(require('./Username'), exports)

// DisconnectReason contract (F28, documented in README "Upstream
// differences"): connectionClosed is 428 (temporary close, reconnect with
// the same auth), connectionLost/timedOut 408, unavailableService 503,
// restartRequired 515, loggedOut 401 (delete auth, pair again).
exports.DisconnectReason = {
    connectionClosed: 428,
    connectionLost: 408,
    connectionReplaced: 440,
    timedOut: 408,
    loggedOut: 401,
    badSession: 500,
    restartRequired: 515,
    multideviceMismatch: 411,
    forbidden: 403,
    unavailableService: 503
}
