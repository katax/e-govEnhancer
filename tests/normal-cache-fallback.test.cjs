const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const read=f=>fs.readFileSync(path.join(__dirname,'..',f),'utf8');
const ORIGIN='https://laws.e-gov.go.jp',LAW='129AC0000000089',URL_LAW=ORIGIN+'/law/'+LAW;
function setup(){
 const stores=new Map(),session={},listeners=[],events={},filters={},updates=[],opened=[],removed=[];let tabUrl=URL_LAW,textReads=0;
 const caches={open:async name=>{opened.push(name);if(!stores.has(name))stores.set(name,new Map());const data=stores.get(name);
  const key=k=>typeof k==='string'?k:k.url;return {keys:async()=>[...data.keys()].map(url=>({url})),match:async k=>{
    const result=data.get(key(k))?.clone();if(result){const original=result.text.bind(result);result.text=()=>{textReads++;return original();};}return result;
  },put:async(k,v)=>data.set(key(k),v.clone()),delete:async k=>data.delete(key(k))};},keys:async()=>[...stores.keys()]};
 const chrome={runtime:{id:'test',getURL:f=>'chrome-extension://test/'+f,getManifest:()=>({version:'2.7.0'}),onMessage:{addListener:f=>listeners.push(f)}},
  storage:{local:{get:async()=>({normalResponseCacheFrequency:'daily'}),set:async()=>{}},session:{set:async value=>Object.assign(session,value),get:async key=>({[key]:session[key]}),remove:async key=>{removed.push(key);delete session[key];}}},
  tabs:{get:async()=>({url:tabUrl}),update:async(id,update)=>updates.push({id,...update}),onRemoved:{addListener:f=>events.onRemoved=f}},
  webNavigation:Object.fromEntries(['onBeforeNavigate','onCommitted','onHistoryStateUpdated','onErrorOccurred'].map(name=>[name,{addListener:(f,filter)=>{events[name]=f;filters[name]=filter;}}]))};
 const context=vm.createContext({URL,Headers,Response,TextEncoder,crypto:webcrypto,chrome,caches,setTimeout,clearTimeout,fetch:()=>{throw Error('Unexpected network');}});
 for(const f of ['shared/egov-shared.js','shared/normal-cache-fallback-background.js','shared/normal-response-cache-background.js'])vm.runInContext(read(f),context);
 const sender={id:'test',tab:{id:7},frameId:0,url:URL_LAW};
 const message={type:'egov-normal-response-cache',page:'p',build:'build',action:'put',request:{method:'GET',url:ORIGIN+'/data/Act/'+LAW+'/637374_1/'+LAW+'_20260624_508AC0000000045_law.html',body:'',headers:[]},
  value:{text:'<section class="Article" id="Mp-At_1">本文</section>',contentType:'text/html'}};
 const call=(message,from=sender)=>new Promise(resolve=>{for(const fn of listeners)if(fn(message,from,resolve)===true)return;resolve(null);});
 return {context,helper:context.EgovNormalCacheFallback,stores,opened,events,filters,updates,removed,message,call,session,textReads:()=>textReads,tab:value=>{tabUrl=value;},sender};
}
test('offline navigation only subscribes to e-Gov paths and removes tracked tabs',async()=>{
 const s=setup();
 for(const name of ['onBeforeNavigate','onErrorOccurred','onCommitted']){
   const [filter]=s.filters[name].url;
   assert.equal(filter.hostEquals,'laws.e-gov.go.jp');
   assert.equal(filter.pathPrefix||filter.pathEquals,name==='onCommitted'?'/concentration':'/law/');
 }
 s.events.onBeforeNavigate({tabId:7,frameId:0,url:URL_LAW});
 await s.events.onRemoved(8);
 assert.deepEqual(s.removed,[]);
 await s.events.onRemoved(7);
 assert.deepEqual(s.removed,['normalOfflineTarget:7']);
});
test('normal HTML is found by law/view without Lite data or network, even when expired',async()=>{
 const s=setup();await s.call({...s.message,value:{...s.message.value,downloadedAt:Date.now()-1000}});
 const record=await s.helper.read(URL_LAW);assert.equal(record.kind,'html');assert.equal(record.lawId,LAW);
 assert.ok(s.opened.every(name=>name==='egov-normal-responses-v1'));
 assert.equal(await s.helper.read(URL_LAW+'?occasion_date=20200101'),null);
});
test('offline edition keeps all observed views across hits and replacement without inventing other dates',async()=>{
  const s=setup(), dated=URL_LAW+'?occasion_date=20261201', other=URL_LAW+'?occasion_date=20261202';
  const revised=URL_LAW+'?revisionId='+LAW+'_20260624_508AC0000000045';
  await s.call(s.message);
  for (const url of [dated,revised]) {
    const hit=await s.call({...s.message,action:'get'},{...s.sender,url});
    assert.equal(hit.text,s.message.value.text);
  }
  const replacement=s.message.value.text.replace('本文','再取得');
  await s.call({...s.message,value:{...s.message.value,text:replacement}},{...s.sender,url:dated});
  for (const url of [URL_LAW,dated,dated+'&tab=1',revised]) {
    const record=await s.helper.read(url);
    assert.equal(record.lawId,LAW);
    assert.equal(record.text,replacement);
  }
  assert.equal(await s.helper.read(other),null);
  assert.equal(s.stores.get('egov-normal-responses-v1').size,1);
});

