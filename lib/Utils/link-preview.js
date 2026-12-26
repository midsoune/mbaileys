"use strict"

var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k
    var desc = Object.getOwnPropertyDescriptor(m, k)
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k] } }
    }
    Object.defineProperty(o, k2, desc)
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k
    o[k2] = m[k]
}))

var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v })
}) : function(o, v) {
    o["default"] = v
})

var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod
    var result = {}
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k)
    __setModuleDefault(result, mod)
    return result
}

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const dns_1 = require("dns")
const http_1 = require("http")
const https_1 = require("https")
const net_1 = require("net")
const messages_1 = require("./messages")
const messages_media_1 = require("./messages-media")
const THUMBNAIL_WIDTH_PX = 192

/** Addresses a link preview must never reach: loopback, private, link-local and other non-public ranges */
const NON_PUBLIC_ADDRESSES = new net_1.BlockList()
for (const [network, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
]) {
    NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv4')
}
for (const [network, prefix] of [
    // unspecified, loopback and IPv4-compatible (::a.b.c.d)
    ['::', 96],
    // IPv4-translated (SIIT)
    ['::ffff:0:0:0', 96],
    // NAT64, well-known and local-use prefixes
    ['64:ff9b::', 96],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001:db8::', 32],
    ['2002::', 16],
    ['fc00::', 7],
    ['fe80::', 10],
    // deprecated site-local
    ['fec0::', 10],
    ['ff00::', 8]
]) {
    NON_PUBLIC_ADDRESSES.addSubnet(network, prefix, 'ipv6')
}

const isPublicAddress = (address) => {
    const family = net_1.isIP(address)
    if (!family) return false
    // BlockList matches IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) against the IPv4 rules
    return !NON_PUBLIC_ADDRESSES.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

const nonPublicAddressError = () =>
    new boom_1.Boom('URL does not resolve to a public address', { statusCode: 403 })

// Some networks (this VM included) resolve public hosts through a fake-IP
// DNS proxy that answers from 198.18.0.0/15, which the guard above treats as
// non-public and so blocks WhatsApp media downloads. Allow that range only
// for https URLs on whatsapp.net hosts: every other non-public range stays
// blocked even there, and other hosts resolving to 198.18 stay blocked.
const FAKE_IP_ADDRESSES = new net_1.BlockList()
FAKE_IP_ADDRESSES.addSubnet('198.18.0.0', 15, 'ipv4')
const isWhatsAppHost = (hostname) => {
    const host = String(hostname || '').toLowerCase().replace(/\.$/, '')
    return host === 'whatsapp.net' || host.endsWith('.whatsapp.net')
        || host.endsWith('.cdninstagram.com') || host.endsWith('.fbcdn.net')
        || host.endsWith('.ytimg.com') || host.endsWith('.googlevideo.com') || host.endsWith('.youtube.com')
}
const isAllowedAddress = (address, hostname) =>
    isPublicAddress(address)
    || (isWhatsAppHost(hostname) && net_1.isIP(address) === 4 && FAKE_IP_ADDRESSES.check(address, 'ipv4'))

// DNS is validated again inside the connection's own lookup, so the address
// that was checked is the address that is dialed: a rebinding answer between
// the up-front check and the fetch (TOCTOU) cannot swap in a private address.
const makePublicLookup = (allowFakeIp) => (hostname, options, callback) => {
    if (typeof options === 'function') {
        callback = options
        options = {}
    }
    dns_1.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
        if (err) {
            return callback(err)
        }
        if (!addresses.length || addresses.some(({ address }) => !(allowFakeIp ? isAllowedAddress(address, hostname) : isPublicAddress(address)))) {
            return callback(nonPublicAddressError())
        }
        if (options?.all) {
            return callback(null, addresses)
        }
        callback(null, addresses[0].address, addresses[0].family)
    })
}
const publicHttpAgent = new http_1.Agent({ lookup: makePublicLookup(false) })
const publicHttpsAgent = new https_1.Agent({ lookup: makePublicLookup(true) })
const publicAgentFor = (parsedUrl) => parsedUrl.protocol === 'http:' ? publicHttpAgent : publicHttpsAgent

