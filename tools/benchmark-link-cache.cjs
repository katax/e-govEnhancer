// Local-only benchmark. Runtime sources are instrumented in browser memory;
// extension files and existing caches are never changed.
// NODE_PATH=<Playwright module directory> node tools/benchmark-link-cache.cjs
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const normalCache = 'tmp/egov-download-response-cache/';
const records = JSON.parse(read(normalCache + 'index.json')).map(row => row[1]);
const civil = records.find(row => row.url.includes('/129AC0000000089/') && row.url.endsWith('_law.html'));
const admin = records.find(row => row.url.endsWith('/SelectLawTextData.json'));
const cases = [
  { mode: 'normal', title: '民法', lawId: '129AC0000000089', text: read(normalCache + civil.bodyFile) },
  { mode: 'normal', title: '会社法', lawId: '417AC0000000086', text: read('tmp/company-native-law.html') },
  { mode: 'lite', title: '行政手続法', lawId: '405AC0000000088', json: read(normalCache + admin.bodyFile) },
  { mode: 'lite', title: '刑事訴訟規則', lawId: 'COURTRULECRIMPROC001', text: read('data/court-rules/criminal-procedure.xml'), slug: 'criminal-procedure' },
  { mode: 'lite', title: '民事訴訟規則', lawId: 'COURTRULECIVILPROC01', text: read('data/court-rules/civil-procedure.xml'), slug: 'civil-procedure' },
];

function hooks(lite) {
  return `
    let benchDomCpuMs = 0;
    ${lite ? '' : `
    const benchExtract = extractDefinitions;
    extractDefinitions = (...args) => {window.definitionExtractions++;return benchExtract(...args);};
    const benchFind = findReferenceTargetElement, benchMake = makeReferenceClickable;
    findReferenceTargetElement = (...args) => {const start=performance.now();try{return benchFind(...args);}finally{benchDomCpuMs+=performance.now()-start;}};
    makeReferenceClickable = (...args) => {const start=performance.now();try{return benchMake(...args);}finally{benchDomCpuMs+=performance.now()-start;}};
    `}
    globalThis.bench = {
      domCpu: () => benchDomCpuMs,
      resetCpu: () => {benchDomCpuMs=0;},
      root: () => ${lite ? 'contentEl' : 'getDefinitionRoot()'},
      reset() {
        ${lite ? "clearLiteDefinitionTooltips(); articleElementsCache = [...contentEl.querySelectorAll('.law-article')]; rebuildArticleIndex();" : 'clearDefinitionTooltips(); invalidateArticleCache();'}
        clearExternalReferenceLinks();
        externalReferencesEnabled = true;
      },
      extract() {
        let result = extractDefinitions();
        if (result && typeof result.next === 'function') {
          let step; do { step = result.next(); } while (!step.done);
          result = step.value;
        }
        return result;
      },
      mark(defs, visibleOnly = false) {
        ${lite ? `const matcher = createLiteDefinitionMatcher(defs);
        return [...contentEl.querySelectorAll('.law-article')].reduce((n, article) => {
          const rect = article.getBoundingClientRect();
          return n + (visibleOnly && (rect.bottom < -1200 || rect.top > innerHeight + 1200)
            ? 0 : markDefinedTermsInArticle(article, matcher));
        }, 0);` : 'return markDefinedTerms(defs);'}
      },
      apply: refs => applyReferenceLinksForLaw(refs, {clear:true}),
      applyMore: refs => applyReferenceLinksForLaw(refs),
      articles: () => ${lite ? "[...contentEl.querySelectorAll('.law-article')]" : 'getAllArticles()'},
      referenceOptions: () => ({lawId:${lite ? 'lawId' : 'getCurrentLawIdFromUrl()'},lawTitle:${lite ? 'lawTitleText' : 'getCurrentLawName()'},baseUrl:${lite ? 'sourceUrl || location.href' : 'location.href'}}),
      ${lite ? '' : 'definitionApply: applyDefinitionTooltips,'}
      ${lite ? 'render: renderLawXml,' : ''}
    };
  `;
}

