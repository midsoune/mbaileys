"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const fs_1 = require("fs")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const business_1 = require("../Utils/business")
const generic_utils_1 = require("../WABinary/generic-utils")
const messages_recv_1 = require("./messages-recv")
const Types_1 = require("../Types")
const boom_1 = require("@hapi/boom")
const business_graphql_1 = require("./business-graphql")
const business_categories_1 = require("../Utils/business-categories")

const makeBusinessSocket = (config) => {
    const sock = messages_recv_1.makeMessagesRecvSocket(config)
    const { authState, query, waUploadToServer, ws } = sock
    
    const updateBussinesProfile = async (args) => {
        const node = []
        const simpleFields = ['address', 'email', 'description']
        
        node.push(...simpleFields
            .filter(key => args[key])
            .map(key => ({
            tag: key,
            attrs: {},
            content: args[key]
        })))
        
        if (args.websites) {
        	
            node.push(...args.websites.map(website => ({
                tag: 'website',
                attrs: {},
                content: website
            })))
        }
        
        if (Array.isArray(args.categories)) {
            const ids = [...new Set(args.categories
                .map(c => String(c && typeof c === 'object' ? c.id : c).trim())
                .filter(id => /^\d+$/.test(id)))]
            if (ids.length) {
                node.push({
                    tag: 'categories',
                    attrs: {},
                    content: ids.map(id => ({ tag: 'category', attrs: { id } }))
                })
            }
        }
        
        if (args.hours) {
        	
            node.push({
                tag: 'business_hours',
                attrs: { timezone: args.hours.timezone },
                content: args.hours.days.map(config => {
                    const base = {
                        tag: 'business_hours_config',
                        attrs: { day_of_week: config.day, mode: config.mode }
                    }
                    
                    if (config.mode === 'specific_hours') {
                        return {
                            ...base,
                            attrs: {
                                ...base.attrs,
                                open_time: config.openTimeInMinutes,
                                close_time: config.closeTimeInMinutes
                            }
                        }
                    }
                    
                    return base
                })
            })
        }
        
        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:biz'
            },
            content: [
                {
                    tag: 'business_profile',
                    attrs: {
                        v: '3',
                        mutation_type: 'delta'
                    },
                    content: node
                }
            ]
        })
        
        return result
    }
    
    // WA Web w:biz features (smax_id 139): BB Pro / marketing messages eligibility
    const getBusinessFeatures = async ({ bbPro = true, marketingMessages = true } = {}) => {
        const attrs = {}
        if (bbPro) attrs.bb_pro = 'true'
        if (marketingMessages) attrs.marketing_messages = 'true'
        if (!Object.keys(attrs).length) {
            throw new boom_1.Boom('getBusinessFeatures needs bbPro and/or marketingMessages', { statusCode: 400 })
        }
        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'w:biz',
                smax_id: '139'
            },
            content: [{ tag: 'features', attrs }]
        })
        return business_1.parseBusinessFeaturesNode(result)
    }

    // People who opted out of this business account's messages
    const getOptOutList = async () => {
        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'optoutlist'
            }
        })
        return business_1.parseOptOutListNode(result)
    }

    const updateCoverPhoto = async (photo) => {
        const { fileSha256, filePath } = await Utils_1.getRawMediaUploadData(photo, 'biz-cover-photo')
        const fileSha256B64 = fileSha256.toString('base64')
        
        let meta_hmac, fbid, ts
        try {
            ({ meta_hmac, fbid, ts } = await waUploadToServer(filePath, {
                fileEncSha256B64: fileSha256B64,
                mediaType: 'biz-cover-photo'
            }))
        }
        finally {
            await fs_1.promises.unlink(filePath).catch(() => { })
        }
        // fbid is a string (#3335, 64-bit ID kept lossless); a receipt
        // without it cannot be applied, fail here instead of sending
        // id="undefined" to the profile IQ
        if (!fbid || !meta_hmac || ts === undefined) {
            throw new boom_1.Boom('Cover photo upload returned an incomplete receipt', { statusCode: 502 })
        }
        
        await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:biz'
            },
            content: [
                {
                    tag: 'business_profile',
                    attrs: {
                        v: '3',
                        mutation_type: 'delta'
                    },
                    content: [
                        {
                            tag: 'cover_photo',
                            attrs: { id: fbid, op: 'update', token: meta_hmac, ts: String(ts) }
                        }
                    ]
                }
            ]
        })
        
        return fbid
    }
    
    const removeCoverPhoto = async (id) => {
        return await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'w:biz'
            },
            content: [
                {
                    tag: 'business_profile',
                    attrs: {
                        v: '3',
                        mutation_type: 'delta'
                    },
                    content: [
                        {
                            tag: 'cover_photo',
                            attrs: { op: 'delete', id }
                        }
                    ]
                }
            ]
        })
    }
    
    // The catalog owner as WA Web addresses it: the LID when known
    const catalogJid = (jid) => WABinary_1.jidNormalizedUser(jid || authState.creds.me?.lid || authState.creds.me?.id)
    // Mirrors WAWebUserUtils.isMeAccount: matches either our PN or our LID (#3257)
    const isOwnCatalogJid = (jid) => {
        if (!jid) {
            return true
        }
        const target = WABinary_1.jidNormalizedUser(jid)
        const me = authState.creds.me
        return (!!me?.id && target === WABinary_1.jidNormalizedUser(me.id)) || (!!me?.lid && target === WABinary_1.jidNormalizedUser(me.lid))
    }
    const ownCatalogJid = (jid) => WABinary_1.jidNormalizedUser(authState.creds.me?.lid || jid || authState.creds.me?.id)
    // WAWebQueryProductCollections treats code 2498052 as a catalog with no collections
    const isNoCollectionsError = (error) => {
        const errors = error instanceof boom_1.Boom && error.data?.errors
        return !!errors && errors.length > 0 && errors.every(err => err.code === 2498052)
    }
    // Fetches a business's products the way WA Web does (WAWebQueryCatalog, #3257):
    // own catalog queries go to Facebook GraphQL with the ad account token; other
    // businesses go to graph.whatsapp.com/graphql/catalog. Live-untested (Business account).
    const getCatalog = async ({ jid, limit, cursor } = {}) => {
        const productCatalog = {
            width: '100',
            height: '100',
            limit: String(limit || 10),
            ...(cursor ? { after: cursor } : {})
        }
        if (isOwnCatalogJid(jid)) {
            const response = await businessGraphQL.executeCatalogOwnerQuery(Types_1.QueryIds.CATALOG_FETCH_OWN, {
                product_catalog: {
                    ...productCatalog,
                    jid: ownCatalogJid(jid),
                    allow_shop_source: false
                },
                platform: 'WEB'
            })
            return business_1.parseCatalogGraphQL(response.xfb_whatsapp_catalog ?? null)
        }
        const response = await businessGraphQL.executeCatalogQuery(Types_1.QueryIds.CATALOG, {
            product_catalog: {
                ...productCatalog,
                jid: catalogJid(jid),
                allow_shop_source: 'ALLOWSHOPSOURCE_FALSE'
            }
        })
        return business_1.parseCatalogGraphQL(response.xwa_product_catalog_get_product_catalog ?? null)
    }
    // Fetches a business's collections the way WA Web does (WAWebQueryProductCollections, #3257)
    const getCollections = async (jid, limit = 51) => {
        const collections = {
            collection_limit: String(limit),
            item_limit: String(limit),
            width: '100',
            height: '100'
        }
        try {
            if (isOwnCatalogJid(jid)) {
                const response = await businessGraphQL.executeCatalogOwnerQuery(Types_1.QueryIds.CATALOG_COLLECTIONS_FETCH_OWN, {
                    collections: {
                        ...collections,
                        biz_jid: ownCatalogJid(jid)
                    }
                })
                return business_1.parseCollectionsGraphQL(response.xfb_whatsapp_catalog_collections ?? null)
            }
            const response = await businessGraphQL.executeCatalogQuery(Types_1.QueryIds.CATALOG_COLLECTIONS, {
                collections: {
                    ...collections,
                    biz_jid: catalogJid(jid)
                }
            })
            return business_1.parseCollectionsGraphQL(response.xwa_product_catalog_get_collections ?? null)
        }
        catch (error) {
            if (isNoCollectionsError(error)) {
                return { collections: [] }
            }
            throw error
        }
    }
    
    const getOrderDetails = async (orderId, tokenBase64, sellerJid) => {
        // With a sellerJid (orderMessage.sellerJid), WA Web uses
        // WAWebBizQueryOrderJobQuery over catalog GraphQL (#3257);
        // without one, keep the legacy fb:thrift_iq lookup below.
        if (sellerJid) {
            const response = await businessGraphQL.executeCatalogQuery(Types_1.QueryIds.ORDER_GET, {
                order: {
                    jid: WABinary_1.jidNormalizedUser(sellerJid),
                    token: { sensitive_string_value: tokenBase64 },
                    id: orderId,
                    image_dimensions: productImageDimensions
                }
            })
            return business_1.parseOrderDetailsGraphQL(response.xwa_checkout_get_order_info ?? null)
        }

        const result = await query({
            tag: 'iq',
            attrs: {
                to: WABinary_1.S_WHATSAPP_NET,
                type: 'get',
                xmlns: 'fb:thrift_iq',
                'smax_id': '5'
            },
            content: [
                {
                    tag: 'order',
                    attrs: {
                        op: 'get',
                        id: orderId
                    },
                    content: [
                        {
                            tag: 'image_dimensions',
                            attrs: {},
                            content: [
                                {
                                    tag: 'width',
                                    attrs: {},
                                    content: Buffer.from('100')
                                },
                                {
                                    tag: 'height',
                                    attrs: {},
                                    content: Buffer.from('100')
                                }
                            ]
                        },
                        {
                            tag: 'token',
                            attrs: {},
                            content: Buffer.from(tokenBase64)
                        }
                    ]
                }
            ]
        })
        
        return business_1.parseOrderDetailsNode(result)
    }
    
    // Catalog reads/writes go to GraphQL (#3130 writes, #3257 reads); the
    // old w:biz:catalog IQs and MEX catalog queries no longer get answers.
    // Defined after getCatalog/getCollections/getOrderDetails above, which
    // only call it once the socket is built.
    const businessGraphQL = business_graphql_1.makeBusinessGraphQLClient({
        query,
        ws,
        getMeId: () => authState.creds.me?.id,
        logger: config.logger,
        config
    })
    const productImageDimensions = { width: 100, height: 100 }
    const parseProductMutation = (product, root) => {
        if (!product?.id) {
            throw new boom_1.Boom(`Unexpected ${root} response, product is missing`, { statusCode: 500 })
        }
        return business_1.parseProductGraphQL(product)
    }
    const productUpdate = async (productId, update) => {
        update = await business_1.uploadingNecessaryImagesOfProduct(update, waUploadToServer)
        const response = await businessGraphQL.executeCatalogMutation(
            Types_1.QueryIds.CATALOG_EDIT_PRODUCT,
            { product: { biz_jid: catalogJid(), product_id: productId, ...productImageDimensions, product_info: business_1.toProductGraphQLInput(update) } }
        )
        return parseProductMutation(response.xfb_whatsapp_catalog_edit_product?.product, 'xfb_whatsapp_catalog_edit_product')
    }
    const productCreate = async (create) => {
        create.isHidden = !!create.isHidden
        create = await business_1.uploadingNecessaryImagesOfProduct(create, waUploadToServer)
        const response = await businessGraphQL.executeCatalogMutation(
            Types_1.QueryIds.CATALOG_ADD_PRODUCT,
            { product: { biz_jid: catalogJid(), ...productImageDimensions, product_info: business_1.toProductGraphQLInput(create) } }
        )
        return parseProductMutation(response.xfb_whatsapp_catalog_add_product?.product, 'xfb_whatsapp_catalog_add_product')
    }
    const productDelete = async (productIds) => {
        const response = await businessGraphQL.executeCatalogMutation(
            Types_1.QueryIds.CATALOG_DELETE_PRODUCT,
            { biz_jid: catalogJid(), product_ids: productIds }
        )
        const deleted = response.xfb_whatsapp_catalog_delete_product?.deleted_count
        if (typeof deleted !== 'number') {
            throw new boom_1.Boom('Unexpected xfb_whatsapp_catalog_delete_product response, deleted_count is missing', { statusCode: 500 })
        }
        return { deleted }
    }
    return {
        ...sock,
        logger: config.logger,
        getOrderDetails,
        getCatalog,
        getCollections,
        productCreate,
        productDelete,
        productUpdate, 
        updateBusinessProfile: updateBussinesProfile,
        // Deprecated misspelling (since 7.7.0, removal not before 8.0.0): use updateBusinessProfile.
        updateBussinesProfile,
        searchBusinessCategories: business_categories_1.searchBusinessCategories,
        getBusinessCategoryName: business_categories_1.getBusinessCategoryName,
        updateCoverPhoto,
        removeCoverPhoto,
        getBusinessFeatures,
        getOptOutList
    }
}

module.exports = {
  makeBusinessSocket
}