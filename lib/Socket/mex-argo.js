"use strict"

/**
 * Argo decoder for WhatsApp MEX (`<result format="argo">`) payloads.
 *
 * WhatsApp MEX replies can be Argo messages instead of JSON. The captured
 * responses start with the header byte 0x04, whose bitset value is 2
 * (`FLAG_SELF_DESCRIBING`): the `data` value is encoded with self-describing
 * (DESC) markers, so no wire schema is needed.
 *
 * The layout implemented here is the one produced by WhatsApp and read by the
 * MEX decoder in zapo-js (same author as `argo-codec`):
 *
 *   header(bitset) [user-flags(bitset)]
 *   block segment* (each = label length + bytes)
 *   core segment  (label length + bytes)
 *
 *   core = DESC data, then [error-count, ERROR*]
 *
 * Block segments carry no names on the wire. They are emitted in first-use
 * order, so a block is bound to the next unused segment the first time a DESC
 * marker needs it. This mirrors `argo-codec`'s DecoderState.block().
 *
 * DESC markers:
 *   -1 null, 0 false, 1 true, 2 object, 3 list,
 *    4 string, 5 bytes, 6 int, 7 float
 *
 * Labels are zig-zag varints: -1 null, -2 absent, -3 inline error, and
 * back-references start at -4 (`index = -label - 4`).
 *
 * This module is dependency-free but intentionally mirrors the label/bitset
 * primitives of `argo-codec` so it works whether or not that package is
 * installed.
 */

const LABEL_NULL = -1
const LABEL_ABSENT = -2
const LABEL_ERROR = -3
const LABEL_NON_NULL = 0
const BACKREF_BASE = -4

const DESC_NULL = -1
const DESC_FALSE = 0
const DESC_TRUE = 1
const DESC_OBJECT = 2
const DESC_LIST = 3
const DESC_STRING = 4
const DESC_BYTES = 5
const DESC_INT = 6
const DESC_FLOAT = 7

const FLAG_INLINE_EVERYTHING = 1 << 0
const FLAG_SELF_DESCRIBING = 1 << 1
const FLAG_OUT_OF_BAND_FIELD_ERRORS = 1 << 2
const FLAG_SELF_DESCRIBING_ERRORS = 1 << 3
const FLAG_NULL_TERMINATED_STRINGS = 1 << 4
const FLAG_NO_DEDUPLICATION = 1 << 5
const FLAG_HAS_USER_FLAGS = 1 << 6

const TEXT_DECODER = new TextDecoder("utf-8")

// F9: a crafted MEX payload must not stack-overflow the process or make
// it allocate an array sized by an unchecked wire count.
const MAX_ARGO_DEPTH = 64
const MAX_ARGO_COUNT = 100000
function checkCount(count, what) {
	if (!Number.isInteger(count) || count < 0 || count > MAX_ARGO_COUNT) {
		throw new Error(`argo: invalid ${what} length ${count}`)
	}
	return count
}

/** Minimal Reader mirroring argo-codec's Reader (varint / zig-zag / bitset). */
class Reader {
	constructor(arr, pos = 0, end = arr.length) {
		this.arr = arr
		this.pos = pos
		this.end = end
		this.view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength)
	}

	byte() {
		if (this.pos >= this.end) throw new RangeError("argo: unexpected end of buffer")
		return this.arr[this.pos++]
	}

	bytes(n) {
		if (!Number.isInteger(n) || n < 0) {
			throw new RangeError(`argo: invalid length ${n}`)
		}
		if (this.pos + n > this.end) {
			throw new RangeError(`argo: read ${n} byte(s) past end of buffer (${this.end - this.pos} left)`)
		}
		const out = this.arr.subarray(this.pos, this.pos + n)
		this.pos += n
		return out
	}

	f64() {
		if (this.pos + 8 > this.end) throw new RangeError("argo: read f64 past end of buffer")
		const out = this.view.getFloat64(this.pos, true)
		this.pos += 8
		return out
	}

	uvarint() {
		let n = 0
		let shift = 1
		let b
		let bytes = 0
		do {
			if (this.pos >= this.end) throw new RangeError("argo: unexpected end of varint")
			if (++bytes > 10) throw new RangeError("argo: varint too long")
			b = this.arr[this.pos++]
			n += (b & 0x7f) * shift
			if (!Number.isSafeInteger(n)) throw new RangeError("argo: varint out of range")
			shift *= 128
		} while (b & 0x80)
		return n
	}

	label() {
		const z = this.uvarint()
		return z % 2 === 0 ? z / 2 : -((z + 1) / 2)
	}

	bitset() {
		let n = 0
		let bitPos = 0
		let more = true
		while (more) {
			if (this.pos >= this.end) throw new RangeError("argo: unexpected end of bitset")
			const byte = this.arr[this.pos++]
			n += (byte >> 1) * 2 ** bitPos
			bitPos += 7
			if (bitPos > 63) throw new RangeError("argo: bitset too long")
			more = (byte & 1) === 1
		}
		return n
	}
}

