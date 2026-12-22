const assert=require('node:assert/strict')
const {getMenuOptions,buildMenuSelection,selectMenuOption}=require('../interactive-messages')
const key={remoteJid:'123@s.whatsapp.net',id:'MENU1',fromMe:false}
const list={key,message:{listMessage:{sections:[{title:'Main',rows:[{rowId:'a',title:'A'},{rowId:'b',title:'B',description:'Bee'}]}]}}}
assert.deepEqual(getMenuOptions(list).map(o=>[o.kind,o.id,o.label]),[['list','a','A'],['list','b','B']])
assert.equal(buildMenuSelection(list,'b').content.listReply.rowId,'b')
const native={key,message:{interactiveMessage:{nativeFlowMessage:{buttons:[
 {name:'quick_reply',buttonParamsJson:JSON.stringify({display_text:'Yes',id:'yes'})},
 {name:'single_select',buttonParamsJson:JSON.stringify({sections:[{title:'S',rows:[{id:'row1',title:'Row'}]}]})},
 {name:'cta_url',buttonParamsJson:JSON.stringify({display_text:'Site',url:'https://example.com'})}
]}}}}
assert.deepEqual(getMenuOptions(native).map(o=>o.kind),['quick_reply','single_select'])
assert.deepEqual(buildMenuSelection(native,'row1').content.nativeFlowResponse.params,{id:'row1'})
;(async()=>{let call;const sock={sendMessage:async(...a)=>{call=a;return{key:{id:'SENT'}}}}
 const r=await selectMenuOption(sock,native,'yes');assert.equal(call[0],key.remoteJid);assert.equal(call[2].quoted,native);assert.equal(r.sent.key.id,'SENT')
 assert.throws(()=>buildMenuSelection(list,'missing'),/not found/);console.log('menu-selection ok')})()