async function measureReverseOnly(config) {
  const b=bench,root=b.root(),original=root.innerHTML,options=b.referenceOptions();
  const reset=async()=>{root.innerHTML=original;b.reset();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));b.resetCpu();};
  await reset();
  const refs=EgovShared.mergeLawReferences(await EgovShared.collectInternalLawReferencesAsync(root,options));
  const cache=await caches.open('link-cache-benchmark-only'),key=new URL('/benchmark/refs',location.href).href;
  const text=JSON.stringify(refs);await cache.put(key,new Response(text));
  const samples=[];
  for(let i=-1;i<5;i++){
    console.log('[benchmark] reverse-only iteration '+i);
    const row={};let baselineHtml,cacheHtml;
    for(const hit of i%2===0?[true,false]:[false,true]) {
      await reset();const start=performance.now();
      if(hit){const saved=await(await cache.match(key)).json();row.readMs=performance.now()-start;await b.apply(saved);
        row.hitMs=performance.now()-start;row.hitDomCpuMs=b.domCpu();cacheHtml=root.innerHTML;
      }else{const empty=await EgovShared.mergeLawReferencesAsync([{}]);await b.apply(empty);
        const t=performance.now();const internal=await EgovShared.collectInternalLawReferencesAsync(root,options);row.analyzeMs=performance.now()-t;
        const merged=await EgovShared.mergeLawReferencesAsync([empty,internal]);await b.applyMore(merged);
        row.baseMs=performance.now()-start;row.baseDomCpuMs=b.domCpu();baselineHtml=root.innerHTML;
      }
    }
    if(baselineHtml!==cacheHtml)throw Error('Reversed-order DOM differs');
    if(i>=0)samples.push(row);
  }
  return {referenceTargets:Object.keys(refs).length,bytes:new Blob([text]).size,samples};
}

async function measureImplementedDefinitions() {
  const b=bench,root=b.root(),original=root.innerHTML;
  const reset=async()=>{root.innerHTML=original;b.reset();await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));};
  await reset();await b.definitionApply();
  for(let count=0;window.definitionWrites===0&&count<100;count++)await new Promise(resolve=>setTimeout(resolve,20));
  if(!window.definitionWrites)throw Error('Implemented cache was not saved');
  const expected=root.innerHTML,samples=[];
  for(let i=-1;i<5;i++){
    const row={};
    await reset();const helper=window.EgovDefinitionCache;window.EgovDefinitionCache=undefined;
    let start=performance.now();
    try{await b.definitionApply();row.beforeMs=performance.now()-start;}finally{window.EgovDefinitionCache=helper;}
    if(root.innerHTML!==expected)throw Error('Current definition output differs');
    await reset();const extractions=window.definitionExtractions;start=performance.now();
    await b.definitionApply();row.hitMs=performance.now()-start;
    if(root.innerHTML!==expected||window.definitionExtractions!==extractions)throw Error('Implemented cache did not skip extraction with identical output');
    if(i>=0)samples.push(row);
  }
  return {samples};
}

