const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),path = require('node:path');
const {chromium} = require('playwright');
const read = file => fs.readFileSync(path.join(__dirname,'..',file),'utf8');
const lawId='129AC0000000089',origin='https://definitions.test';
const texts=['この法律において「検査対象」とは、検査を受ける物をいう。','検査対象及び検査対象を確認する。','<em>検査対象</em>について定める。'];
const html=texts.map((text,i)=>`<section class="Article" id="Mp-At_${i+1}"><div class="ArticleTitle">第${i+1}条</div><div id="Mp-At_${i+1}-Pr_1"><span class="ParagraphNum">１</span><span class="ParagraphSentence">${text}</span></div></section>`).join('');
const xml=`<Law><LawBody><LawTitle>キャッシュ試験法</LawTitle><MainProvision>${texts.map((text,i)=>`<Article Num="${i+1}"><ArticleTitle>第${i+1}条</ArticleTitle><Paragraph Num="1"><ParagraphSentence><Sentence>${text.replace(/<[^>]*>/g,'')}</Sentence></ParagraphSentence></Paragraph></Article>`).join('')}</MainProvision></LawBody></Law>`;
let browser;
before(async()=>{browser=await chromium.launch({channel:'chrome',headless:true});});
after(async()=>browser?.close());
async function open(t,lite){
  const context=await browser.newContext();t.after(()=>context.close());
  await context.addInitScript({content:`
    window.savedParts=new Set();window.extractions=0;window.markings=0;window.bodyAt=1700000000000;window.failure=false;
    const listeners=[];
    window.chrome={runtime:{id:'own',getManifest:()=>({version:'test'}),getURL:f=>'${origin}/'+f,onMessage:{addListener:f=>listeners.push(f)},
      sendMessage:message=>new Promise(resolve=>{
        if(window.failure)return resolve({ok:false});
        for(const listener of listeners)if(listener(message,{id:'own'},reply=>{
          if(message.action==='put' && reply.value) {
            for(const key of Object.keys(message.record.parts)) savedParts.add(message.context.view + ':' + key);
          }
          resolve(reply);
        })===true)return;
        resolve({});
      })},storage:{onChanged:{addListener(){}},local:{get:async(keys,callback)=>{const data={normalResponseCacheFrequency:'manual',liteDefTooltipEnabled:true};callback?.(data);return data;},set:async()=>{},remove:async()=>{}}}};
    window.EgovNormalLawContext={get:()=>({mode:'normal',lawId:'${lawId}',view:'/law/${lawId}',downloadedAt:bodyAt})};
    ${read('shared/egov-shared.js')}
    ${read('shared/definition-cache-background.js')}
  `});
  const hooks=`
    const rawExtract=extractDefinitions;extractDefinitions=(...args)=>{extractions++;return rawExtract(...args);};
    const rawMark=${lite?'markDefinedTermsInArticle':'markDefinedTerms'};
    ${lite?'markDefinedTermsInArticle':'markDefinedTerms'}=(...args)=>{markings++;return rawMark(...args);};
    window.definitionTest={start:async(search)=>{${lite?`referenceLawContext={mode:'lite',lawId,view:'current',downloadedAt:bodyAt};renderLawXml(${JSON.stringify(xml)});
      if(search){findInPage(search);window.initialHits=[...CSS.highlights.get('egov-lite-search')];}`:'await applyDefinitionTooltips();'}},
      off:()=>{${lite?'liteDefTooltipEnabled=false;clearLiteDefinitionTooltips();':'defTooltipEnabled=false;clearDefinitionTooltips();'}}};
  `;
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());if(url.origin!==origin)return route.abort();
    if(url.pathname.startsWith('/law/'))return route.fulfill({body:'<!doctype html><meta charset="utf-8"><div id="provisionview">'+html+'</div>',contentType:'text/html; charset=utf-8'});
    const file=url.pathname.slice(1);if(!file||file.includes('..'))return route.abort();
    let body=read(file);if(file==='viewer.js')body=body.replace('  loadLaw();',()=>hooks);
    return route.fulfill({body,contentType:file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'});
  });
  const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));t.after(()=>assert.deepEqual(errors,[]));
  const load=async({failure=false,fresh=false,search=''}={})=>{
    await page.goto(lite?origin+'/viewer.html?lawId='+lawId:origin+'/law/'+lawId);
    await page.evaluate(({failure,fresh})=>{window.failure=failure;if(fresh)window.bodyAt+=1000;},{failure,fresh});
    if(!lite){for(const file of ['shared/egov-app.js','shared/definition-cache.js','content-controller.js'])await page.addScriptTag({content:read(file)});
      await page.addScriptTag({content:read('content.js').replace('  startWhenDomReady(initializeLawPageFeatures);',()=>hooks)});}
    await page.evaluate(query=>definitionTest.start(query),search);
    try {
      await page.waitForFunction(()=>document.querySelectorAll('.egov-ext-defined-term,.lite-defined-term').length===3,null,{timeout:3000});
      // Definitions and article plans can be saved separately. Wait for all three fixture articles.
      if(!failure && await page.evaluate(()=>extractions>0)) {
        await page.waitForFunction(({selector,view})=>{
          const articles = [...document.querySelectorAll(selector)];
          return articles.length === 3 && articles.every(article=>savedParts.has(view + ':' + article.id));
        }, {selector:lite?'.law-article':'.Article',view:lite?'current':'/law/'+lawId},{timeout:10000});
      }
    } catch(error) {
      console.log(await page.evaluate(()=>({extractions,markings,parts:[...savedParts],body:document.body.innerText.slice(0,500),marks:document.querySelectorAll('.egov-ext-defined-term,.lite-defined-term').length})));
      console.log(errors);throw error;
    }
  };
  return {page,load};
}
test('definition cache ignores bookmark controls in signatures and paths, and bypasses disabled storage',async t=>{
  const {page,load}=await open(t,true);
  await load();
  const result=await page.evaluate(async()=>{
    const ctx={mode:'lite',lawId:'405AC0000000088',view:'test',downloadedAt:Date.now()};
    const root=document.createElement('article');
    root.innerHTML='<div class="law-num">1</div><p>用語を確認</p>';
    const gutter=document.createElement('button');
    gutter.type='button';gutter.className='lite-bookmark-gutter';gutter.dataset.bookmarkTargetKey='1';
    root.prepend(gutter);
    root.querySelector('div').classList.add('lite-bookmark-number-host');
    const p=root.querySelector('p'),node=p.firstChild;
    const api=EgovDefinitionCache;
    const first=await api.open(root,ctx);
    const defs=new Map([['用語',{term:'用語',definition:'意味',sourceEl:p}]]);
    first.setDefinitions(defs);
    const {signature}=await first.apply(root,'a',defs,'test',()=>false);
    first.setPart('a',signature,[{path:api.positions(root,[node]).get(node),text:node.data,matches:[{term:'用語',start:0,end:2}]}]);
    const deadline=performance.now()+10000;
    while(!savedParts.has('test:a')) {
      if(performance.now()>=deadline)throw Error('Timed out saving bookmark fixture test:a');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    gutter.remove();root.querySelector('div').classList.remove('lite-bookmark-number-host');
    const second=await api.open(root,ctx);
    const restored=second.definitions();
    const applied=await second.apply(root,'a',restored,'test',()=>false);
    let requests=0,reads=0;
    chrome.runtime.sendMessage=async()=>{requests++;return {}};
    chrome.storage.local.get=async()=>({normalResponseCacheFrequency:'always'});
    const dummy={get innerHTML(){reads++;return ''}};
    const disabled=await api.open(dummy,ctx);
    return {matched:restored?.get('用語')?.sourceEl===p,count:applied.count,
      text:p.querySelector('.test')?.textContent,skipped:disabled===null,requests,reads};
  });
  assert.deepEqual(result,{matched:true,count:1,text:'用語',skipped:true,requests:0,reads:0});
});
test('Lite keeps the same search ranges when generating and replaying definition links',async t=>{
  const {page,load}=await open(t,true);
  for(const cached of [false,true]){
    await load({search:'検査対象'});
    const state=await page.evaluate(()=>{
      const hits=[...CSS.highlights.get('egov-lite-search')];
      return {cached:extractions===0 && markings===0, count:hits.length,
        preserved:hits.every((r,i)=>r===initialHits[i] && r.toString()==='検査対象')};
    });
    assert.deepEqual(state,{cached,count:4,preserved:true});
  }
});
for(const lite of [false,true])test(`${lite?'Lite':'normal'} reload restores definition locations without extraction or searching, and failures fall back`,async t=>{
  const {page,load}=await open(t,lite);await load();
  assert.equal(await page.evaluate(()=>extractions),1);assert.ok(await page.evaluate(()=>markings)>0);
  const first=await page.locator(lite?'#law-content':'#provisionview').innerHTML();
  await load();
  assert.equal(await page.evaluate(()=>extractions),0);assert.equal(await page.evaluate(()=>markings),0);
  assert.equal(await page.locator(lite?'#law-content':'#provisionview').innerHTML(),first);
  await page.evaluate(async()=>{
    const cache=await caches.open('egov-definitions-v1');
    for(const key of await cache.keys()){
      const response=await cache.match(key),record=await response.json();
      for(const part of Object.values(record.parts))part.plan=[null];
      await cache.put(key,new Response(JSON.stringify(record),{headers:response.headers}));
    }
  });
  await load();
  assert.equal(await page.evaluate(()=>extractions),0);
  assert.ok(await page.evaluate(()=>markings)>0);
  assert.equal(await page.locator(lite?'#law-content':'#provisionview').innerHTML(),first);
  await load({fresh:true});
  assert.equal(await page.evaluate(()=>extractions),1);assert.ok(await page.evaluate(()=>markings)>0);
  await load({failure:true});
  assert.equal(await page.evaluate(()=>extractions),1);assert.ok(await page.evaluate(()=>markings)>0);
});
