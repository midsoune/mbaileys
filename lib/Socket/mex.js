"use strict"

Object.defineProperty(exports, "__esModule", { value: true })
exports.executeWMexQuery = void 0

const boom_1 = require("@hapi/boom")
const WABinary_1 = require("../WABinary")
const mex_argo_1 = require("./mex-argo")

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
                // Diagnostic: say what the server actually sent so the decoder bug
                // can be fixed (length + first bytes), instead of a bare decode error.
                const buf = Buffer.isBuffer(child.content) ? child.content : Buffer.from(child.content);
                const preview = buf.subarray(0, 64).toString('hex');
                throw new boom_1.Boom(`Argo decode failed (${decodeErr.message}) — payload ${buf.length} bytes, head: ${preview}`, { statusCode: 400, data: { queryId, dataPath } });
            }
        }
        else {
            data = JSON.parse(child.content.toString());
        }
        if (data.errors && data.errors.length > 0) {
            const errorMessages = data.errors.map((err) => err.message || 'Unknown error').join(', ');
            const firstError = data.errors[0];
            const errorCode = firstError.extensions?.error_code || 400;
            throw new boom_1.Boom(`GraphQL server error: ${errorMessages}`, { statusCode: errorCode, data: firstError });
        }
        const response = dataPath ? data?.data?.[dataPath] : data?.data;
        if (typeof response !== 'undefined') {
            // Unparsed trailing Argo error section: never report plain
            // success; surface it, preserving the decoded response in the
            // Boom data for the caller. No-data replies keep handling below.
            if (data.errorSectionError) {
                throw new boom_1.Boom(`GraphQL reply carried an unparsed Argo error section: ${data.errorSectionError}`, { statusCode: 400, data: { response, errorSectionError: data.errorSectionError } });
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
    const dataKeys = data?.data && typeof data.data === 'object' ? Object.keys(data.data).join(', ') : '';
    const got = !child?.content ? 'no result content' : (dataKeys ? `data keys: ${dataKeys}` : 'empty data object');
    throw new boom_1.Boom(`Failed to ${action}, unexpected response structure (${got}).`, { statusCode: 400, data: { result, data } });
};
//# sourceMappingURL=mex.js.map
exports.executeWMexQuery = executeWMexQuery