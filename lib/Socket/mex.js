"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.executeWMexQuery = void 0

const boom_1 = require("@hapi/boom")
const WABinary_1 = require("../WABinary")
const mex_argo_1 = require("./mex-argo")

// Server error text can echo account data (e.g. the recovery email);
// keep it out of error messages, which callers log, and cap the length.
const sanitizeErrorText = (text) => String(text || 'Unknown error')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .slice(0, 500);

const wMexQuery = (variables, queryId, query, generateMessageTag) => {
    return query({
        tag: 'iq',
        attrs: {
            id: generateMessageTag(),
            type: 'get',
            to: WABinary_1.S_WHATSAPP_NET,
            xmlns: 'w:mex'
        },
        content: [
            {
                tag: 'query',
                attrs: { query_id: queryId },
                content: Buffer.from(JSON.stringify({ variables }), 'utf-8')
            }
        ]
    });
};
const executeWMexQuery = async (variables, queryId, dataPath, query, generateMessageTag, opts) => {
    const result = await wMexQuery(variables, queryId, query, generateMessageTag);
    const child = WABinary_1.getBinaryNodeChild(result, 'result');
    // Hoisted so the failure below can say what the server actually returned:
    // a shape mismatch is otherwise a dead end (e.g. groupMemberShareHistoryMode
    // throws "unexpected response structure" with no hint of the real payload).
    let data;
    if (child?.content) {
        // MEX replies can be JSON text OR Argo binary (<result format="argo">).
        // Android clients get Argo; JSON.parse on it throws «Unexpected token»
        // (the binary starts with the 0x04 header + the queried JID as raw bytes).
        // mex-argo.js has the decoder but nothing used it — now executeWMexQuery does.
        if (child.attrs?.format === 'argo' || mex_argo_1.isBinaryArgoPayload(child.content)) {
            // Schema-typed Argo (e.g. newsletter MEX under Android identity)
            // DESC-decodes into garbage when no wire schema is known — often
            // data=false, which callers silently read as empty/0. Callers
            // that know their replies are schema-typed pass
            // requireArgoSchema to get a clear error instead.
            if (opts?.requireArgoSchema && !mex_argo_1.MEX_WIRE_SCHEMAS[String(queryId)]) {
                throw new boom_1.Boom(
                    `Argo MEX response for query ${queryId} has no wire schema; cannot decode safely`,
                    { statusCode: 400, data: { queryId, dataPath, argoNoSchema: true } }
                );
            }
            try {
                const decoded = mex_argo_1.decodeMexArgo(child.content, queryId);
                data = { data: decoded.data, errors: decoded.errors, errorSectionError: decoded.errorSectionError };
            }
            catch (decodeErr) {
                // Length only: the payload head contains the queried JID
                // as raw bytes, so no hex preview in the message.
                const buf = Buffer.isBuffer(child.content) ? child.content : Buffer.from(child.content);
                throw new boom_1.Boom(`Argo decode failed (${sanitizeErrorText(decodeErr.message)}) — payload ${buf.length} bytes`, { statusCode: 400, data: { queryId, dataPath } });
            }
        }
        else {
            data = JSON.parse(child.content.toString());
        }
        if (data.errors && data.errors.length > 0) {
            const errorMessages = data.errors.map((err) => sanitizeErrorText(err.message)).join(', ');
            const firstError = data.errors[0];
            const errorCode = firstError.extensions?.error_code || 400;
            // Boom.data gets only the code: the full error object can
            // carry account payloads (recovery email etc.) in
            // extensions/debug fields, and Boom.data gets logged.
            throw new boom_1.Boom(`GraphQL server error: ${errorMessages}`, { statusCode: errorCode, data: { queryId, dataPath, errorCode } });
        }
        const response = dataPath ? data?.data?.[dataPath] : data?.data;
        if (typeof response !== 'undefined') {
            // Unparsed trailing Argo error section: never report plain
            // success; surface it, preserving the decoded response in the
            // Boom data for the caller. No-data replies keep handling below.
            if (data.errorSectionError) {
                // no response payload in Boom.data (see above)
                throw new boom_1.Boom(`GraphQL reply carried an unparsed Argo error section: ${sanitizeErrorText(data.errorSectionError)}`, { statusCode: 400, data: { queryId, dataPath, errorSectionError: sanitizeErrorText(data.errorSectionError) } });
            }
            return response;
        }
        // The MEX query returned no data object (data is false/null) and no
        // errors — e.g. TEXT_STATUS_LIST for a contact with no text status.
        // That is "no data", not a malformed response: return null so the
        // caller can decide what it means (fetchTextStatus normalises it to
        // an empty list). A data object that merely lacks the path still
        // throws "unexpected response structure" below.
        if (data?.data === false || data?.data === null) {
            return null;
        }
    }
    const action = (dataPath || '').startsWith('xwa2_')
        ? dataPath.substring(5).replace(/_/g, ' ')
        : dataPath?.replace(/_/g, ' ');
    // Say what the server actually returned: the top-level keys of data.data
    // (or that there was no result content at all), and attach the decoded
    // payload so the caller can inspect the real shape.
    const dataKeys = data?.data && typeof data.data === 'object' ? Object.keys(data.data) : [];
    const got = !child?.content ? 'no result content' : (dataKeys.length ? `data keys: ${dataKeys.join(', ')}` : 'empty data object');
    // key names only -- the decoded payload itself stays out of Boom.data
    throw new boom_1.Boom(`Failed to ${action}, unexpected response structure (${got}).`, { statusCode: 400, data: { queryId, dataPath, dataKeys } });
};
//# sourceMappingURL=mex.js.map
exports.executeWMexQuery = executeWMexQuery