test('a busy page cannot replace a law and invalid old HTML is skipped on read',async()=>{
  const s=setup(), good=s.message.value.text;
  await s.call({...s.message,value:{...s.message.value,downloadedAt:Date.now()-2000}});
  for (const text of ['<html>混雑中</html>', '<!--'+good+'-->', '<script>'+good+'</script>',
    '<section id="Mp-At_1" class="Article"></section>']) {
    await s.call({...s.message,value:{text,contentType:'application/gzip'}});
    assert.equal((await s.helper.read(URL_LAW)).text,good);
  }
  const data=s.stores.get('egov-normal-responses-v1'), headers=new Headers([...data.values()][0].headers);
  headers.set('x-sha256',await s.context.EgovShared.lawCacheDigest('busy'));
  headers.set('x-saved',String(Date.now()));
  data.set(ORIGIN+'/legacy',new Response('busy',{headers}));
  assert.equal((await s.helper.read(URL_LAW)).text,good);
});

test('TOC plus one article cannot displace a complete JSON body; incomplete requests stay separately reusable',async()=>{
  const s=setup(), row=(id,Type)=>({ObjectId:id,Type,Content:{'-ObjectId':id,ArticleTitle:id}});
  const rows=[row('#TOC','TOC'),row('#Mp-At_1','Article'),row('#Mp-At_2','Article')];
  const result=(name,data,selection,offset=0)=>({
    ...s.message,request:{method:'POST',headers:[],url:ORIGIN+'/internal-api/'+name+'.json',
      body:JSON.stringify({law_id:LAW,law_data_id:123,subRevision:'1',selTextList:selection})},
    value:{contentType:'application/json',downloadedAt:Date.now()-2000+offset,text:JSON.stringify({result:{success:true,...data}})}
  });
  const toc={ '-LawId':LAW,'-LawDataId':123,'-SubRevision':'1',
    TocBody:{TOC:{'-ObjectId':'#TOC'},MainProvision:{Article:rows.slice(1).map(r=>r.Content)}} };
  await s.call(result('SelectLawTocData',{Toc_Data:toc}));
  const full=result('SelectLawTextData',{searchResult_array:rows},rows.map(r=>r.ObjectId));
  const subset=rows.slice(0,2);
  const partial=result('SelectLawTextData',{searchResult_array:subset},subset.map(r=>r.ObjectId),100);
  await s.call(partial);
  assert.equal((await s.helper.read(URL_LAW)).partial,true);
  await s.call(full);
  // Same request as full but only a partial response. Protect the good copy.
  await s.call({...full,value:partial.value});
  const chosen=await s.helper.read(URL_LAW);
  assert.equal(chosen.text,full.value.text);
  assert.equal(chosen.partial,false);
  assert.equal(chosen.used.length,2);
  const sender={...s.sender,url:'chrome-extension://test/viewer.html?normalCache='+encodeURIComponent(URL_LAW)};
  assert.equal(Object.keys(s.session).length,0);
  assert.ok((await s.call({type:'egov-normal-offline-displayed',used:chosen.used},sender)).ok);
  assert.deepEqual(Object.keys(s.session).sort(),Array.from(chosen.used,item=>'lawCacheUse:'+item.key).sort());
  assert.equal((await s.call({...partial,action:'get'})).text,partial.value.text);
  assert.equal((await s.call({...full,action:'get'})).text,full.value.text);
});

