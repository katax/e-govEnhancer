const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname,'..',file),'utf8');
function setup(frequency='daily') {
  let now=Date.now(); const entries=new Map(), listeners=[];
  class Clock extends Date { static now(){return now;} }
  const cache={match:async key=>entries.get(key)?.clone(),put:async(key,response)=>entries.set(key,response.clone()),delete:async key=>entries.delete(key)};
  const sandbox=vm.createContext({Date:Clock,Response,URL,caches:{open:async()=>cache},chrome:{runtime:{id:'own',onMessage:{addListener:f=>listeners.push(f)}},
    storage:{local:{get:async()=>({normalResponseCacheFrequency:frequency})}}}});
  vm.runInContext(read('shared/egov-shared.js'),sandbox);
  vm.runInContext(read('shared/definition-cache-background.js'),sandbox);
  return {store:sandbox.EgovDefinitionCacheStore,entries,listeners,cache,
    context:{mode:'normal',lawId:'129AC0000000089',view:'/law/129AC0000000089',version:'1:test',downloadedAt:now-1000},
    advance:ms=>now+=ms};
}
const record={signature:'body-hash',definitions:[],parts:{}};
test('definition cache isolates modes, revisions, body acquisition and parser versions',async()=>{
  const s=setup(); assert.equal(await s.store.put(s.context,record),true);
  assert.equal((await s.store.get(s.context)).signature,record.signature);
  for(const change of [{mode:'lite'},{view:'historical'},{version:'2:test'},{downloadedAt:s.context.downloadedAt+1},{revisionId:'other'}])
    assert.equal(await s.store.get({...s.context,...change}),null);
});
test('definition cache follows law TTL and does not persist in always-download mode',async()=>{
  for(const [frequency,days] of [['daily',1],['weekly',7],['monthly',30],['manual',400]]) {
    const s=setup(frequency);await s.store.put(s.context,record);s.advance(days*86400000);
    assert.equal(!!await s.store.get(s.context),frequency==='manual');
  }
  const s=setup('always');assert.equal(await s.store.put(s.context,record),false);assert.equal(s.entries.size,0);
});
test('body acquisition removes definitions and prevents an older page overwriting a newer body',async()=>{
  const s=setup(),fresh={...s.context,downloadedAt:s.context.downloadedAt+1};
  await s.store.put(s.context,record);await s.store.invalidate(fresh);assert.equal(s.entries.size,0);
  assert.equal(await s.store.put(s.context,record),false);assert.equal(await s.store.put(fresh,record),true);
  assert.equal(await s.store.get(s.context),null);
});
test('bundled definitions persist without a remote acquisition timestamp and invalidate on package version',async()=>{
  const s=setup();const local={...s.context,mode:'local',lawId:'COURTRULECRIMPROC001',view:'criminal-procedure',downloadedAt:undefined};
  await s.store.put(local,record);s.advance(86400000*400);
  assert.ok(await s.store.get(local));assert.equal(await s.store.get({...local,version:'2:new-package'}),null);
});
test('incremental definition saves merge matching parts only', async()=>{
  const {store,context}=setup();
  const delta={signature:record.signature,parts:{B:{plan:[]}}};
  assert.equal(await store.put(context,delta),false);
  assert.ok(await store.put(context,{...record,parts:{A:{plan:[]}}}));
  assert.equal(await store.put(context,{...delta,signature:'wrong'}),false);
  assert.equal(await store.put({...context,downloadedAt:context.downloadedAt+1},delta),false);
  assert.ok(await store.put(context,delta));
  assert.deepEqual(Object.keys((await store.get(context)).parts),['A','B']);
});
test('invalid identities, foreign messages and storage failures are rejected without affecting law data',async()=>{
  const s=setup();assert.equal(await s.store.put({...s.context,lawId:'invalid'},record),false);
  assert.equal(s.listeners[0]({type:'egov-definition-cache',action:'put',context:s.context,record},{id:'foreign'},()=>assert.fail()),undefined);
  s.cache.put=async()=>{throw Error('quota');};
  await new Promise(resolve=>s.listeners[0]({type:'egov-definition-cache',action:'put',context:s.context,record},{id:'own'},reply=>{assert.equal(reply.ok,false);resolve();}));
  assert.equal(s.entries.size,0);
});
