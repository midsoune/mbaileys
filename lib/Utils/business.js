"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const boom_1 = require("@hapi/boom")
const events_1 = require("events")
const crypto_1 = require("crypto")
const path_1 = require("path")
const os_1 = require("os")
const fs_1 = require("fs")
const WABinary_1 = require("../WABinary")
const messages_media_1 = require("./messages-media")
const logger_1 = require("./logger")

const parseOrderDetailsNode = (node) => {
    const orderNode = WABinary_1.getBinaryNodeChild(node, 'order')
    const products = WABinary_1.getBinaryNodeChildren(orderNode, 'product').map(productNode => {
        const imageNode = WABinary_1.getBinaryNodeChild(productNode, 'image')
        return {
            id: WABinary_1.getBinaryNodeChildString(productNode, 'id'),
            name: WABinary_1.getBinaryNodeChildString(productNode, 'name'),
            imageUrl: WABinary_1.getBinaryNodeChildString(imageNode, 'url'),
            price: +WABinary_1.getBinaryNodeChildString(productNode, 'price'),
            currency: WABinary_1.getBinaryNodeChildString(productNode, 'currency'),
            quantity: +WABinary_1.getBinaryNodeChildString(productNode, 'quantity')
        }
    })
    const priceNode = WABinary_1.getBinaryNodeChild(orderNode, 'price')
    const orderDetails = {
        price: {
            total: +WABinary_1.getBinaryNodeChildString(priceNode, 'total'),
            currency: WABinary_1.getBinaryNodeChildString(priceNode, 'currency'),
        },
        products
    }
    return orderDetails
}

/**
 * Uploads images not already uploaded to WA's servers
 */
async function uploadingNecessaryImagesOfProduct(product, waUploadToServer, timeoutMs = 30000) {
    product = {
        ...product,
        images: product.images ? await uploadingNecessaryImages(product.images, waUploadToServer, timeoutMs) : product.images
    }
    return product
}

/**
 * Uploads images not already uploaded to WA's servers
 */
const MAX_CATALOG_IMAGES = 100
const CATALOG_IMAGE_CONCURRENCY = 4
const MAX_CATALOG_IMAGE_BYTES = 32 * 1024 * 1024

const uploadingNecessaryImages = async (images, waUploadToServer, timeoutMs = 30000) => {
    if (!Array.isArray(images)) {
        throw new boom_1.Boom('product images must be an array', { statusCode: 400 })
    }
    if (images.length > MAX_CATALOG_IMAGES) {
        throw new boom_1.Boom(`product supports at most ${MAX_CATALOG_IMAGES} images`, { statusCode: 400 })
    }
    // F23: bounded concurrency -- Promise.all over every image opened
    // every stream/tmp file at once. Order is preserved; first failure
    // stops new work (in-flight uploads settle).
    const results = new Array(images.length)
    let nextIndex = 0
    let failure
    const worker = async () => {
        while (!failure && nextIndex < images.length) {
            const index = nextIndex++
            try {
                results[index] = await uploadOneCatalogImage(images[index], waUploadToServer, timeoutMs)
            }
            catch (error) {
                failure ??= error
            }
        }
    }
    await Promise.all(
        Array.from({ length: Math.min(CATALOG_IMAGE_CONCURRENCY, images.length) }, worker))
    if (failure) throw failure
    return results
}

const uploadOneCatalogImage = async (img, waUploadToServer, timeoutMs) => {
        if ('url' in img) {
            const url = img.url.toString()
            // Already-uploaded only when the URL really is https on
            // whatsapp.net itself: a substring check also matches
            // evil.whatsapp.net.attacker.com and attacker@whatsapp.net@evil.
            let parsed
            try { parsed = new URL(url) } catch { parsed = undefined }
            const hostname = parsed?.hostname.toLowerCase() || ''
            if (parsed?.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port
                && (hostname === 'whatsapp.net' || hostname.endsWith('.whatsapp.net'))) {
                return { url }
            }
        }
        const { stream } = await messages_media_1.getStream(img, { maxContentLength: MAX_CATALOG_IMAGE_BYTES })
        const hasher = crypto_1.createHash('sha256')
        // Unpredictable name, created O_EXCL: a pre-planted symlink at a
        // guessable tmp path must not redirect the write.
        const filePath = path_1.join(os_1.tmpdir(), 'img-' + crypto_1.randomBytes(16).toString('hex'))
        const encFileWriteStream = fs_1.createWriteStream(filePath, { flags: 'wx', mode: 0o600 })
        // F23: a write error (disk full) with no 'error' listener either
        // crashed the process or hung the drain wait forever
        const writeFailed = new Promise((_, reject) => {
            encFileWriteStream.once('error', reject)
        })
        writeFailed.catch(() => {})
        try {
            for await (const block of stream) {
                hasher.update(block)
                if (!encFileWriteStream.write(block)) {
                    await Promise.race([events_1.once(encFileWriteStream, 'drain'), writeFailed])
                }
            }
            // the file must be complete on disk before the upload reads it
            encFileWriteStream.end()
            await Promise.race([events_1.once(encFileWriteStream, 'finish'), writeFailed])
            const sha = hasher.digest('base64')
            const { directPath } = await waUploadToServer(filePath, {
                mediaType: 'product-catalog-image',
                fileEncSha256B64: sha,
                timeoutMs
            })
            return { url: messages_media_1.getUrlFromDirectPath(directPath) }
        }
        finally {
            stream.destroy()
            encFileWriteStream.destroy()
            await fs_1.promises
                .unlink(filePath)
                .catch(err => logger_1.default.warn({ err }, 'Error deleting temporary catalog image'))
        }
}