test('offline lookup reads one newest valid body instead of decoding all old snapshots',async()=>{
 const s=setup();await s.call(s.message);
 const data=s.stores.get('egov-normal-responses-v1'),saved=[...data.values()][0];
 for(let i=1;i<=20;i++){
   const headers=new Headers(saved.headers);headers.set('x-saved',String(Date.now()-i*10000));
   data.set('https://laws.e-gov.go.jp/older-'+i,new Response('older',{headers}));
 }
 const before=s.textReads();assert.ok(await s.helper.read(URL_LAW));
 assert.equal(s.textReads()-before,1);
});
test('mixed law IDs, dated views, corrupt bytes and partial text are never substituted',async()=>{
 const s=setup();await s.call(s.message);
 assert.equal(await s.helper.read(ORIGIN+'/law/405AC0000000088'),null);
 const partial=s.helper.binding(URL_LAW,{method:'POST',url:ORIGIN+'/internal-api/SelectLawTextData.json',body:JSON.stringify({law_id:LAW,selTextList:['#Mp-At_1']})});
 assert.deepEqual(Object.keys(partial),[]);
 const data=s.stores.get('egov-normal-responses-v1'),key=[...data.keys()][0],saved=data.get(key);
 data.set(key,new Response('corrupt',{headers:saved.headers}));assert.equal(await s.helper.read(URL_LAW),null);
});
test('ordered batches drain failed reads, keep ties and use a single cutoff',async()=>{
  const s=setup();await s.call(s.message);
  const data=s.stores.get('egov-normal-responses-v1'),original=[...data.values()][0];
  const now=Date.now();
  s.context.Date=class extends Date { static now(){return now+(completed ? 200 : 0);} };
  let active=0,peak=0,completed=0;
  data.clear();
  for(let i=0;i<19;i++){
    const headers=new Headers(original.headers);
    headers.set('x-saved',String(i===18?now+50:now-10));
    const text='<section id="Mp-At_1" class="Article">'+i+'</section>';
    headers.set('x-sha256',await s.context.EgovShared.lawCacheDigest(text));
    data.set('https://example.test/'+i,new Response(text,{headers}));
  }
  const open=s.context.caches.open;
  s.context.caches.open=async name=>{
    const cache=await open(name),match=cache.match;
    cache.match=async key=>{
      peak=Math.max(peak,++active);
      try{
        if(key.url.endsWith('/1'))throw Error('bad entry');
        await new Promise(r=>setTimeout(r,key.url.endsWith('/0')?12:1));
        return await match(key);
      }finally{active--;completed++;}
    };
    return cache;
  };
  assert.equal((await s.helper.read(URL_LAW)).text,'<section id="Mp-At_1" class="Article">0</section>');
  assert.equal(peak,8);assert.equal(active,0);assert.equal(completed,19);
});

test('offline metadata requires a matching revision and law, and direct reads honor always',async()=>{
  const s=setup();await s.call(s.message);
  const data=s.stores.get('egov-normal-responses-v1'),[key,body]=[...data][0];
  const headers=new Headers(body.headers);
  headers.set('x-normal-kind','metadata');
  async function meta(id,revision){
    const value=JSON.stringify({result:{law_data:{LawId:id,LawTitle:'title'}}});
    headers.set('x-normal-revision',revision);
    headers.set('x-sha256',await s.context.EgovShared.lawCacheDigest(value));
    data.set(key+'-meta',new Response(value,{headers}));
    return (await s.helper.read(URL_LAW)).lawData.LawTitle;
  }
  assert.equal(await meta('405AC0000000088','637374_1'),undefined);
  assert.equal(await meta(LAW,'637374_2'),undefined);
  assert.equal(await meta(LAW,'637374_1'),'title');
  const missing=new Headers(body.headers);missing.delete('x-normal-revision');
  data.set(key,new Response(await body.text(),{headers:missing}));
  assert.equal(await meta(LAW,'637374_1'),undefined);
  missing.set('x-normal-revision','637374_undefined');
  const value=s.message.value.text;
  missing.set('x-sha256',await s.context.EgovShared.lawCacheDigest(value));
  data.set(key,new Response(value,{headers:missing}));
  assert.equal(await meta(LAW,'637374_undefined'),undefined);
  s.context.chrome.storage.local.get=async()=>({normalResponseCacheFrequency:'always'});
  const r=await s.call({type:'egov-read-normal-offline',url:URL_LAW},{id:'test',url:'chrome-extension://test/viewer.html?normalCache=x'});
  assert.equal(r.ok,false);
});

