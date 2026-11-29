# Baileys fork audit — 2026-11-29

**Scope:** `baileys-new/` (7.4.7, cleaned: lodash / qrcode-terminal / mathjax-full / sharp removed, `B.tar.gz` excluded), consumer `fullbot/`.
**Method:** read-only, static review (no `node_modules` in either tree, so nothing was executed). Areas 1, 2, 5 ran `node --check` OK on reviewed files; areas 3–4 could not run it (execution-risk notice) — `lib/Call/*.mjs` still needs a syntax run.
**Nothing was applied.** Findings only.

## Applied 2026-11-29 ~08:25 UTC — items 1–3

Applied in the `baileys-new/` working copy only (nothing deployed, nothing pushed to GitHub):

1. `lib/Socket/messages-send.js:2390-2406,2442-2443` — `sendEquation` now reads the `equation` parameter instead of the undefined bare `renderLatexToPng`. The namespaced `message_composer_1.renderLatexToPng` (:2416) and the error string were left untouched.
2. `lib/Utils/messages.js:811-813` — solid-colour theme now sends `backgroundLightArgb`/`backgroundDarkArgb` as numbers via the existing `hexToArgb` helper (proto `ChatSolidColorWallpaper` fields 1–2, verified against `WAProto.proto:3982-3988`); the now-unused local `toColorString` helper was removed.
3. `lib/Utils/mathjax.js:12-22,118-123` — the 6 `mathjax-full` requires in `getMathJax()` and the `sharp` require in `renderLatexToPng()` are now guarded with try/catch throwing a clear "optional dependency, npm install …" error.

Verification: `node --check` OK on all 3 files; live guard test (no `node_modules`) prints the two clear errors instead of `MODULE_NOT_FOUND`; `grep` confirms no bare `renderLatexToPng` remains in `messages-send.js` and no `toColorString` remains in `messages.js`. Originals backed up at `/tmp/baileys-fix123-backup/` (md5-verified real copies; note `/tmp` is ephemeral — the tree is also recoverable from `~/workspace/user/files/baileys_1_oyjo.rar` / `mbaileys_0_ry35.rar`).

Still open: live confirmation (call `sendEquation` once, send a solid theme, send a LaTeX message) needs the container; items 4–10 and the `lib/Call/` decision still await the user's choice.

## Blockers: none

All 23 bot imports defined + exported; all 10 sock helpers present; proto fields match the `.proto` file; lodash fully gone; all 10 declared deps used; Builders correct; `lib/index.js` has no broken exports.

## Likely bugs (act first)

1. **`lib/Socket/messages-send.js:2388-2443` — `sendEquation` throws on every call.**
   Signature takes `equation`, body never uses it; reads bare `renderLatexToPng`, never defined/imported in the file (only `message_composer_1.renderLatexToPng` at :2416 exists). `sock.sendEquation(jid, 'E=mc^2')` → `ReferenceError: renderLatexToPng is not defined`. Fix: use the `equation` parameter. Confirm: call it once after fixing.
2. **`lib/Utils/messages.js:813-824` — solid-colour themes send no colours.**
   Code builds `solid = { colorLight, colorDark, ... }` and calls `ChatSolidColorWallpaper.fromObject(solid)`, but the proto fields are `backgroundLightArgb`/`backgroundDarkArgb` (fixed32 numbers, proto:3982-3988). `fromObject` silently drops the unknown keys. `generateWAMessageContent({chatTheme:{solidColor:{color:'#112233'}}})` → theme arrives with null background ARGBs. (Note: the doodle keys in the same block ARE correct: `doodleLightArgb`/`doodleDarkArgb`.) Fix: pass `backgroundLightArgb`/`backgroundDarkArgb` as numbers via the existing `hexToArgb` helper (:795-803). Confirm: send a solid theme, inspect received theme/encoded bytes.
3. **`lib/Utils/mathjax.js:12-17,113` — LaTeX path throws `MODULE_NOT_FOUND` after clean install.**
   `getMathJax()` requires `mathjax-full` ×6 unguarded; `renderLatexToPng()` requires `sharp` unguarded at its first line. Reachable: `message-composer.js:7-10,929` → `messages-send.js:2416` on any message containing LaTeX. Fix: restore `mathjax-full` + `sharp` as optional peerDependencies, or guard both requires. Confirm: fresh install + send a LaTeX message.