function toBytes(content) {
	if (Buffer.isBuffer(content) || content instanceof Uint8Array) return content
	if (content instanceof ArrayBuffer) return new Uint8Array(content)
	throw new TypeError(`argo: expected Buffer/Uint8Array, got ${typeof content}`)
}

function decodeMexArgo(content, queryId) {
	const wire = queryId ? MEX_WIRE_SCHEMAS[String(queryId)] : null
	if (wire) {
		// No DESC fallthrough: a schema-typed payload that fails its wire
		// schema would only DESC-decode into garbage (often data=false,
		// silently read as empty). Surface the decode error instead.
		return decodeMexArgoWithWire(content, wire)
	}
	const bytes = toBytes(content)
	if (bytes.length === 0) throw new Error("argo: empty MEX payload")

	const r = new Reader(bytes)
	const flags = r.bitset()

	if (flags & FLAG_OUT_OF_BAND_FIELD_ERRORS) {
		throw new Error("argo: OutOfBandFieldErrors payloads are not supported")
	}
	if (flags & FLAG_SELF_DESCRIBING_ERRORS) {
		throw new Error("argo: SelfDescribingErrors payloads are not supported")
	}
	if (flags & FLAG_HAS_USER_FLAGS) r.bitset()

	const inline = (flags & FLAG_INLINE_EVERYTHING) !== 0
	const state = {
		core: null,
		blockSlices: [],
		nextBlockIdx: 0,
		blocks: new Map(),
		inline,
		nullTerminated: (flags & FLAG_NULL_TERMINATED_STRINGS) !== 0,
		dedupe: (flags & FLAG_NO_DEDUPLICATION) === 0
	}

	if (inline) {
		state.core = r
	} else {
		const slices = []
		while (r.pos < r.end) {
			const len = r.label()
			slices.push(new Reader(r.bytes(len)))
		}
		if (slices.length === 0) throw new Error("argo: missing core segment")
		state.core = slices[slices.length - 1]
		state.blockSlices = slices.slice(0, -1)
	}

	const data = readDesc(state)
	const errors = []
	let errorSectionError = null

	if (state.core.pos < state.core.end) {
		// The bytes after `data` are the MEX error section (count + ERROR_WIRE
		// records) — but not every reply carries one in that shape. Real
		// TEXT_STATUS_LIST replies decode `data` as `false` and carry trailing
		// bytes that do not parse as ERROR_WIRE records at all (even argo-codec's
		// own readValue fails on them: the location count overruns the Int
		// block). Do not lose the successfully decoded `data` over an
		// unparseable error section — keep it and surface the failure so the
		// caller can decide instead of failing the whole endpoint.
		try {
			const count = state.core.label()
			if (count < 0) throw new Error(`argo: invalid error count ${count}`)
			for (let i = 0; i < count; i++) errors.push(readMexError(state))
		} catch (e) {
			errorSectionError = e.message
		}
	}

	return {
		data,
		errors,
		flags,
		selfDescribing: (flags & FLAG_SELF_DESCRIBING) !== 0,
		trailing: state.core.end - state.core.pos,
		...(errorSectionError ? { errorSectionError } : {})
	}
}

function getBlock(state, key, dedupe) {
	let block = state.blocks.get(key)
	if (block) return block

	if (state.inline) {
		block = { reader: state.core, inline: true, dedupe, seen: [] }
	} else {
		const reader = state.blockSlices[state.nextBlockIdx++]
		if (!reader) {
			throw new Error(
				`argo: block '${key}' has no segment (payload has ${state.blockSlices.length} block segment(s))`
			)
		}
		block = { reader, inline: false, dedupe, seen: [] }
	}

	state.blocks.set(key, block)
	return block
}

