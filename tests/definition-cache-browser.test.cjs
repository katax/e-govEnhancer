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
    window.definitionWrites=0;window.extractions=0;window.markings=0;window.bodyAt=1700000000000;window.failure=false;
    const listeners=[];
    window.chrome={runtime:{id:'own',getManifest:()=>({version:'test'}),getURL:f=>'${origin}/'+f,onMessage:{addListener:f=>listeners.push(f)},
      sendMessage:message=>new Promise(resolve=>{
        if(window.failure)return resolve({ok:false});
        for(const listener of listeners)if(listener(message,{id:'own'},reply=>{if(message.action==='put'&&reply.value)definitionWrites++;resolve(reply);})===true)return;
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
    window.definitionTest={start:async()=>{${lite?`referenceLawContext={mode:'lite',lawId,view:'current',downloadedAt:bodyAt};renderLawXml(${JSON.stringify(xml)});`:'await applyDefinitionTooltips();'}},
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
  const load=async({failure=false,fresh=false}={})=>{
    await page.goto(lite?origin+'/viewer.html?lawId='+lawId:origin+'/law/'+lawId);
    await page.evaluate(({failure,fresh})=>{window.failure=failure;if(fresh)window.bodyAt+=1000;},{failure,fresh});
    if(!lite){for(const file of ['shared/egov-app.js','shared/definition-cache.js','content-controller.js'])await page.addScriptTag({content:read(file)});
      await page.addScriptTag({content:read('content.js').replace('  startWhenDomReady(initializeLawPageFeatures);',()=>hooks)});}
    await page.evaluate(()=>definitionTest.start());
    try {
      await page.waitForFunction(()=>document.querySelectorAll('.egov-ext-defined-term,.lite-defined-term').length===3,null,{timeout:3000});
      if(!failure && await page.evaluate(()=>extractions>0))await page.waitForFunction(()=>definitionWrites>0,null,{timeout:3000});
    } catch(error) {
      console.log(await page.evaluate(()=>({extractions,markings,definitionWrites,body:document.body.innerText.slice(0,500),marks:document.querySelectorAll('.egov-ext-defined-term,.lite-defined-term').length})));
      console.log(errors);throw error;
    }
  };
  return {page,load};
}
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