4. **`lib/Socket/chats.js:1175-1178` — button-response `message.text` is now the button ID, not the display text.**
   `selectedDisplayText` appears nowhere in the text chain (only quoted-text at :1284); native-flow replies also overwrite text with `params.id` (:1184-1191). Breaks any handler matching on labels (e.g. tap "نعم" id `btn_yes` → text is `"btn_yes"`). Caveat: the bot's own flows *require* this (kora-ikora.js:55-63, ma-tilmidtice.js:36-58 encode commands in IDs); only one display-text-only button found (`Mid-Plugins/_____TEST_other.js:918`, no ID). Fix: restore `selectedDisplayText` ahead of `selectedButtonId`, or confirm the bot matches on IDs. Confirm: tap a button whose id ≠ label, log `m.text`.
5. **`lib/Utils/auth-utils.js:298-318` — failed Signal transaction commits are silently dropped.**
   `commitTransaction()` retries 10×, then returns normally with no throw; `cleanupTransactionState()` (:322-330) wipes the cache. Disk-write failure mid-decrypt → ratchet advance / pre-key deletion lost while the caller believes it succeeded → session desync, decrypt failures, worst case re-pairing. Fix: re-throw after retries exhausted. Confirm: make auth dir read-only mid-session, send a message, check `creds.json`/session files.
6. **`lib/Store/make-in-memory-store.js:75-100,165-183,203-216,280-297,382-385,415-426` — messages keyed under inconsistent JIDs (raw vs normalized).**
   `messages.upsert`/`getMessage` normalize (:170, :425), but `messaging-history.set` (:92-97), `messages.delete`, `message-receipt.update`, `messages.reaction`, `loadMessage`, `mostRecentMessage`, `fetchMessageReceipts` use raw JIDs. A history-synced `123@c.us` is missed by a `123@s.whatsapp.net` lookup → poll/retry decryption can't find quoted messages; receipts/reactions silently dropped. Fix: normalize at every lookup/store site. (Note: bot's own `_store.js` doesn't use this store, so it hits the fork, not the running bot.)
7. **`lib/Signal/lid-mapping.js:36` — one bad pair aborts a whole LID-mapping batch.**
   Inside the `for` loop, `if (!lidDecoded || !pnDecoded) return` (not `continue`) exits `storeLIDPNMappings` entirely, dropping all remaining pairs. Fix: `continue`. Confirm: call with `[{valid},{invalid},{valid}]`, check the third is stored.
8. **`fullbot/Midsoune.js:293` + `handler.js:405,412` — `messages.delete` anti-delete path silently dead.**
   Fork emits `{keys: [...]}` (`lib/Utils/chat-utils.js:691-692`); bot binds it directly and `msgDelete(key, ...)` reads `key.remoteJid/id/fromMe` — all `undefined` on the `{keys}` object → early return, no repost. Partially masked: the revoke-stub path via `handler.js:349` still works. Likely pre-existing (upstream emits `{keys}` too). Fix: unwrap in the binding (`({keys}) => keys.forEach(...)`) or in `msgDelete`. Confirm: enable antidelete, delete a message, check for repost.
9. **`lib/Socket/messages-send.js:2072-2098` — `getName()` returns raw JIDs instead of saved names.**
   Default `store = config.store || sock.store`, but bot passes no `store:` in `connectionOptions` (Midsoune.js:64-88), reconnect passes `historyCache: store` (not `store`), `sock.store` is never assigned, `_store.js:507` `bind(conn)` never sets `conn.store`. Every lookup misses → `_menu.js:9`, `maker-canvas.js:8` show bare numbers. Also sync (shim was async) and throws `TypeError` on empty/non-string JID. Fix: pass `store` in `connectionOptions` or restore the db-backed shim.
10. **`lib/Call/index.mjs:228`, `relay-transport.mjs:537` — `@roamhq/wrtc` missing from `package.json`.**
    Latent only (Call is dead code, item 25); `index.mjs:228` throws a clear install error, but `:537` `#loadWrtc` is unguarded — unhandled rejection possible if ever loaded. Fix: delete `lib/Call/` or add as optional peer.

## Suspicious (needs a live test to confirm)