// The label is read BEFORE binding a block segment: a null/absent string
// emits no segment on the wire, so binding first would consume the next
// type's segment and desync every following block (this is what broke
// newsletter directory replies, whose page_info cursors are null while the
// first real string belongs to a later field).
function readStringValue(state, key, dedupe) {
	const label = state.core.label()
	if (label === LABEL_NULL || label === LABEL_ABSENT) return null
	const block = getBlock(state, key, dedupe)

	if (label <= BACKREF_BASE) {
		const index = -label + BACKREF_BASE
		if (index >= block.seen.length) {
			throw new Error(`argo: string back-reference ${label} is out of range`)
		}
		return block.seen[index]
	}
	if (label < 0) {
		throw new Error(`argo: unexpected string label ${label}`)
	}

	const data = block.inline ? state.core.bytes(label) : block.reader.bytes(label)
	if (state.nullTerminated) {
		if (block.inline) state.core.pos++
		else block.reader.pos++
	}

	const value = TEXT_DECODER.decode(data)
	if (block.dedupe) block.seen.push(value)
	return value
}

function readBytesValue(state, key, dedupe) {
	const label = state.core.label()
	if (label === LABEL_NULL || label === LABEL_ABSENT) return null
	const block = getBlock(state, key, dedupe)

	if (label <= BACKREF_BASE) {
		const index = -label + BACKREF_BASE
		if (index >= block.seen.length) {
			throw new Error(`argo: bytes back-reference ${label} is out of range`)
		}
		return block.seen[index]
	}
	if (label < 0) {
		throw new Error(`argo: unexpected bytes label ${label}`)
	}

	const data = block.inline ? state.core.bytes(label) : block.reader.bytes(label)
	if (block.dedupe) block.seen.push(data)
	return data
}

function readDesc(state, depth = 0) {
	if (depth > MAX_ARGO_DEPTH) throw new Error("argo: nesting too deep")
	const marker = state.core.label()

	switch (marker) {
		case DESC_NULL:
			return null
		case DESC_FALSE:
			return false
		case DESC_TRUE:
			return true
		case DESC_STRING:
			return readStringValue(state, "String", true)
		case DESC_BYTES:
			return readBytesValue(state, "Bytes", true)
		case DESC_INT:
			return getBlock(state, "Int", false).reader.label()
		case DESC_FLOAT:
			return getBlock(state, "Float", false).reader.f64()
		case DESC_LIST: {
			let count = state.core.label()
			count = checkCount(count, "list")
			const out = new Array(count)
			for (let i = 0; i < count; i++) out[i] = readDesc(state, depth + 1)
			return out
		}
		case DESC_OBJECT: {
			let count = state.core.label()
			count = checkCount(count, "object")
			const out = {}
			for (let i = 0; i < count; i++) {
				const key = readStringValue(state, "String", true)
				out[key] = readDesc(state, depth + 1)
			}
			return out
		}
		default:
			throw new Error(`argo: unknown self-describing marker ${marker}`)
	}
}

/**
 * MEX request error, encoded after `data` in the core segment:
 *   message:    String
 *   location?:  NULLABLE(ARRAY<{ line: Int, column: Int }>)
 *   path?:      NULLABLE(VARINT)
 *   extensions?: NULLABLE(DESC)
 */
function readMexError(state) {
	const message = readStringValue(state, "String", true)

	const locationLabel = state.core.label()
	let location = null
	if (locationLabel !== LABEL_ABSENT && locationLabel !== LABEL_NULL) {
		if (locationLabel < 0) {
			throw new Error(`argo: unexpected error location label ${locationLabel}`)
		}
		location = new Array(checkCount(locationLabel, "error location"))
		for (let i = 0; i < locationLabel; i++) {
			location[i] = {
				line: getBlock(state, "Int", false).reader.label(),
				column: getBlock(state, "Int", false).reader.label()
			}
		}
	}

	const pathLabel = state.core.label()
	// path is NULLABLE(PATH): absent/null -> null, otherwise a length followed
	// by that many index labels. It is NOT a single label: reading only the
	// length desyncs the core stream and the next read dies mid-varint
	// (this is what broke fetchTextStatus on Android, where replies are Argo).
	let path = null
	if (pathLabel !== LABEL_ABSENT && pathLabel !== LABEL_NULL) {
		if (pathLabel < 0) {
			throw new Error(`argo: unexpected error path label ${pathLabel}`)
		}
		path = new Array(checkCount(pathLabel, "error path"))
		for (let i = 0; i < pathLabel; i++) path[i] = state.core.label()
	}

	const extensionsLabel = state.core.label()
	let extensions = null
	if (extensionsLabel !== LABEL_ABSENT && extensionsLabel !== LABEL_NULL) {
		// NULLABLE of an unlabeled type consumes the non-null marker (0), then DESC.
		if (extensionsLabel !== LABEL_NON_NULL) {
			throw new Error(`argo: unexpected error extensions label ${extensionsLabel}`)
		}
		extensions = readDesc(state)
	}

	return { message, location, path, extensions }
}