// This benchmark function runs entirely within the browser.
async function measure(config) {
  const b = window.bench, root = b.root(), samples = [];
  const original = root.innerHTML;
  const cache = await caches.open('link-cache-benchmark-only');
  const refKey = new URL('/benchmark/refs', location.href).href;
  const defKey = new URL('/benchmark/defs', location.href).href;
  const posKey = new URL('/benchmark/positions', location.href).href;
  const ms = () => performance.now();
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  async function reset() { root.innerHTML = original; b.reset(); await frame(); }
  const serializeDefs = defs => [...defs.values()].map(def => {
    const row = {};
    for (const [key, value] of Object.entries(def)) row[key] = value instanceof Element ? {id:value.id} : value;
    return row;
  });
  const restoreDefs = rows => new Map(rows.map(row => {
    const def = {};
    for (const [key, value] of Object.entries(row)) def[key] = value && typeof value === 'object' && 'id' in value
      ? document.getElementById(value.id) : value;
    return [def.term, def];
  }));
  const nodePath = node => {
    const parts = [];
    while (node !== root) { parts.push([...node.parentNode.childNodes].indexOf(node)); node = node.parentNode; }
    return parts.reverse();
  };
  const locate = parts => parts.reduce((node, index) => node.childNodes[index], root);
  const capturePositions = defs => {
    const paths = new WeakMap();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node; while ((node = walker.nextNode())) paths.set(node, nodePath(node));
    const plan = [], replace = Node.prototype.replaceChild;
    Node.prototype.replaceChild = function(next, previous) {
      if (paths.has(previous) && next instanceof DocumentFragment) plan.push({
        path:paths.get(previous), text:previous.nodeValue,
        children:[...next.childNodes].map(child => child.nodeType === Node.TEXT_NODE
          ? {text:child.nodeValue} : {text:child.textContent,term:child.dataset.term,className:child.className}),
      });
      return replace.call(this,next,previous);
    };
    try { b.mark(defs); } finally { Node.prototype.replaceChild = replace; }
    return plan;
  };
  const replay = plan => {
    // Resolve all paths before mutations change child offsets.
    const nodes = plan.map(row => locate(row.path));
    for (let i=0;i<plan.length;i++) {
      const row=plan[i],node=nodes[i];
      if (!node || node.nodeValue !== row.text) throw Error('Position cache mismatch');
      const fragment=document.createDocumentFragment();
      for (const part of row.children) {
        if (part.term) { const span=document.createElement('span');span.className=part.className;
          span.dataset.term=part.term;span.tabIndex=0;span.textContent=part.text;fragment.append(span);
        } else fragment.append(document.createTextNode(part.text));
      }
      node.parentNode.replaceChild(fragment,node);
    }
  };
  const options = b.referenceOptions();
  const progress = label => console.log('[benchmark] '+config.title+': '+label);
  progress('preparing definitions');
  await reset();
  const defs=b.extract(), defRows=serializeDefs(defs);
  progress('definitions extracted ('+defs.size+' terms), preparing positions');
  const plan=capturePositions(defs), expected=root.innerHTML;
  await reset(); replay(plan);
  if (root.innerHTML!==expected) throw Error('Position-cache output differs from current implementation');
  await reset();
  const refs=EgovShared.mergeLawReferences(await EgovShared.collectInternalLawReferencesAsync(root,options));
  progress('reverse references prepared ('+Object.keys(refs).length+' targets)');
  const refText=JSON.stringify(refs),defText=JSON.stringify(defRows),posText=JSON.stringify({defs:defRows,plan});
  const saveStart=ms();
  await cache.put(refKey,new Response(refText));await cache.put(defKey,new Response(defText));await cache.put(posKey,new Response(posText));
  const prototypeSaveMs=ms()-saveStart;
  for(let iteration=-1;iteration<5;iteration++) {
    progress('iteration '+iteration);
    const row={};
    await reset(); let t=ms();const definitions=b.extract();row.definitionExtractMs=ms()-t;
    t=ms();row.definitionMarks=b.mark(definitions);row.definitionMarkMs=ms()-t;
    row.definitionTotalMs=row.definitionExtractMs+row.definitionMarkMs;
    await reset();t=ms();const restored=restoreDefs(await (await cache.match(defKey)).json());row.definitionReadRestoreMs=ms()-t;
    t=ms();b.mark(restored);row.definitionCachedMarkMs=ms()-t;
    row.definitionExtractionHitMs=row.definitionReadRestoreMs+row.definitionCachedMarkMs;
    await reset();t=ms();const saved=await (await cache.match(posKey)).json();restoreDefs(saved.defs);replay(saved.plan);row.definitionPositionHitMs=ms()-t;
    if(root.innerHTML!==expected)throw Error('Replay verification failed');
    if(config.mode==='lite') {
      await reset();t=ms();const visibleDefs=b.extract();row.definitionVisibleExtractMs=ms()-t;
      t=ms();row.visibleMarks=b.mark(visibleDefs,true);row.definitionVisibleMarkMs=ms()-t;
      row.definitionVisibleTotalMs=row.definitionVisibleExtractMs+row.definitionVisibleMarkMs;
    }
    // Same sequence as the current internal-reference pipeline, including normal-mode indexing.
    await reset();const start=ms();
    t=ms();const external=await EgovShared.mergeLawReferencesAsync([{}]);row.reverseInitialMergeMs=ms()-t;
    t=ms();await b.apply(external);row.reverseIndexAndInitialApplyMs=ms()-t;
    t=ms();const internal=await EgovShared.collectInternalLawReferencesAsync(root,options);row.reverseAnalyzeMs=ms()-t;
    t=ms();const merged=await EgovShared.mergeLawReferencesAsync([external,internal]);row.reverseMergeMs=ms()-t;
    if(JSON.stringify(merged)!==refText)throw Error('Reference cache data differs from current pipeline');
    t=ms();await b.applyMore(merged);row.reverseApplyMs=ms()-t;row.reverseTotalMs=ms()-start;
    const count=root.querySelectorAll('.egov-ext-reference-clickable,.egov-lite-reference-clickable').length;
    const expectedReferences=root.innerHTML;
    await reset();t=ms();const cached=await (await cache.match(refKey)).json();row.reverseReadMs=ms()-t;
    t=ms();await b.apply(cached);row.reverseCachedApplyMs=ms()-t;
    row.reverseHitMs=row.reverseReadMs+row.reverseCachedApplyMs;
    if(root.querySelectorAll('.egov-ext-reference-clickable,.egov-lite-reference-clickable').length!==count)
      throw Error('Reference-cache output count differs');
    if(root.innerHTML!==expectedReferences)throw Error('Reference-cache DOM differs');
    row.reverseMarks=count;
    if(iteration>=0)samples.push(row);
  }
  await reset();
  return {articles:b.articles().length,terms:defs.size,definitionPlanTextNodes:plan.length,
    referenceOptions:options,anchorExamples:[...root.querySelectorAll('a[href]')].slice(0,3).map(a=>a.getAttribute('href')),
    referenceTargets:Object.keys(refs).length,referenceSources:Object.values(refs).reduce((n,row)=>n+row.externalLawSources.length,0),
    bytes:{references:new Blob([refText]).size,definitions:new Blob([defText]).size,definitionsAndPositions:new Blob([posText]).size},
    prototypeSaveMs,samples};
}

