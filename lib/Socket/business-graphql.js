"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

// Ported from upstream Baileys 7.2.2 (#3130), adapted to this fork's CJS layout.
const boom_1 = require("@hapi/boom")
const Defaults_1 = require("../Defaults")
const WABinary_1 = require("../WABinary")
const generic_utils_1 = require("../WABinary/generic-utils")
const Boom = boom_1.Boom
const DEFAULT_ORIGIN = Defaults_1.DEFAULT_ORIGIN
const { jidDecode, S_WHATSAPP_NET } = WABinary_1
const { getBinaryNodeChild } = generic_utils_1
/** WAWebGraphQLConstants.generateFacebookGraphqlEndpoint */
const FACEBOOK_GRAPHQL_ENDPOINT = 'https://graph.facebook.com/graphql';
/** How long to wait for the `wa_ad_account_nonce` push after the silent nonce request */
const NONCE_TIMEOUT_MS = 30000;
/** WAWebGraphQLServerError.GraphQLErrorCode.INVALID_ACCESS_TOKEN */
const INVALID_ACCESS_TOKEN = 190;
/** WAWebFailureErrorCodes.FAILURE_REASON.REASON_GENERIC_FAILURE, also an auth failure in WAWebFetchAdAccountToken */
const GENERIC_FAILURE = 400;
/** WAWebFetchAdAccountToken.hasGraphQLAuthError, plus HTTP 401/403 */
const isFacebookGraphQLAuthError = (error) => {
    if (!(error instanceof Boom) || !error.data) {
        return false;
    }
    const { httpStatus, errors } = error.data;
    if (httpStatus === 401 || httpStatus === 403) {
        return true;
    }
    return !!errors?.some(err => err.code === INVALID_ACCESS_TOKEN || err.code === GENERIC_FAILURE);
};
/** WASmaxBizAccessTokenRequestSilentNonceRPC */
const makeSilentNonceRequest = () => ({
    tag: 'iq',
    attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'fb:thrift_iq', smax_id: '118' }
});
/** WASmaxBizCtwaAdAccountGetAccessTokenAndSessionCookiesRPC */
const makeAccessTokenRequest = (nonce) => ({
    tag: 'iq',
    attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'fb:thrift_iq', smax_id: '104' },
    content: [{ tag: 'parameters', attrs: {}, content: [{ tag: 'code', attrs: {}, content: nonce }] }]
});
// Server error text can echo account data (e.g. the recovery email);
// keep it out of error messages, which callers log, and cap the length.
const sanitizeErrorText = (text) => String(text || 'Unknown error')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted-email]')
    .slice(0, 500);

const nodeText = (node) => {
    const content = node?.content;
    if (typeof content === 'string') {
        return content;
    }
    return content instanceof Uint8Array ? Buffer.from(content).toString('utf-8') : undefined;
};
const parseAccessTokenResponse = (node) => {
    const token = nodeText(getBinaryNodeChild(node, 'access_token'));
    const actorId = getBinaryNodeChild(node, 'business_person')?.attrs.id;
    if (!token || !actorId) {
        // the node may hold the token, so it stays out of the error
        throw new Boom('Business access token response is missing access_token or business_person', { statusCode: 500 });
    }
    return { token, actorId };
};
/**
 * Catalog writes go to Facebook's GraphQL API with the business's ad account token, as
 * WA Web does (WAWebBizCatalogManagementAddProduct and friends). The token comes from two
 * IQs with a server push in between (WAWebFetchAdAccountToken):
 * a silent nonce request (smax 118), a `wa_ad_account_nonce` business notification, and the
 * nonce exchange (smax 104) that returns `access_token` and `business_person`.
 */
