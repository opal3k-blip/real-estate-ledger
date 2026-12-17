// Run from project root with Node, Playwright module path and Chrome path.
const fs=require('node:fs'),assert=require('node:assert/strict')
const {chromium}=require(process.argv[2]||'playwright')
const url='https://preview.invalid/?demo=1'
;(async()=>{
 const browser=await chromium.launch({executablePath:process.argv[3],args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND']})
 try{
 const ctx=await browser.newContext({serviceWorkers:'block'})
 ctx.setDefaultTimeout(6000)
 await ctx.route('**/*',route=>{
   const u=new URL(route.request().url()), file=u.pathname.slice(1)||'index.html'
   if(u.origin!=='https://preview.invalid'||!(/^(src\/[\w./-]+\.js|index\.html)$/.test(file)))return route.abort()
   return route.fulfill({body:fs.readFileSync(file),contentType:(file==='index.html'?'text/html':'text/javascript')+'; charset=utf-8',headers:{'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'"}})
 })
 async function tab(){
   const p=await ctx.newPage()
   p.on('dialog',d=>d.dismiss())
   p.on('pageerror',e=>console.error(e.message.slice(0,120)))
   await p.goto(url)
   await ready(p)
   return p
 }
 async function ready(p){await p.waitForFunction(()=>window.DEMO_MODE && window.opportunities?.length && !window.DB && !window.firebase)}
 const a=await tab(),b=await tab()
 async function save(p,id,fail=''){
   return p.evaluate(async({id,fail})=>{
     const item=structuredClone(opportunities[0])
     item.id=id
     item.data.meta.name=id
     const proto=Storage.prototype,set=proto.setItem,remove=proto.removeItem
     proto.setItem=function(k,v){
       if(k==='reop_demo_'+fail)throw Error('injected '+fail)
       return set.call(this,k,v)
     }
     proto.removeItem=function(k){
       if(fail==='cleanup'&&k==='reop_demo_pending_audit_v1')throw Error('cleanup')
       return remove.call(this,k)
     }
     try{return await window.persistOpportunity(item)}
     finally{proto.setItem=set;proto.removeItem=remove}
   },{id,fail})
 }
 async function check(id,n){
   const result=await a.evaluate(id=>{
     const log=JSON.parse(localStorage.reop_demo_oppAuditLog||'[]').filter(x=>x.data.oppId===id)
     return [JSON.parse(localStorage.reop_demo_fallback).filter(x=>x.id===id).length,log.length,new Set(log.map(x=>x.id)).size,!!localStorage.reop_demo_pending_audit_v1]
   },id)
   assert.deepEqual(result,[n?1:0,n,n,false])
 }
 async function reopen(){await a.reload();await ready(a)}
 for(const fail of ['pending_audit_v1','fallback','oppAuditLog','cleanup']){
   assert.equal(await save(a,fail,fail),false)
   await reopen();await reopen()
   await check(fail,['cleanup','oppAuditLog'].includes(fail)?1:0)
   console.log('PASS fault',fail)
 }
 for(let i=0;i<2;i++){
   const x='left'+i,y='right'+i
   assert.deepEqual(await Promise.all([save(a,x),save(b,y)]),[true,true])
   // Verify both writes via a fresh document.
   await reopen();await check(x,1);await check(y,1)
   console.log('PASS concurrent',i)
 }
 for(let i=0;i<4;i++){
   const id='control'+i
   assert.equal(await save(a,id),true)
   await reopen();await check(id,1)
   console.log('PASS control',i)
 }
 const id='control0'
 const update=async failure=>a.evaluate(async({id,failure})=>{
   const item=structuredClone(opportunities.find(o=>o.id===id))
   item.data.land.price+=1
   const orig=Storage.prototype.setItem
   Storage.prototype.setItem=function(k,v){
     if(failure&&k==='reop_demo_oppAuditLog')throw Error('audit failure')
     return orig.call(this,k,v)
   }
   try{return await window.persistOpportunity(item)}finally{Storage.prototype.setItem=orig}
 },{id,failure})
 assert.equal(await update(true),false)
 await reopen();await reopen();await check(id,2)
 assert.equal(await update(false),true)
 await reopen();await check(id,3)
 console.log('PASS financial edit recovery and subsequent edit')
 assert.equal(await save(a,'sync','sync'),false)
 await reopen();await check('sync',1)
 console.log('PASS interrupted local checkpoint')
 for(const step of [1,2]){
   const id='idb'+step
   const ok=await a.evaluate(async({id,step})=>{
     const item=structuredClone(opportunities[0]);item.id=id
     const put=IDBObjectStore.prototype.put
     let count=0
     IDBObjectStore.prototype.put=function(...args){
       const res=put.apply(this,args)
       if(this.name==='sync'&&++count===step)this.transaction.abort()
       return res
     }
     try{return await window.persistOpportunity(item)}
     finally{IDBObjectStore.prototype.put=put}
   },{id,step})
   assert.equal(ok,false)
   await reopen();await check(id,step-1)
   console.log('PASS IDB interruption',step)
 }
 await b.reload();await ready(b)
 assert.equal(await save(a,'survivor'),true)
 await b.evaluate(()=>window.deleteOpportunity('control1'))
 await reopen();await check('survivor',1)
 assert.equal(await a.evaluate(()=>opportunities.some(o=>o.id==='control1')),false)
 console.log('PASS stale tab deletion')
 // Evidence 179 scenarios: recovery before a second save, independent log
 // append inside the hook, and clean controls. Use separate records per locale.
 for(const lang of ['ar','en']){
   await a.evaluate(l=>localStorage.setItem('reop_lang',l),lang)
   await reopen()
   for(const mode of ['failure-reload','failure-retry','parallel','clean-reload','clean-retry']){
     const id=lang+'-'+mode
     assert.equal(await save(a,id),true)
     const edit=fail=>a.evaluate(async({id,fail,mode})=>{
       const item=structuredClone(opportunities.find(o=>o.id===id))
       item.data.land.price+=1
       if(mode==='parallel'){
         let once=true
         window.registerBeforeOpportunitySave((_old,_draft,key)=>{
           if(!once||key!==id)return
           once=false
           const rows=JSON.parse(localStorage.reop_demo_oppAuditLog)
           rows.push({id:'peer-'+id,data:{oppId:'peer',changedAt:new Date().toISOString(),action:'created',changes:[]}})
           localStorage.reop_demo_oppAuditLog=JSON.stringify(rows)
         })
       }
       const orig=Storage.prototype.setItem
       Storage.prototype.setItem=function(k,v){
         if(fail&&k==='reop_demo_oppAuditLog')throw Error('audit blocked')
         return orig.call(this,k,v)
       }
       try{return await window.persistOpportunity(item)}finally{Storage.prototype.setItem=orig}
     },{id,fail,mode})
     const fail=mode.startsWith('failure')
     assert.equal(await edit(fail),!fail)
     if(mode.endsWith('reload'))await reopen()
     if(mode!=='parallel'){
       // Use the durable opportunity even when the previous acknowledgement failed.
       const saved=await a.evaluate(async id=>{
         const r=JSON.parse(localStorage.reop_demo_fallback).find(r=>r.id===id)
         r.data.land.price+=1
         return window.persistOpportunity(r)
       },id)
       assert.equal(saved,true)
     }
     await reopen()
     await check(id,mode==='parallel'?2:3)
     const events=await a.evaluate(id=>JSON.parse(localStorage.reop_demo_oppAuditLog)
       .filter(e=>e.data.oppId===id).slice(1).map(e=>e.data.changes.find(c=>c.field==='land.price')),id)
     for(const e of events)assert.equal(e.after,e.before+1)
     if(events.length===2)assert.equal(events[0].after,events[1].before)
     if(mode==='parallel')assert.equal(await a.evaluate(id=>JSON.parse(localStorage.reop_demo_oppAuditLog).filter(e=>e.id==='peer-'+id).length,id),1)
     console.log('PASS matrix',lang,mode)
   }
 }
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1})