(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const results=[];
  try {
    for(const item of cases.filter(item=>(!process.argv[2] || item.title.includes(process.argv[2]))
      && (!process.argv.includes('--implemented-definitions') || item.mode==='normal'))) {
      console.log('Starting '+item.mode+' '+item.title);
      const context=await browser.newContext({viewport:{width:1365,height:900}});
      await context.addInitScript(()=>{
        window.definitionWrites=0;window.definitionExtractions=0;
        const acquired=Date.now()-10000;
        window.EgovNormalLawContext={get:lawId=>({mode:'normal',lawId,view:location.pathname,downloadedAt:acquired})};
        window.chrome={runtime:{getURL:f=>'https://bench.test/'+f,sendMessage:async message=>{
          if(message.type==='egov-definition-cache'){
            const store=window.EgovDefinitionCacheStore;
            const value=message.action==='get'?await store.get(message.context):await store.put(message.context,message.record);
            if(message.action==='put'&&value)window.definitionWrites++;
            return {ok:true,value};
          }return {};
        },onMessage:{addListener(){}},openOptionsPage(){}},
          storage:{onChanged:{addListener(){}},local:{get:async(keys,callback)=>{const value={liteDefTooltipEnabled:false};callback?.(value);return value;},set:async()=>{},remove:async()=>{}}}};
      });
      const lite=item.mode==='lite';
      await context.route('**/*',async route=>{
        const url=new URL(route.request().url());
        if(url.origin!=='https://bench.test')return route.abort();
        if(!lite&&url.pathname.startsWith('/law/'))return route.fulfill({contentType:'text/html',body:'<!doctype html><div id="provisionview"></div>'});
        const file=url.pathname.slice(1);if(!file||file.includes('..'))return route.abort();
        let body=read(file);
        if(file==='viewer.js')body=body.replace('  loadLaw();',()=>hooks(true));
        return route.fulfill({body,contentType:file.endsWith('.js')?'application/javascript':file.endsWith('.css')?'text/css':'text/html'});
      });
      const page=await context.newPage(),errors=[];
      page.on('console',message=>{if(message.text().startsWith('[benchmark]'))console.log(message.text());});
      page.on('pageerror',error=>errors.push(error.message));
      await page.goto(lite?`https://bench.test/viewer.html?${item.slug?'localRule='+item.slug:'lawId='+item.lawId}`:`https://bench.test/law/${item.lawId}`);
      if(lite) {
        await page.waitForFunction(()=>!!window.bench);
        await page.evaluate(item=>bench.render(item.json?EgovNormalCacheReader.xml({text:item.json,lawId:item.lawId,lawData:{LawTitle:item.title}}):item.text),item);
      } else {
        await page.evaluate(text=>{const doc=new DOMParser().parseFromString(text,'text/html');doc.querySelectorAll('script,style,link').forEach(node=>node.remove());document.getElementById('provisionview').innerHTML=doc.body.innerHTML;},item.text);
        const files=['shared/egov-shared.js','shared/egov-app.js','content-controller.js'];
        if(process.argv.includes('--implemented-definitions'))files.push('shared/definition-cache.js','shared/definition-cache-background.js');
        for(const file of files)await page.addScriptTag({content:read(file)});
        await page.addStyleTag({content:read('content.css')});
        await page.addScriptTag({content:read('content.js').replace('  startWhenDomReady(initializeLawPageFeatures);',()=>hooks(false))});
      }
      const result=await page.evaluate(process.argv.includes('--implemented-definitions')?measureImplementedDefinitions
        :process.argv.includes('--reverse-only')?measureReverseOnly:measure,{mode:item.mode,title:item.title,lawId:item.lawId});
      assert.deepEqual(errors,[]);
      const median={};
      for(const key of Object.keys(result.samples[0]))median[key]=result.samples.map(row=>row[key]).sort((a,b)=>a-b)[2];
      results.push({mode:item.mode,title:item.title,lawId:item.lawId,...result,median});
      fs.writeFileSync(path.join(root,'tmp/link-cache-benchmark-partial.json'),JSON.stringify(results,null,2));
      console.log(JSON.stringify({mode:item.mode,title:item.title,articles:result.articles,terms:result.terms,median}));
      await context.close();
    }
    const output={date:new Date().toISOString(),browser:await browser.version(),repetitions:5,warmups:1,
      notes:['No network; law rendering excluded; independent feature runs on clean DOM.',
        'Definition timings are active synchronous processing, not idle scheduling or painting.',
        'Lite full marking is entire-law scrolling work, not initial viewport latency; visible marking is also measured.',
        'Reverse timings include current async scheduling. Internal-law scope only; API data already cached separately.',
        'Local-rule internal reference rows are empty in the current shared collector; zero-mark rows are not evidence of reverse-link acceleration.',
        'Native HTML is mounted with extension CSS, without the e-Gov application shell/site stylesheet. This is an isolated benchmark, not a live-site trace.',
        'Browser idle scheduling varies substantially; retain all samples and interpret medians, not a single slow run.',
        ...(process.argv.includes('--reverse-only') ? ['Diagnostic reverse-only run: baseline/cache order alternates; DOM CPU measures target lookup and link mutation only, not indexing/analysis or total CPU.'] : []),
        ...(process.argv.includes('--implemented-definitions') ? ['Uses the actual definition apply/cache code and Cache Storage. Baseline bypasses the cache helper. Background storage executes in the same test page; extension message transport is excluded. Only definition timings apply to this result.'] : []),
        'Cache hit prototypes include real Cache Storage read/JSON parse and definition element rebinding.',
        'Position replay is an experimental prototype on identical DOM; output equality checked. No production changes.',
        'Warm local Cache Storage, no extension messaging or production version validation. No whole-page-load speed claim.'],results};
    const destination=process.argv.includes('--implemented-definitions') ? 'docs/research/2026-11-21-definition-cache-implemented-company.json'
      :process.argv.includes('--reverse-only') ? 'docs/research/2026-11-21-link-cache-company-reverse-check.json'
      : process.argv[2] ? 'docs/research/2026-11-21-link-cache-company-results.json'
      : 'docs/research/2026-11-21-link-cache-results.json';
    fs.writeFileSync(path.join(root,destination),JSON.stringify(output,null,2));
    console.log('Saved '+destination);
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
