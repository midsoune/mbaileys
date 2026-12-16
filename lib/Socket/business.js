"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const fs_1 = require("fs")
const Utils_1 = require("../Utils")
const WABinary_1 = require("../WABinary")
const business_1 = require("../Utils/business")
const generic_utils_1 = require("../WABinary/generic-utils")
const messages_recv_1 = require("./messages-recv")
const Types_1 = require("../Types")
const mex_1 = require("./mex")
const boom_1 = require("@hapi/boom")
const business_graphql_1 = require("./business-graphql")

const makeBusinessSocket = (config) => {
    const sock = messages_recv_1.makeMessagesRecvSocket(config)
    const { authState, query, waUploadToServer, generateMessageTag, ws } = sock
    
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
                            attrs: { id: String(fbid), op: 'update', token: meta_hmac, ts: String(ts) }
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
    // The server no longer answers the old w:biz:catalog IQ; use WA Web's MEX query
    const getCatalog = async ({ jid, limit, cursor }) => {
        const response = await mex_1.executeWMexQuery({
            request: {
                product_catalog: {
                    jid: catalogJid(jid),
                    allow_shop_source: 'ALLOWSHOPSOURCE_TRUE',
                    width: '100',
                    height: '100',
                    limit: String(limit || 10),
                    ...(cursor ? { after: cursor } : {})
                }
            }
        }, Types_1.QueryIds.CATALOG, Types_1.XWAPaths.xwa_product_catalog_get_product_catalog, query, generateMessageTag)
        return business_1.parseCatalogGraphQL(response)
    }
    const getCollections = async (jid, limit = 51) => {
        const response = await mex_1.executeWMexQuery({
            request: {
                collections: {
                    biz_jid: catalogJid(jid),
                    collection_limit: String(limit),
                    item_limit: String(limit),
                    width: '100',
                    height: '100'
                }
            }
        }, Types_1.QueryIds.CATALOG_COLLECTIONS, Types_1.XWAPaths.xwa_product_catalog_get_collections, query, generateMessageTag)
        return business_1.parseCollectionsGraphQL(response)
    }
    
    const getOrderDetails = async (orderId, tokenBase64) => {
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
    
    // Catalog writes go to Facebook's GraphQL API (#3130); the old
    // w:biz:catalog IQs no longer get answers.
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
        updateBussinesProfile,
        updateCoverPhoto,
        removeCoverPhoto
    }
}

module.exports = {
  makeBusinessSocket
}