11. **`lib/Utils/messages.js:787-839` — multiple wallpaper keys in one `ChatThemeSetting` violate the `oneof`.**
    Nothing stops both `solidColor` and `stockImage` being set; protobufjs encodes every non-null member, decoder keeps the last. Helpers in `group-wallpaper.js` set exactly one, so only direct `generateWAMessageContent` callers are exposed. Fix: validate at most one wallpaper key.
12. **`lib/Utils/messages.js:1058,1060-1061` — `pin.time` used as both timestamp and duration-seconds.**
    `senderTimestampMs` (correct) and `messageAddOnDurationInSecs` (wrong unit unless caller passes a duration). If a caller passes a real timestamp as `time`, pin duration becomes enormous. Likely intended default is 604800 (7 days). Confirm: check what callers pass.
13. **`lib/Socket/messages-send.js:1575` — `sendGroupHistory` recipient check is form-sensitive.**
    `metadata.historyReceivers.includes(targetJid)` is strict string equality; PN-form receivers vs LID-form target (or vice versa) → `Boom 400 'must explicitly include the target'`. Confirm: live test with a LID-addressed group whose bundle lists PN receivers.
14. **`lib/Socket/messages-send.js:1603-1612` — `sendGroupHistory` device fallback may encrypt to a bare JID.**
    If USync returns no devices for the target, raw `targetJid` (no `:device`) is pushed into `targetDeviceJids` and passed to `assertSessions` + `createParticipantNodes`. Participant side correctly throws `Boom 400` when empty; target side silently proceeds. Confirm: live test sending history to a user with no USync devices.
15. **`lib/Socket/chats.js:1515-1539` — `toggleGroupHistory` IQ shape plausible but unproven.**
    Mutation sent as `type: 'get'`, hardcoded `query_id: '24688994337458819'` (breaks if WA rotates it), no validation of the IQ response — returns `query(...)` raw. Confirm: live test toggling all→admins, check the mode in official WA.
16. **`lib/Socket/messages-send.js:2064-2075` — `getName`/`parseMention` now throw instead of falling back.**
    `parseMention(nonString)` → `TypeError`; `getName(undefined/'')` → `TypeError`. Classic versions returned `[]`/the JID. Confirm: grep the bot for calls with possibly-undefined args.
17. **`lib/Utils/auth-utils.js:471-492` — transaction mutex released before work; shared cache, no isolation.**
    Mutex acquired only to bump a counter, released (:480) before `work()` runs; `transactionCache`/`mutations` are single shared objects. A failed transaction's partial mutations can be committed by another transaction's `executeTransactionWork` (:335-340). Fix: hold the mutex through work+commit, or per-transaction cache.
18. **`lib/Store/make-cache-manager-store.js:20-27,43-49` — creds TTL is probably ~17.5 h, not 2 years; `clearState` may wipe all sessions.**
    `ttl = 63115200` passed to `databaseConn.set(...)`; cache-manager v5 interprets numeric TTL in **milliseconds** → 63,115,200 ms ≈ 17.5 h. `clearState` calls `store.keys(sessionKey + '*')` — if v5 ignores the pattern, it returns all keys and deletes every session. Empty `catch {}` hides both. Latent for the bot (it never uses `makeCacheManagerAuthState`), live foot-gun for anyone who wires it up. Fix: TTL `63115200000` ms or `{ttl}` per installed API; filter keys client-side.
19. **`lib/WABinary/jid-utils.js:33-35` — `areJidsSameUser` is namespace-blind (LID vs PN).**
    Compares only `user`, ignoring `server`: `123@s.whatsapp.net` == `123@lid`. A LID numerically equal to the bot's phone number is misclassified as the bot itself (bot use: `lib/__handler.js:214` for `m.quoted.fromMe`). Fix: also compare `server` when both are user JIDs.
20. **`lib/Store/make-in-memory-store.js:305-318` — `fromJSON` drops persisted LID mappings and crashes on partial JSON.**
    `toJSON()` includes `lidMappings` (:305) but `fromJSON()` never restores it — a file round-trip silently loses runtime-learned mappings. Also unguarded `chats.upsert(...json.chats)` / `Object.values(json.contacts)` throw `TypeError` if keys absent (other fields are guarded).