const makeBusinessGraphQLClient = ({ query, ws, getMeId, logger, config }) => {
    let cachedToken;
    let pendingToken;
    let nonceWaiter;
    ws.on('CB:notification,type:business,wa_ad_account_nonce', (node) => {
        const nonce = nodeText(getBinaryNodeChild(node, 'wa_ad_account_nonce'));
        if (!nonce) {
            return;
        }
        if (!nonceWaiter) {
            logger.debug('received a business token nonce without asking for it');
            return;
        }
        nonceWaiter(nonce);
        nonceWaiter = undefined;
    });
    const fetchNonce = async () => {
        let timer;
        // registered before the request: the push can arrive before the IQ result
        const pushed = new Promise((resolve, reject) => {
            nonceWaiter = resolve;
            timer = setTimeout(() => reject(new Boom('Timed out waiting for the business token nonce', { statusCode: 408 })), NONCE_TIMEOUT_MS);
        });
        pushed.catch(() => { });
        try {
            const result = await query(makeSilentNonceRequest());
            const status = getBinaryNodeChild(result, 'result')?.attrs.status;
            if (status === 'RecoveryRequired') {
                // the result attrs carry the recovery email; it stays
                // out of Boom.data, which callers log
                throw new Boom('Business access token recovery is required on the primary device', {
                    statusCode: 403,
                    data: { recoveryRequired: true }
                });
            }
            if (status !== 'Success') {
                throw new Boom('Unexpected business nonce response', { statusCode: 500, data: { status } });
            }
            return await pushed;
        }
        finally {
            clearTimeout(timer);
            nonceWaiter = undefined;
        }
    };
    const acquireToken = async () => {
        // WAWebFetchAdAccountToken retries once with a fresh nonce on INCORRECT_NONCE (432)
        for (let attempt = 0;; attempt++) {
            const nonce = await fetchNonce();
            try {
                return parseAccessTokenResponse(await query(makeAccessTokenRequest(nonce)));
            }
            catch (error) {
                if (attempt === 0 && error instanceof Boom && error.data === 432) {
                    logger.debug('business token nonce rejected, requesting a new one');
                    continue;
                }
                throw error;
            }
        }
    };
    const getAccessToken = async () => {
        if (cachedToken) {
            return cachedToken;
        }
        pendingToken ?? (pendingToken = acquireToken()
            .then(token => {
            cachedToken = token;
            return token;
        })
            .finally(() => {
            pendingToken = undefined;
        }));
        return pendingToken;
    };
    /** WAWebFetchAdAccountToken.markTokenAsInvalid, only if no newer token replaced it */
    const invalidateAccessToken = (token) => {
        if (cachedToken?.token === token.token) {
            cachedToken = undefined;
        }
    };
    /** WAWebRelayEnvironment's `facebook` network: JSON POST of access_token, doc_id, variables and locale */
    const sendGraphQL = async (docId, accessToken, variables) => {
        const headers = {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Origin: DEFAULT_ORIGIN,
            Referer: `${DEFAULT_ORIGIN}/`
        };
        const device = jidDecode(getMeId())?.device;
        if (device) {
            headers['X-WA-Device-ID'] = String(device);
        }
        const agent = config.fetchAgent;
        const response = await fetch(FACEBOOK_GRAPHQL_ENDPOINT, {
            method: 'POST',
            headers,
            body: JSON.stringify({ access_token: accessToken, doc_id: docId, variables, locale: 'en_US' }),
            dispatcher: config.options?.dispatcher ?? (typeof agent?.dispatch === 'function' ? agent : undefined),
            signal: AbortSignal.timeout(60000)
        });
        let body;
        try {
            body = (await response.json());
        }
        catch {
            body = undefined;
        }
        const errors = [...(body?.errors ?? []), ...(body?.error ? [body.error] : [])];
        if (!response.ok || errors.length) {
            const message = errors.map(err => sanitizeErrorText(err.message || `code ${err.code}`)).join(', ') || response.statusText;
            throw new Boom(`GraphQL server error: ${message}`, {
                statusCode: response.status >= 400 ? response.status : 400,
                // codes only (isFacebookGraphQLAuthError reads err.code):
                // full error objects can carry account payloads in
                // extensions/debug fields, and Boom.data gets logged
                data: { httpStatus: response.status, errors: errors.map(err => ({ code: err.code })) }
            });
        }
        if (body?.data === undefined || body.data === null) {
            throw new Boom('GraphQL response is missing data', {
                statusCode: 500,
                data: { httpStatus: response.status, bodyKeys: body && typeof body === 'object' ? Object.keys(body) : [] }
            });
        }
        return body.data;
    };
    /** Runs a catalog mutation, refreshing the token once on an auth failure like WA Web */
    const executeCatalogMutation = async (docId, input) => {
        for (let attempt = 0;; attempt++) {
            const token = await getAccessToken();
            try {
                return await sendGraphQL(docId, token.token, { input: { ...input, actor_id: token.actorId } });
            }
            catch (error) {
                if (isFacebookGraphQLAuthError(error)) {
                    invalidateAccessToken(token);
                    if (attempt === 0) {
                        logger.debug({ docId }, 'business access token rejected, fetching a new one');
                        continue;
                    }
                }
                throw error;
            }
        }
    };
    return { getAccessToken, invalidateAccessToken, executeCatalogMutation };
};

module.exports = {
  FACEBOOK_GRAPHQL_ENDPOINT,
  isFacebookGraphQLAuthError,
  makeSilentNonceRequest,
  makeAccessTokenRequest,
  parseAccessTokenResponse,
  makeBusinessGraphQLClient
}