function formatArgoErrors(errors) {
	return errors
		.map((error, index) => {
			const message = error.message || "Unknown error"
			const path = Array.isArray(error.path)
				? ` @${error.path.join(".")}`
				: error.path !== null && error.path !== undefined
					? ` @${error.path}`
					: ""
			const extensions = error.extensions ? ` ${safeStringify(error.extensions)}` : ""
			return `#${index + 1} ${message}${path}${extensions}`
		})
		.join("; ")
}

function safeStringify(value) {
	try {
		return JSON.stringify(value)
	} catch {
		return String(value)
	}
}

/** True when the binary content is not JSON text (i.e. an Argo message). */
function isBinaryArgoPayload(content) {
	if (typeof content === "string") return false
	if (!Buffer.isBuffer(content) && !(content instanceof Uint8Array)) return false
	if (content.length === 0) return false
	// JSON text starts with '{', '[' or whitespace; Argo starts with a header byte.
	const first = content[0]
	return (
		first !== 0x7b &&
		first !== 0x5b &&
		first !== 0x20 &&
		first !== 0x0a &&
		first !== 0x0d &&
		first !== 0x09
	)
}


/**
 * Schema-typed MEX Argo (Android identity).
 *
 * Android replies carry the SELF_DESCRIBING flag but the payload is NOT
 * self-describing: the core is a sequence of labels (nullable markers and
 * string lengths) with no field names, and scalars live in block segments
 * keyed by GraphQL type (ID, String, each enum type...). Decoding needs the
 * wire schema of the operation. The schemas below were derived from the
 * Chrome JSON shape of the same operations (wa-spec response shapes) and
 * verified byte-for-byte against captured Android payloads: field order is
 * the server selection order, which is NOT alphabetical.
 */
const wireString = (key) => ({ type: "BLOCK", of: { type: "STRING" }, key, dedupe: true })
const wireRecord = (fields) => ({
	type: "NULLABLE",
	of: { type: "RECORD", fields: fields.map(([name, of]) => ({ name, of, omittable: true })) }
})
const wireTextObject = () =>
	wireRecord([
		["id", wireString("ID")],
		["text", wireString("String")],
		["update_time", wireString("String")]
	])
const wireMediaObject = () =>
	wireRecord([
		["id", wireString("ID")],
		["type", wireString("Enum:pictureType")],
		["direct_path", wireString("String")]
	])