21. **`lib/Store/make-in-memory-store.js:230-270` — `group-participants.update` can duplicate, throw, or silently miss LID-only participants.**
    `add` pushes with no dedupe and no guard that `metadata.participants` exists (→ `TypeError`); promote/demote/remove resolve identity as `p.id || p.phoneNumber` — a participant carrying only `.lid` never matches, admin change silently ignored. Fix: guard + dedupe + `p.id || p.phoneNumber || p.lid`.
22. **`lib/Signal/libsignal.js:205-280` — `migrateSession` over-counts and deletes the PN session with no rollback.**
    Returns `{migrated: opsToMigrate.length}` even when `fromSession` has no open session; deletes the PN session after copying without verifying the copy deserializes — a bad copy loses the working session. Fix: count only sessions actually copied; verify `SessionRecord.deserialize` before deleting the source.
23. **`lib/Signal/libsignal.js:54-60,107,113-124,293-298` — Signal layer swallows errors / throws raw `TypeError`s.**
    `jidToSignalProtocolAddress` destructures `jidDecode(jid)` with no null check (malformed JID → raw `TypeError`, uncaught in `decryptMessage`); `loadSession` catches *all* errors incl. corrupt-session deserialize and returns `null` (corrupt treated as "no session" → fresh negotiation); `decryptMessage` with unknown `type` returns `undefined` silently.
24. **`lib/Socket/messages-send.js:2112-2123` — `sendAlbum` signature changed; caption is lost.**
    Fork `sendAlbum(jid, album, options)` sends one real album via `prepareAlbumMessageContent`; shim was `sendAlbum(jid, medias, caption, delayMs)` one-by-one with caption on the first. Sole caller `Mid-Plugins/AllQuran2.js:56` still calls the shim form — caption (`*الحزب رقم: X*`) lands in the `options` slot (inert spread, no crash) and is never attached; pacing gone (fork uses `options.delay || 500`). Fix: fold caption into the first album item or adapt the call.

## Dead weight

25. **`lib/Call/` — 224 KB (203,385 bytes, 10 `.mjs` + license), unreachable.**
    Zero references anywhere in the tree; `lib/index.js` never requires it (only `lib/Types/Call.js`, call *types*, is reached). `PROJECT_GUIDE.md:314-316` already claims VoIP code "was removed" — the deletion was missed. Deleting it also closes items 10 and the `qrcode-terminal` import at `lib/Call/index.mjs:270`. Fix: delete the directory, or wire it into `lib/index.js` + add `@roamhq/wrtc`.
26. **`lib/Socket/mex-argo.js` (382 lines)** — nothing in `lib/` requires it; `mex.js` (48 lines) is the one actually used (`chats.js:19`, `newsletter.js:9`, `username.js:8`).
27. **`lib/Socket/messages-send.js:2366-2470,2625-2656` (~290 lines in the sock literal)** — `sendTable`, `sendList`, `sendCode`, `sendMarkdown`, `sendEquation` (broken, item 1), `sendHtml`, `sendRichMessage`, `sendVpcRequest`, `sendPaymentDetails`, `sendGroupRootKeyRequest`, `captureUnifiedResponse`, `sendMetaStep`, `sendInstantImage/Video`, `sendStatusMentions` — defined/exported, referenced nowhere else. Also `send-private-relay.js` (1141 lines) attached at `lib/Socket/index.js:23`, same category.
28. **`lib/Utils/group-history.js` (58 lines)** — `decodeGroupHistory`/`processGroupHistory` exported via `lib/Utils/index.js:30` but no callers anywhere in `lib/`; `processGroupHistory` also drops `themeMessage` (field 5). Keep only if an external consumer calls them.
29. **`fullbot/Midsoune.js:287` — `'status'` event listener is dead.**
    Fork never emits `'status'` (no `ev.emit('status'` in `lib/`, nothing in `lib/Types/Events.js`). Likely pre-existing.
30. **`lib/Signal/libsignal.js:54-60` — `isLikelySyncMessage` dead branch.**
    Checks `addr.toString()` for `@lid.whatsapp.net`/`@broadcast`/`@newsletter`, but `addr` is a `ProtocolAddress` whose string form is `user.device` — can never contain `@`. Every decrypt goes through the transaction path.
