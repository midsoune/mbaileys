"use strict"
Object.defineProperty(exports,"__esModule",{value:true})
const {executeWMexQuery}=require('./mex')
const {USyncQuery}=require('../WAUSync/USyncQuery')
const IDS={
 eventCreate:'29484204027929542',eventGet:'29363136090034427',eventUpdate:'40284114741201878',eventDelete:'28495617843470831',eventList:'30010296588553636',eventRsvp:'29227982660226602',eventAddInvitations:'29676492058651227',eventRemoveInvitations:'29314053574925399',eventJoinLink:'29516190414667747',eventLeave:'40086372971011214',eventLinkGet:'29279192645010802',eventLinkInvalidate:'40073877888927531',eventLinkRotate:'29967378199535556',eventLinkPreview:'40333290082982887',eventReconcile:'26914147061616374',eventPlaceSearch:'29474105825541283',eventPresetCovers:'28576224488725983',
 subgroups:'9935467776504344',subgroupSuggestions:'23972005349071865',subgroupCount:'24079399904996141',transferOwnership:'29643783178598899',
 domainPreview:'9849510985088294',starIncrement:'29297669133230872',starDecrement:'29205792952420958',aiLabel:'27909718265289596',paidLabel:'26102375079404865',
 shimlinks:'24491258413796282',priceTiers:'25362864436721857',addressAutocomplete:'34963438739971331',createOrder:'26486627094287046',
 contactDiscovery:'29259231387032955',privacyFeatures:'29205276772462415'
}
const PATHS={
 eventCreate:'xwa_event_create',eventGet:'xwa_event_get',eventUpdate:'xwa_event_update',eventDelete:'xwa_event_delete',eventList:'xwa_event_list',eventRsvp:'event_update_rsvp',eventAddInvitations:'event_add_invitations',eventRemoveInvitations:'xwa_event_remove_invitations',eventJoinLink:'xwa_event_join_via_link',eventLeave:'xwa_event_remove_self_invitation',eventLinkGet:'xwa_event_get_or_create_invite_link',eventLinkInvalidate:'xwa_event_invalidate_invite_link',eventLinkRotate:'xwa_event_rotate_invite_link',eventLinkPreview:'xwa_event_get_link_preview',eventReconcile:'xwa_event_validate_cached_event_ids',eventPlaceSearch:'whatsapp_maps_typeahead',eventPresetCovers:'xwa_event_list_preset_cover_images',
 subgroups:'xwa2_group_query_by_id',subgroupSuggestions:'xwa2_group_query_by_id',subgroupCount:'xwa2_group_query_by_id',transferOwnership:'xwa2_group_update_users_role',
 domainPreview:'xwa2_newsletter_message_integrity',starIncrement:'xwa2_newsletter_counter_increment',starDecrement:'xwa2_newsletter_counter_decrement',aiLabel:'xwa2_newsletter_label_ai_content',paidLabel:'xwa2_newsletter_label_paid_partnership',
 shimlinks:'xwa_whatsapp_smb_get_profile_linkshims',priceTiers:'xwa_whatsapp_get_pricing_tiers',addressAutocomplete:'whatsapp_maps_typeahead',createOrder:'xwa_checkout_place_order',
 contactDiscovery:'xwa2_contact_discovery',privacyFeatures:'xwa2_fetch_wa_users'
}
function makeMexFeatures(sock){
 const mex=(name,variables)=>executeWMexQuery(variables,IDS[name],PATHS[name],sock.query,sock.generateMessageTag)
 const input=(v)=>({input:v||{}})
 const eventInput=(id,extra={})=>input({event_id:id,id,...extra})
 return {
  sharableEventCreate:(event={})=>mex('eventCreate',input(event)),
  sharableEventGet:(id,extra={})=>mex('eventGet',eventInput(id,extra)),
  sharableEventUpdate:(id,event={})=>mex('eventUpdate',eventInput(id,event)),
  sharableEventDelete:(id)=>mex('eventDelete',eventInput(id)),
  sharableEventList:(options={})=>mex('eventList',input(options)),
  sharableEventRsvp:(id,status='GOING',extra={})=>mex('eventRsvp',eventInput(id,{rsvp_status:status,...extra})),
  sharableEventAddInvitations:(id,jids=[],extra={})=>mex('eventAddInvitations',eventInput(id,{invitee_jids:jids,jids,lids:jids,...extra})),
  sharableEventRemoveInvitations:(id,jids=[],extra={})=>mex('eventRemoveInvitations',eventInput(id,{invitee_jids:jids,jids,lids:jids,...extra})),
  sharableEventJoinViaLink:(token,extra={})=>mex('eventJoinLink',input({link_token:token,token,...extra})),
  sharableEventLeave:(id)=>mex('eventLeave',eventInput(id)),
  sharableEventInviteLink:(id)=>mex('eventLinkGet',eventInput(id)),
  sharableEventRotateInviteLink:(id)=>mex('eventLinkRotate',eventInput(id)),
  sharableEventInvalidateInviteLink:(id)=>mex('eventLinkInvalidate',eventInput(id)),
  sharableEventLinkPreview:(token,extra={})=>mex('eventLinkPreview',input({link_token:token,token,...extra})),
  sharableEventReconcile:(ids=[])=>mex('eventReconcile',input({event_ids:ids,cached_event_ids:ids})),
  sharableEventPlaceSearch:(query,extra={})=>mex('eventPlaceSearch',input({query,...extra})),
  sharableEventPresetCovers:(options={})=>mex('eventPresetCovers',input(options)),
  communityFetchSubgroups:(jid)=>mex('subgroups',{group_jid:jid,jid,id:jid}),
  communityFetchSubgroupSuggestions:(jid)=>mex('subgroupSuggestions',{group_jid:jid,jid,id:jid}),
  communitySubgroupParticipantCounts:(jid)=>mex('subgroupCount',{group_jid:jid,jid,id:jid}),
  communityTransferOwnership:(jid,newOwnerJid,extra={})=>mex('transferOwnership',{group_jid:jid,jid,new_owner_jid:newOwnerJid,owner_jid:newOwnerJid,...extra}),
  newsletterDomainPreviewability:(domains=[])=>mex('domainPreview',{url_domains:(Array.isArray(domains)?domains:[domains]).map(d=>typeof d==='string'?d:(d.domain||d.url_domain||d))}),
  newsletterStarIncrement:(newsletterId,messageId,extra={})=>mex('starIncrement',{newsletter_id:newsletterId,message_id:messageId,server_id:messageId,...extra}),
  newsletterStarDecrement:(newsletterId,messageId,extra={})=>mex('starDecrement',{newsletter_id:newsletterId,message_id:messageId,server_id:messageId,...extra}),
  newsletterLabelAiContent:(newsletterId,messageId,extra={})=>mex('aiLabel',{newsletter_id:newsletterId,message_id:messageId,server_id:messageId,...extra}),
  newsletterLabelPaidPartnership:(newsletterId,messageId,extra={})=>mex('paidLabel',{newsletter_id:newsletterId,message_id:messageId,server_id:messageId,...extra}),
  businessProfileShimlinks:(jid,extra={})=>mex('shimlinks',{jid,biz_jid:jid,...extra}),
  businessPriceTiers:(jid,extra={})=>mex('priceTiers',{jid,biz_jid:jid,...extra}),
  businessAddressAutocomplete:(query,extra={})=>mex('addressAutocomplete',input({query,...extra})),
  businessCreateOrder:(order={})=>mex('createOrder',input(order)),
  contactDiscovery:async(contacts=[])=>{
   const list=(Array.isArray(contacts)?contacts:[contacts]).map(c=>{
    if(typeof c==='string') return /^\d+$/.test(c.replace(/[+\s-]/g,''))?{phone:{raw_pn:c}}:{username:{raw_un:c}}
    if(c.phone||c.username) return c
    if(c.raw_pn||c.phoneNumber) return{phone:{raw_pn:String(c.raw_pn||c.phoneNumber)}}
    if(c.raw_un||c.usernameValue) return{username:{raw_un:String(c.raw_un||c.usernameValue)}}
    return c
   })
   return mex('contactDiscovery',input({contacts:list}))
  },
  fetchContactPrivacyFeatures:async(jid,{features,queryId}={})=>{
   const vars={input:{query_input:[{jid,privacy_features:features??['LAST','ONLINE','PROFILE','ABOUT','READRECEIPTS','GROUPADD','CALLADD','STICKERS','MESSAGES','DEFENSE']}]}}
   return executeWMexQuery(vars,queryId??IDS.privacyFeatures,PATHS.privacyFeatures,sock.query,sock.generateMessageTag)
  },
  fetchUserFeatures:async(jids)=>{
   const q=new USyncQuery().withFeaturesProtocol()
   for(const jid of Array.isArray(jids)?jids:[jids]) q.withUser({id:jid})
   const result=await sock.executeUSyncQuery(q)
   return result?.list??[]
  },
  mexFeaturesQuery:(name,variables)=>mex(name,variables),
  MEX_FEATURE_IDS:IDS
 }
}
module.exports={makeMexFeatures,MEX_FEATURE_IDS:IDS}