const wireNewsletter = (withSubscribersCount, withStatusMetadata = false) => {
	const thread = [
		["creation_time", wireString("String")],
		["name", wireTextObject()],
		["picture", wireMediaObject()],
		["preview", wireMediaObject()],
		["description", wireTextObject()],
		["invite", wireString("String")],
		["handle", wireString("String")]
	]
	if (withSubscribersCount) thread.push(["subscribers_count", wireString("String")])
	thread.push(
		["verification", wireString("Enum:verification")],
		["settings", wireRecord([["reaction_codes", wireRecord([["value", wireString("Enum:reaction")]])]])]
	)
	return wireRecord([
		["id", wireString("ID")],
		["state", wireRecord([["type", wireString("Enum:state")]])],
		...(withStatusMetadata ? [["status_metadata", wireStatusMetadata()]] : []),
		["thread_metadata", wireRecord(thread)],
		[
			"viewer_metadata",
			wireRecord([
				["mute", wireString("Enum:mute")],
				["role", wireString("Enum:role")]
			])
		]
	])
}
const MEX_ERROR_WIRE = {
		type: "ARRAY",
		of: {
			type: "RECORD",
			fields: [
				{ name: "message", of: { type: "BLOCK", of: { type: "STRING" }, key: "String", dedupe: true }, omittable: false },
				{
					name: "locations",
					of: {
							type: "ARRAY",
							of: {
								type: "RECORD",
								fields: [
									{ name: "line", of: { type: "BLOCK", of: { type: "VARINT" }, key: "Int", dedupe: false }, omittable: false },
									{ name: "column", of: { type: "BLOCK", of: { type: "VARINT" }, key: "Int", dedupe: false }, omittable: false }
								]
							}
					},
					omittable: true
				},
				{ name: "path", of: { type: "PATH" }, omittable: true },
				{ name: "extensions", of: { type: "NULLABLE", of: { type: "DESC" } }, omittable: true }
			]
		}
}
const mexTopWire = (dataWire) => ({
	type: "RECORD",
	fields: [
		{ name: "data", of: dataWire, omittable: false },
		{ name: "errors", of: MEX_ERROR_WIRE, omittable: true },
		{ name: "extensions", of: { type: "NULLABLE", of: { type: "DESC" } }, omittable: true }
	]
})
// Username MEX replies are schema-typed Argo like the newsletter ones:
// DESC-decoding them yields data=false (silently read as null) and, for
// xwa2_username_check on an available name, a phantom error entry that
// surfaced as "GraphQL server error: Unknown error". Schemas below were
// derived from raw payloads captured live 2026-12-16 (taken/available/
// invalid check, check_multi with 2 and 3 names, empty recommendations);
// field order is the server selection order. Distinct block keys per enum
// field: result and rejection_reasons arrive as separate block segments.
const wireUsernameData = (field, of) => ({
	type: "NULLABLE",
	of: { type: "RECORD", fields: [{ name: field, of, omittable: true }] }
})
const wireUsernameCheck = {
	type: "RECORD",
	fields: [
		{ name: "result", of: wireString("Enum:usernameCheckResult"), omittable: true },
		{ name: "suggestions", of: { type: "ARRAY", of: wireString("String") }, omittable: true },
		{ name: "suggestions_eligible", of: { type: "BOOLEAN" }, omittable: true },
		{ name: "rejection_reasons", of: { type: "ARRAY", of: wireString("Enum:usernameRejectionReason") }, omittable: true }
	]
}
// Newsletter directory replies (recommended / directory search / directory
// list), captured live 2026-12-19 in both identities: Chrome JSON for the
// shape, Android Argo for the wire order. The three operations do NOT share
// one selection order: recommended selects state + preview (id, type,
// direct_path) and puts verification before subscribers_count, while
// search/list select picture (id, direct_path, type) with invite/handle/
// subscribers_count right after creation_time. status_metadata is absent
// when fetch_status_metadata is false, null when the channel has no recent
// status, and { last_status_server_id, last_status_sent_time } otherwise
// (captured non-null in directory list; same field in all three).
const wirePageInfo = () =>
	wireRecord([
		["hasNextPage", { type: "BOOLEAN" }],
		["hasPreviousPage", { type: "BOOLEAN" }],
		["startCursor", wireString("String")],
		["endCursor", wireString("String")]
	])
const wireDirectoryMedia = (fields) =>
	wireRecord(fields.map(([name, key]) => [name, wireString(key)]))
const wireRecommendedThread = () =>
	wireRecord([
		["creation_time", wireString("String")],
		["name", wireTextObject()],
		["description", wireTextObject()],
		["preview", wireDirectoryMedia([["id", "ID"], ["type", "Enum:pictureType"], ["direct_path", "String"]])],
		["invite", wireString("String")],
		["handle", wireString("String")],
		["verification", wireString("Enum:verification")],
		["subscribers_count", wireString("String")]
	])
const wireDirectoryThread = () =>
	wireRecord([
		["creation_time", wireString("String")],
		["invite", wireString("String")],
		["handle", wireString("String")],
		["subscribers_count", wireString("String")],
		["name", wireTextObject()],
		["description", wireTextObject()],
		["picture", wireDirectoryMedia([["id", "ID"], ["direct_path", "String"], ["type", "Enum:pictureType"]])],
		["verification", wireString("Enum:verification")]
	])
const wireDirectoryResult = (item) =>
	wireRecord([
		["page_info", wirePageInfo()],
		["result", { type: "ARRAY", of: item }]
	])
const wireStatusMetadata = () =>
	wireRecord([
		["last_status_server_id", wireString("ID")],
		["last_status_sent_time", wireString("String")]
	])
const wireRecommendedItem = () =>
	wireRecord([
		["id", wireString("ID")],
		["state", wireRecord([["type", wireString("Enum:state")]])],
		["thread_metadata", wireRecommendedThread()],
		["status_metadata", wireStatusMetadata()]
	])