31. **`lib/Store/make-ordered-dictionary.js:78-80` — `fromJSON` unused, `update()` always returns false.**
    `fromJSON` splices the array but never rebuilds `dict`, so after restore `get()` misses everything and the next `upsert` duplicates. No caller anywhere in `lib/`.
32. **`fullbot/Mid-Plugins/owner-creds.js:2` — `MessageRetryMap` destructured from baileys, zero occurrences anywhere in baileys-new.**
    Harmless (CJS destructure → `undefined`, never read, shadowed by a parameter at `:27`).
33. **`lib/Store/make-in-memory-store.js`** — commented-out `fetchBroadcastListInfo` block (~10 lines).
34. **`lib/Store/make-cache-manager-store.js:43-49` — `clearState` empty `catch {}` hides failures.**

## Minor

35. **`lib/Utils/messages.js:1060` — duplicate assignment**, immediately overwritten by :1061, and its condition is wrong (`pin?.type ?? (type === 1)` is truthy for UNPIN type 2, would set a duration on an unpin). Delete :1060.
36. **`lib/Utils/use-mongo-file-auth-state.js:13-40` — no Mongo driver in dependencies**, though it is public API taking a raw collection; a caller doing a clean `npm install` gets no driver.
37. **`lib/Utils/generics.js:362` — `qrcode-terminal` required on the live QR-print path**, lazy with `.catch()` that only logs; terminal QR printing can never work after the cleanup. Restore as optional peer or remove `printQRIfNecessaryListener`. Low impact: bot links via pairing code.
38. **`pino` declared as peerDependency but never used** (0 refs in `lib/`/`WAProto/`). Harmless (all 6 peers are `optional: true`); drop it unless it's meant as a documented logger contract.
39. **`lib/Socket/messages-send.js:2521-2526` — `reply` spreads `options` into message content too** (keys like `quoted`, `ephemeralExpiration` land in content as well as send options). Mostly harmless; strip send-only keys from the content spread.
40. **`lib/Socket/messages-send.js:2583-2606` — `fakeReply`: unused `fakeGroupJid` param; non-image Buffer `fakeText` leaves `quotedMessage` null and sends `{conversation: <Buffer>}` (proto encoding will likely fail).**
41. **`lib/Socket/messages-send.js:2544,2558,2561` — `forward` silently returns `undefined`** when the source has no type or forwarded content is empty; a caller reading `m.key` then crashes with `TypeError`. Fix: throw `Boom 400` like the other helpers.
42. **`lib/Socket/messages-send.js:1577-1582` — `sendGroupHistory` unknown-group error path.**
    Null-group/empty-participants are guarded, but `groupMetadata(groupJid)` (`lib/Socket/groups.js:24`) throws first via `groupQuery` for an unknown group — caller sees a raw query error, not the intended 400.