const isTrue = (value) => value === true || value === 'true' || value === 'TRUE' || value === 'ISHIDDEN_TRUE'
const parseProductGraphQL = (product) => {
    const image = product.media?.images?.[0]
    return {
        id: product.id,
        imageUrls: {
            requested: image?.request_image_url ?? '',
            original: image?.original_image_url ?? ''
        },
        reviewStatus: { whatsapp: product.status_info?.status ?? '' },
        availability: 'in stock',
        name: product.name ?? '',
        retailerId: product.retailer_id ?? undefined,
        code: product.retailer_id ?? undefined,
        url: product.url ?? undefined,
        description: product.description ?? '',
        // GraphQL price is in thousandths: 1000 = 1.00 (verified live: raw 29000 displays 29.00)
        price: Number(product.price ?? 0) / 1000,
        currency: product.currency ?? '',
        isHidden: isTrue(product.is_hidden)
    }
}
const parseCatalogGraphQL = (response) => {
    const catalog = response?.product_catalog
    return {
        products: (catalog?.products ?? []).map(parseProductGraphQL),
        nextPageCursor: catalog?.paging?.after || undefined
    }
}
const parseCollectionsGraphQL = (response) => ({
    collections: (response?.collections ?? []).map(collection => ({
        id: collection.id,
        name: collection.name ?? '',
        products: (collection.products ?? []).map(parseProductGraphQL),
        status: {
            status: collection.status_info?.status ?? '',
            canAppeal: isTrue(collection.status_info?.can_appeal)
        }
    }))
})

/** Parses WAWebBizQueryOrderJobQuery (`xwa_checkout_get_order_info`, #3257) */
const parseOrderDetailsGraphQL = (response) => {
    const order = response?.order
    if (!order) {
        throw new boom_1.Boom('Unexpected xwa_checkout_get_order_info response, order is missing', { statusCode: 500 })
    }
    return {
        price: {
            total: Number(order.price_details?.total_amount ?? 0) / 1000,
            currency: order.price_details?.currency ?? ''
        },
        products: (order.products ?? []).map(product => ({
            id: product.id,
            name: product.name ?? '',
            imageUrl: product.media?.images?.[0]?.request_image_url ?? '',
            price: Number(product.price ?? 0) / 1000,
            currency: product.currency ?? '',
            quantity: Number(product.quantity ?? 0)
        }))
    }
}

/** Builds `product_info` for the catalog add/edit GraphQL mutations (#3130) */
const toProductGraphQLInput = (product) => {
    const image = product.images.map(img => {
        if (!('url' in img)) {
            throw new boom_1.Boom('Expected img for product to already be uploaded', { statusCode: 400 })
        }
        return { url: img.url.toString() }
    })
    const info = { name: product.name, media: { image } }
    if (typeof product.isHidden !== 'undefined') info.is_hidden = product.isHidden
    if (product.description) info.description = product.description
    if (product.url) info.url = product.url
    const retailerId = product.retailerId ?? product.code ?? product.sku
    if (retailerId) info.retailer_id = retailerId
    if (typeof product.price !== 'undefined' && product.price !== null) {
        info.currency = product.currency
        // price is in major units (1 = 1.00); GraphQL wants thousandths
        info.price = String(Math.round(Number(product.price) * 1000))
    }
    if ('originCountryCode' in product) {
        if (typeof product.originCountryCode === 'undefined') {
            info.compliance_category = 'COUNTRY_ORIGIN_EXEMPT'
        } else {
            info.compliance_info = { country_code_origin: product.originCountryCode }
        }
    }
    return info
}

/** Parses w:biz features (smax_id 139): one child per feature, status attr */
const parseBusinessFeaturesNode = (node) => {
    const features = {}
    const children = Array.isArray(node?.content) ? node.content : []
    for (const child of children) {
        if (!child?.tag) continue
        const status = child.attrs?.status
        features[child.tag] = {
            ...(child.attrs || {}),
            status,
            eligible: status === 'SUCCESS'
        }
    }
    return {
        bbPro: features.bb_pro,
        marketingMessages: features.marketing_messages,
        features
    }
}

/** Parses optoutlist result: <list dhash><item jid/></list> (empty list has no children) */
const parseOptOutListNode = (node) => {
    const listNode = WABinary_1.getBinaryNodeChild(node, 'list') || node
    const children = Array.isArray(listNode?.content) ? listNode.content : []
    const items = children
        .filter(child => child?.tag)
        .map(child => {
            const content = Buffer.isBuffer(child.content) ? child.content.toString() : child.content
            const jid = child.attrs?.jid || child.attrs?.user || (typeof content === 'string' && content.includes('@') ? content : undefined)
            return { ...(child.attrs || {}), ...(jid ? { jid } : {}) }
        })
    return {
        dhash: listNode?.attrs?.dhash,
        list: items.map(item => item.jid).filter(Boolean),
        items
    }
}

module.exports = {
  toProductGraphQLInput,
  parseProductGraphQL,
  parseCatalogGraphQL,
  parseCollectionsGraphQL,
  parseOrderDetailsNode,
  parseOrderDetailsGraphQL,
  uploadingNecessaryImagesOfProduct,
  parseBusinessFeaturesNode,
  parseOptOutListNode,
}