const wireDirectoryItem = () =>
	wireRecord([
		["id", wireString("ID")],
		["thread_metadata", wireDirectoryThread()],
		["status_metadata", wireStatusMetadata()]
	])
const MEX_WIRE_SCHEMAS = {
	// USERNAME_QUERY_IDS.CHECK — xwa2_username_check
	"26124072630599518": mexTopWire(wireUsernameData("xwa2_username_check", wireUsernameCheck)),
	// USERNAME_QUERY_IDS.CHECK_MULTI — [{ username, result }]
	"27134626522840286": mexTopWire(wireUsernameData("xwa2_username_check_multi", {
		type: "ARRAY",
		of: {
			type: "RECORD",
			fields: [
				{ name: "username", of: wireString("String"), omittable: true },
				{ name: "result", of: wireString("Enum:usernameCheckResult"), omittable: true }
			]
		}
	})),
	// USERNAME_QUERY_IDS.GET_RECOMMENDATIONS — verified empty array only
	// (bot account has no FB/IG recommendations); the item shape is not yet
	// captured, so items stay DESC: empty decodes to [], a non-empty reply
	// fails loudly instead of returning garbage. Capture one to finish this.
	"26077456248616957": mexTopWire(wireUsernameData("xwa2_username_get_recommendations", {
		type: "ARRAY",
		of: { type: "DESC" }
	})),
	// QueryIds.METADATA — newsletter metadata
	"6563316087068696": mexTopWire(wireRecord([["xwa2_newsletter", wireNewsletter(true)]])),
	// QueryIds.SUBSCRIBED — subscribed newsletters list. The current WA Web
	// operation (25399611239711790, live-verified 2026-12-24) also returns
	// status_metadata between state and thread_metadata when
	// fetch_status_metadata is true; the previous operation is kept decodable.
	"25399611239711790": mexTopWire(
		wireRecord([
			["xwa2_newsletter_subscribed", { type: "ARRAY", of: wireNewsletter(false, true) }]
		])
	),
	"6388546374527196": mexTopWire(
		wireRecord([
			["xwa2_newsletter_subscribed", { type: "ARRAY", of: wireNewsletter(false) }]
		])
	),
	// QueryIds.SUBSCRIBERS — newsletterSubscribers expects the
	// xwa2_newsletter_subscribers root (not the admin-count root); error
	// payloads decode fully, success shape not yet captured so the value
	// is kept self-describing.
	"9783111038412085": mexTopWire(wireRecord([["xwa2_newsletter_subscribers", { type: "DESC" }]])),
	// QueryIds.CREATE / UPDATE_METADATA — both return the same newsletter
	// object parseNewsletterMetadata consumes for METADATA, so they reuse
	// its wire shape. NOT yet verified against a captured Android payload:
	// callers validate the result (create: name/description match what was
	// set; update: id matches) and a decode failure is a clear error /
	// mutation-success fallback, never DESC garbage.
	"8823471724422422": mexTopWire(wireRecord([["xwa2_newsletter_create", wireNewsletter(true)]])),
	"24250201037901610": mexTopWire(wireRecord([["xwa2_newsletter_update", wireNewsletter(true)]])),
	// QueryIds.RECOMMENDED / DIRECTORY_SEARCH / DIRECTORY_LIST — channel
	// directory (Explore channels); verified against captured Android
	// payloads, decoded values match the Chrome JSON of the same queries.
	"25806748772361516": mexTopWire(wireRecord([["xwa2_newsletters_recommended", wireDirectoryResult(wireRecommendedItem())]])),
	"26301059626252132": mexTopWire(wireRecord([["xwa2_newsletters_directory_search", wireDirectoryResult(wireDirectoryItem())]])),
	"26125047313831973": mexTopWire(wireRecord([["xwa2_newsletters_directory_list", wireDirectoryResult(wireDirectoryItem())]])),
	// QueryIds.REACHOUT_TIMELOCK
	"23983697327930364": mexTopWire(
		wireRecord([
			[
				"xwa2_fetch_account_reachout_timelock",
				{
					type: "RECORD",
					fields: [
						{ name: "is_active", of: { type: "BOOLEAN" }, omittable: false },
						{ name: "time_enforcement_ends", of: wireString("String"), omittable: true },
						{ name: "enforcement_type", of: wireString("XWA2ReachoutTimelockType"), omittable: true }
					]
				}
			]
		])
	)
}