test('a warm legacy cache hit gains identity metadata without changing its saved date',async()=>{
 const s=setup();await s.call(s.message);const data=s.stores.get('egov-normal-responses-v1'),key=[...data.keys()][0],old=data.get(key),headers=new Headers(old.headers);
 for(const name of [...headers.keys()])if(name.startsWith('x-normal-'))headers.delete(name);
 data.set(key,new Response(await old.text(),{headers}));
 assert.equal(await s.helper.read(URL_LAW),null);
 await s.call({...s.message,action:'get'});
 assert.ok(await s.helper.read(URL_LAW));assert.equal(data.get(key).headers.get('x-saved'),headers.get('x-saved'));
});
test('concentration and network errors switch only the failed tab; cancelled/unrelated/no-cache visits stay put',async()=>{
 const s=setup();await s.call(s.message);
 s.events.onBeforeNavigate({tabId:7,frameId:0,url:URL_LAW+'#Mp-At_1'});
 s.tab(ORIGIN+'/concentration');s.events.onCommitted({tabId:7,frameId:0,url:ORIGIN+'/concentration'});
 for(let i=0;i<100&&!s.updates.length;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(s.updates.length,1);const target=new URL(s.updates[0].url);
 assert.equal(target.searchParams.get('normalCache'),URL_LAW+'#Mp-At_1');assert.equal(target.hash,'#Mp-At_1');
 const cancelled=setup();await cancelled.call(cancelled.message);cancelled.events.onBeforeNavigate({tabId:7,frameId:0,url:URL_LAW});
 cancelled.events.onErrorOccurred({tabId:7,frameId:0,url:URL_LAW,error:'net::ERR_ABORTED'});
 await new Promise(r=>setTimeout(r,20));assert.equal(cancelled.updates.length,0);
 cancelled.tab(URL_LAW);cancelled.events.onErrorOccurred({tabId:7,frameId:0,url:URL_LAW,error:'net::ERR_INTERNET_DISCONNECTED'});
 for(let i=0;i<100&&!cancelled.updates.length;i++)await new Promise(r=>setTimeout(r,5));assert.equal(cancelled.updates.length,1);
});
test('same-document congestion uses one verified read and hands it only to the affected tab',async()=>{
 const s=setup();await s.call(s.message);
 const details={tabId:7,frameId:0,documentId:'doc',url:URL_LAW+'#Mp-At_1'};
 s.events.onCommitted(details);
 const busy={...details,url:ORIGIN+'/concentration'};
 s.tab(busy.url);
 s.events.onHistoryStateUpdated({...busy,documentId:'other'});
 await new Promise(r=>setTimeout(r,20));
 assert.equal(s.updates.length,0);
 s.events.onHistoryStateUpdated(busy);
 s.events.onHistoryStateUpdated(busy);
 for(let i=0;i<100&&!s.updates.length;i++)await new Promise(r=>setTimeout(r,5));
 assert.equal(s.updates.length,1);
 assert.equal(s.textReads(),1);
 const message={type:'egov-read-normal-offline',url:details.url};
 const sender={id:'test',tab:{id:7},url:s.updates[0].url};
 assert.equal((await s.call(message,sender)).record.text,s.message.value.text);
 assert.equal(s.textReads(),1);
 assert.ok((await s.call(message,sender)).ok);
 assert.equal(s.textReads(),2);
});
test('viewer-only read messages and body failures use the normal cache with sender checks',async()=>{
 const s=setup();await s.call(s.message);
 assert.equal((await s.call({type:'egov-read-normal-offline',url:URL_LAW})).ok,false);
 const result=await s.call({type:'egov-read-normal-offline',url:URL_LAW},{id:'test',url:'chrome-extension://test/viewer.html?normalCache=x'});
 assert.equal(result.ok,true);
});
test('background reference preparation stops polling when the law body never appears',async()=>{
 let now=1000;const timers=[];class Clock extends Date{static now(){return now;}}
 const realm=vm.createContext({Date:Clock,URLSearchParams,referencePrepareTimer:0,referenceBody:null,referencePreparing:false,
   label:{},location:{search:'',pathname:'/law/'+LAW},isBody:()=>true,ensureUI(){},lawId:()=>LAW,
   referenceView:()=>'/law/'+LAW,updates:{normalBodyRevision:()=> '1_1'},displayedRevision:'',
   chrome:{runtime:{sendMessage:async()=>({ok:true})}},EgovNormalLawContext:{get:()=>null},
   clearTimeout(){},setTimeout:fn=>{timers.push(fn);return timers.length;},scheduleRevisionBadge(){},scheduleUpdateCheck(){}});
 const source=read('shared/normal-response-cache-bridge.js'),start=source.indexOf('  function showDate('),end=source.indexOf("  if (document.readyState",start);
 vm.runInContext(source.slice(start,end),realm);realm.showDate({},1000,true);
 let turns=0;while(timers.length&&turns<200){now+=250;await timers.shift()();turns++;}
 assert.equal(timers.length,0);assert.ok(turns<=121);assert.ok(now>=31000);
});
