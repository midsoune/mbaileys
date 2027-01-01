"use strict"
Object.defineProperty(exports,"__esModule",{value:true})
class USyncFeaturesProtocol{
 constructor(){this.name='features'}
 getQueryElement(){return{tag:'features',attrs:{}}}
 getUserElement(){return null}
 parser(node){
  const out={...(node.attrs||{})}
  for(const c of Array.isArray(node.content)?node.content:[]){
   if(c?.tag) out[c.tag]={...(c.attrs||{}),...(typeof c.content==='string'?{value:c.content}:{})}
  }
  return out
 }
}
module.exports={USyncFeaturesProtocol}