43. **`lib/Socket/messages-send.js:36` — `messageRetryManager` can be `null` on the sock** when `enableRecentMessageCache` is off (default `true` in `lib/Defaults`); all in-fork uses guard it, only bites if the bot disables the cache and calls it unguarded.
44. **`lib/Signal/lid-mapping.js:~95-105,135-145` — `getLIDForPN`/`getPNForLID` always emit a `:0` device suffix**, while the rest of the tree uses bare `123@lid`/`123@s.whatsapp.net` — string-keyed lookups would miss. Mitigated at known call sites (`messages-send.js:213-216,224-227` normalize; `send-private-relay.js:60-68` strips device).
45. **`lib/WABinary/jid-utils.js:41-47` — `isJidUser` and `isPnUser` are byte-identical (`@s.whatsapp.net`); `isJidUser` excludes `@lid` users despite its name.** Cosmetic.
46. **`lib/WABinary/jid-utils.js:111-116` — `transferDevice` destructures `jidDecode(toJid)` with no null check**; a malformed `toJid` throws `TypeError` out of message decoding (`decode-wa-message.js:52,62` pass wire-derived `senderAlt`).
47. **`lib/WABinary/encode.js:84-100` vs `decode.js:167-172` — device-bearing JID on any non-standard server encodes as domainType 0 and decodes as `@s.whatsapp.net`** (wrong server). No such JID occurs on the wire in practice; edge only.
48. **`lib/Store/make-in-memory-store.js` — no eviction anywhere**; `messages`/`chats`/`contacts` grow without bound for the process lifetime (bot's own `_store.js` caps at `MAX_MESSAGES = 20`, this one doesn't).
49. **`lib/Utils/auth-utils.js:66-82` — `makeCacheableSignalKeyStore.set` writes the in-memory cache *before* `store.set(data)`**; a disk-write throw leaves cache and disk diverged until the 5-min TTL (`DEFAULT_CACHE_TTLS.SIGNAL_STORE = 300`) expires. Persist first, then cache.
50. **`lib/Utils/use-multi-file-auth-state.js:103` — `readData('creds.json')` swallows *all* errors incl. corrupt JSON, then `|| initAuthCreds()` silently generates a fresh identity** — corrupt `creds.json` means re-pairing with no warning, old identity orphaned. Log + back up the corrupt file first.
51. **`fullbot/Midsoune.js:90-92` — stale shim comment** saying the fork lacks `parseMention`/`getName`/`sendAlbum`; all three now exist.
52. **`lib/Socket/messages-send.js:2064-2068` — `parseMention` is now strict** (throws `TypeError` on non-string; regex `@([0-9]{5,20})(?![0-9])` no longer matches `@0`). All call sites pass strings — verified safe.
53. **Integration notes (bot side):** two parallel LID maps exist (bot `_store.js` `lids` Map vs Baileys `LIDMappingStore`, populated by different paths, can disagree); `Midsoune.js:233` passes the bot store as `historyCache: store` to `makeWASocket`, but **no code in `lib/` reads a `historyCache` option** (only a local `Set` in `lib/Utils/event-buffer.js:39`) — silent no-op.

## Verified clean (no action)

- All 23 bot imports defined + exported; all 10 sock helpers present; `sendGroupHistory` LID/PN change verified OK (`normalizeGroupParticipants` defined in-file at :189, used at :1039/:1579/:2227; `Types_1`/:16, `WABinary_1`/:17 imported; `addressingMode` consistently a string `'lid'`/`'pn'`); `toggleGroupHistory` exported (:1561) with correct IQ shape (unproven live, item 15).
- Proto: `ChatThemeSetting` (settingTimestampMs=1, clearTheme=2, colorSchemeId=3, oneof 10–14), `ChatAnimatedWallpaper` (id=1, dim=2), `ChatCustomImageWallpaper`, `ChatStockImageWallpaper`, `PinInChatMessage` (key=1, type=2, senderTimestampMs=3), `GroupHistory` — all match the `.proto` file and generated encode; no `settingTimestampMS`/`colorSchemeID` anywhere. `group-wallpaper.js` passes custom-image fields correctly.
- Removed deps: lodash 0 hits; `qrcode-terminal` (`generics.js:362`) and `sharp` (`messages-media.js:51-68`) correctly lazy + guarded; only `mathjax.js` is broken (item 3).
- Builders all correct; `lib/index.js` no broken exports; `sendMessage` handles `{react}` and `{album}`; all 45 `chats.js` return-block exports, all 49 `messages-send.js` sock keys, all 6 `messages-recv.js` exports, all 17 `socket.js` exports resolve.
- Bot's own `_store.js` imports zero names from Baileys (self-contained; no missing/changed-name risk from Store/Signal/WABinary). `useMultiFileAuthState`, `makeCacheableSignalKeyStore`, `areJidsSameUser`, `jidNormalizedUser`, `proto` all resolve. `makeInMemoryStore`/`makeCacheManagerAuthState` are exported but unused by the bot — items 6, 18, 20 affect the fork, not the running bot.
- Event bindings all exist except `'status'` (item 29); `messages.delete` payload mismatch is item 8.

## Suggested order of action

1. Items 1–3 (crash on call / silent data loss / crash on LaTeX message) — smallest fixes, highest certainty.
2. Items 5–7 (Signal/store correctness) — session-integrity risks; item 7 is a one-line fix.
3. Items 8–9, 24 (bot-side behavior) — anti-delete unwrap, wire a store into `getName`, adapt the Quran `sendAlbum` call.
4. Item 25 — delete `lib/Call/` (224 KB) or wire it up; closes item 10.
5. Items 4, 15 — decide button-text policy and live-test `toggleGroupHistory`.
6. Dead weight + minor (items 26–34, 35–53) — cleanup pass, lowest priority.