function decodeWireValue(state, wire, depth = 0) {
	if (depth > MAX_ARGO_DEPTH) throw new Error("argo: nesting too deep")
	switch (wire.type) {
		case "NULLABLE": {
			const label = state.core.label()
			if (label === LABEL_NULL || label === LABEL_ABSENT) return null
			if (label === LABEL_ERROR) throw new Error("argo: inline field error")
			if (label !== LABEL_NON_NULL) throw new Error(`argo: unexpected nullable label ${label}`)
			return decodeWireValue(state, wire.of, depth + 1)
		}
		case "RECORD": {
			const out = {}
			for (const field of wire.fields) {
				out[field.name] = decodeWireValue(state, field.of, depth + 1)
			}
			return out
		}
		case "ARRAY": {
			let count = state.core.label()
			if (count === LABEL_NULL || count === LABEL_ABSENT) return null
			count = checkCount(count, "array")
			const out = new Array(count)
			for (let i = 0; i < count; i++) out[i] = decodeWireValue(state, wire.of, depth + 1)
			return out
		}
		case "BLOCK": {
			if (wire.of.type === "STRING") return readStringValue(state, wire.key, wire.dedupe)
			if (wire.of.type === "BYTES") return readBytesValue(state, wire.key, wire.dedupe)
			const block = getBlock(state, wire.key, wire.dedupe)
			if (wire.of.type === "VARINT") return block.inline ? state.core.label() : block.reader.label()
			if (wire.of.type === "FLOAT64") return block.inline ? state.core.f64() : block.reader.f64()
			throw new Error(`argo: unsupported block type ${wire.of.type}`)
		}
		case "STRING":
			return readStringValue(state, "String", true)
		case "VARINT":
			return state.core.label()
		case "BOOLEAN": {
			const label = state.core.label()
			// Nullable booleans collapse into the same label: -1 null, -2 absent
			// (verified on xwa2_username_check suggestions_eligible).
			if (label === LABEL_NULL || label === LABEL_ABSENT) return null
			if (label === 0) return false
			if (label === 1) return true
			throw new Error(`argo: invalid boolean label ${label}`)
		}
		case "PATH": {
			let count = state.core.label()
			if (count === LABEL_ABSENT || count === LABEL_NULL) return null
			count = checkCount(count, "path")
			const out = new Array(count)
			for (let i = 0; i < count; i++) out[i] = state.core.label()
			return out
		}
		case "DESC": {
			const marker = state.core.label()
			if (marker === LABEL_ABSENT || marker === LABEL_NULL) return null
			// rewind one label: readDesc re-reads the marker
			state.core.pos -= marker >= 0 && marker < 64 ? 1 : 2
			return readDesc(state)
		}
		default:
			throw new Error(`argo: unsupported wire type ${wire.type}`)
	}
}

function decodeMexArgoWithWire(content, wire) {
	const bytes = toBytes(content)
	if (bytes.length === 0) throw new Error("argo: empty MEX payload")
	const r = new Reader(bytes)
	const flags = r.bitset()
	if (flags & FLAG_HAS_USER_FLAGS) r.bitset()
	const inline = (flags & FLAG_INLINE_EVERYTHING) !== 0
	const state = {
		core: null,
		blockSlices: [],
		nextBlockIdx: 0,
		blocks: new Map(),
		inline,
		nullTerminated: (flags & FLAG_NULL_TERMINATED_STRINGS) !== 0,
		dedupe: (flags & FLAG_NO_DEDUPLICATION) === 0
	}
	if (inline) {
		state.core = r
	} else {
		const slices = []
		while (r.pos < r.end) {
			const len = r.label()
			slices.push(new Reader(r.bytes(len)))
		}
		if (slices.length === 0) throw new Error("argo: missing core segment")
		state.core = slices[slices.length - 1]
		state.blockSlices = slices.slice(0, -1)
	}
	const value = decodeWireValue(state, wire)
	return {
		data: value?.data ?? null,
		errors: value?.errors || [],
		flags,
		selfDescribing: (flags & FLAG_SELF_DESCRIBING) !== 0,
		trailing: state.core.end - state.core.pos
	}
}

module.exports = {
	decodeMexArgo,
	decodeMexArgoWithWire,
	MEX_WIRE_SCHEMAS,
	formatArgoErrors,
	isBinaryArgoPayload,
	Reader
}