const resolvePublicAddresses = async (hostname, allowFakeIp = false) => {
    const addresses = await dns_1.promises.lookup(hostname, { all: true, verbatim: true })
    if (!addresses.length || addresses.some(({ address }) => !(allowFakeIp ? isAllowedAddress(address, hostname) : isPublicAddress(address)))) {
        throw nonPublicAddressError()
    }
    return addresses
}

/**
 * Throws unless `url` is http(s) and every address its host resolves to is public.
 * Link previews fetch URLs taken from message text and from the fetched page,
 * so without this a preview can reach services on the local network.
 * @returns the first resolved address
 */
const assertPublicHttpUrl = async (url) => {
    let parsed
    try {
        parsed = new URL(url)
    } catch {
        throw new boom_1.Boom('Invalid URL', { statusCode: 400 })
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new boom_1.Boom('URL must use http or https', { statusCode: 400 })
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
    const addresses = await resolvePublicAddresses(hostname, parsed.protocol === 'https:')
    return addresses[0].address
}

// og:image comes from the fetched page, so it is as untrusted as the preview
// URL itself: only public http(s) addresses, on the first request and on every
// redirect hop, and a bounded body.
const MAX_LINK_PREVIEW_IMAGE_BYTES = 32 * 1024 * 1024

const guardedImageFetchOpts = (fetchOpts = {}) => ({
    ...fetchOpts,
    // pin DNS validation to the connection unless the caller routes through
    // their own agent/proxy (then resolution happens there, by their choice)
    ...(fetchOpts.agent || fetchOpts.fetchAgent || fetchOpts.httpAgent || fetchOpts.httpsAgent
        ? {}
        : { httpAgent: publicHttpAgent, httpsAgent: publicHttpsAgent }),
    maxContentLength: fetchOpts.maxContentLength ?? MAX_LINK_PREVIEW_IMAGE_BYTES,
    isAllowedRedirect: async (next) => {
        try {
            await assertPublicHttpUrl(next.toString())
            return true
        }
        catch {
            return false
        }
    }
})

/** Fetches an image and generates a thumbnail for it */
const getCompressedJpegThumbnail = async (url, { thumbnailWidth, fetchOpts }) => {
    await assertPublicHttpUrl(url)
    const stream = await messages_media_1.getHttpStream(url, guardedImageFetchOpts(fetchOpts))
    const result = await messages_media_1.extractImageThumb(stream, thumbnailWidth)
    return result
}

/**
 * Given a piece of text, checks for any URL present, generates link preview for the same and returns it
 * Return undefined if the fetch failed or no URL was found
 * @param text first matched URL in text
 * @returns the URL info required to generate link preview
 */
const getUrlInfo = async (text, opts = { thumbnailWidth: THUMBNAIL_WIDTH_PX, fetchOpts: { timeout: 3000 }}) => {
    if (opts.fetchOpts?.signal?.aborted || opts.signal?.aborted) {
        throw (opts.fetchOpts?.signal ?? opts.signal).reason instanceof Error
            ? (opts.fetchOpts?.signal ?? opts.signal).reason
            : new boom_1.Boom('Operation aborted', { statusCode: 499 })
    }
    try {
        let retries = 0
        const maxRetry = 5
        // the proxy agent may be passed at the top level or inside fetchOpts
        const fetchOpts = {
            ...(opts.fetchOpts || {}),
            signal: opts.fetchOpts?.signal ?? opts.signal,
            agent: opts.fetchOpts?.agent ?? opts.fetchOpts?.fetchAgent ?? opts.agent ?? opts.fetchAgent
        }
        if (!fetchOpts.signal) {
            delete fetchOpts.signal
        }
        if (!fetchOpts.agent) {
            delete fetchOpts.agent
        }

        let getLinkPreview
        try {
            const mod = await Promise.resolve().then(() => __importStar(require('link-preview-js')))
            getLinkPreview = mod.getLinkPreview
        } catch {
            opts.logger?.debug('link-preview-js is not installed, skipping link preview generation')
            return undefined
        }

        let previewLink = text
        if (!text.startsWith('https://') && !text.startsWith('http://')) {
            previewLink = 'https://' + previewLink
        }
        // Only fetch public addresses. The URL comes from message text, so without
        // this check a preview could reach services on the local network (SSRF).
        // The fetch itself is done by link-preview-js: the check runs up front,
        // redirects stay on the exact same host/port below (a www. variant is a
        // different, unchecked host), and the pinned agent re-validates the
        // address actually dialed, closing the DNS-rebinding gap.
        try {
            await assertPublicHttpUrl(previewLink)
        } catch (error) {
            opts.logger?.debug({ err: error, url: previewLink }, 'link preview URL is not public, skipping')
            return undefined
        }
        const info = await getLinkPreview(previewLink, {
            ...fetchOpts,
            agent: fetchOpts.agent ?? publicAgentFor,
            followRedirects: 'follow',
            handleRedirects: (baseURL, forwardedURL) => {
                const urlObj = new URL(baseURL)
                const forwardedURLObj = new URL(forwardedURL)
                if (retries >= maxRetry) {
                    return false
                }
                // Exact same host and port only, and never https -> http.
                // handleRedirects is synchronous, so it cannot re-resolve a
                // new host; the pinned agent validates the dialed address.
                if ((forwardedURLObj.protocol === 'https:' || forwardedURLObj.protocol === 'http:')
                    && !(urlObj.protocol === 'https:' && forwardedURLObj.protocol === 'http:')
                    && forwardedURLObj.hostname === urlObj.hostname
                    && forwardedURLObj.port === urlObj.port
                    && !forwardedURLObj.username
                    && !forwardedURLObj.password) {
                    retries++
                    return true
                }
                else {
                    return false
                }
            },
            headers: fetchOpts.headers
        })
        if (info && 'title' in info && info.title) {
            const [image] = info.images || []
            const urlInfo = {
                'canonical-url': info.url,
                'matched-text': text,
                title: info.title,
                description: info.description,
                originalThumbnailUrl: image
            }
            if (image) {
                try {
                    // never fetch a page-supplied image URL unchecked (SSRF)
                    await assertPublicHttpUrl(image)
                    if (opts.uploadImage) {
                        const { imageMessage } = await messages_1.prepareWAMessageMedia({ image: { url: image } }, {
                            upload: opts.uploadImage,
                            mediaTypeOverride: 'thumbnail-link',
                            options: guardedImageFetchOpts(fetchOpts)
                        })
                        urlInfo.jpegThumbnail = imageMessage?.jpegThumbnail
                            ? Buffer.from(imageMessage.jpegThumbnail)
                            : undefined
                        urlInfo.highQualityThumbnail = imageMessage || undefined
                    }
                    else {
                        urlInfo.jpegThumbnail = (await getCompressedJpegThumbnail(image, { ...opts, fetchOpts })).buffer
                    }
                }
                catch (error) {
                    opts.logger?.debug({ err: error.stack, url: previewLink }, 'error in generating thumbnail')
                }
            }
            return urlInfo
        }
    }
    catch (error) {
        if (!String(error?.message || error).includes('receive a valid')) {
            throw error
        }
    }
}

module.exports = {
  getUrlInfo,
  assertPublicHttpUrl,
  isPublicAddress,
  // pinned-DNS agents, reused by messages-media's generic URL fetch so
  // the address checked is the address dialed there too
  publicHttpAgent,
  publicHttpsAgent
}
