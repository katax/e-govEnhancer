const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

function loader(fetch) {
  const cached = [], stored = [];
  const context = vm.createContext({
    fetch, AbortController, setTimeout, clearTimeout,
    readCachedLiteLaw: async () => null,
    EGOV_API_V2_BASE: 'https://example.test', liteLawLoadPromises: new Map(),
    getLiteLawDataUrl: (target, date = '') => `xml/${target}?asof=${date}`,
    getJapanDateString: () => '2026-09-27',
    findCurrentLawRevisionId: revisions => revisions[0]?.law_revision_id || '',
    cacheLiteLawXml: async (...args) => cached.push(args),
    chrome: { storage: { local: { set: async value => stored.push(value) } } },
  });
  const source = read('background.js');
  vm.runInContext(source.slice(source.indexOf('async function fetchLiteLawResponse('),
    source.indexOf('async function clearReferencesCache(')), context);
  return { context, cached, stored };
}
const response = value => ({ ok: true, json: async () => value, text: async () => value });

test('current law fetches only the resolved revision; concurrent callers share work', async () => {
  const urls = [];
  const { context, cached } = loader(async url => {
    urls.push(url);
    return response(url.startsWith('xml/') ? '<Law/>' : { revisions: [{ law_revision_id: 'rev' }] });
  });
  await Promise.all([context.loadLiteLaw('law'), context.loadLiteLaw('law')]);
  assert.equal(urls.length, 2);
  assert.equal(urls[1], 'xml/rev?asof=');
  assert.equal(cached.length, 0); // The worker must not store unparsed XML.
});

test('navigation consumes a completed prefetch once without refetching or saving unverified data', async () => {
  const urls = [];
  const {context,cached} = loader(async url => {
    urls.push(url);
    return response(url.startsWith('xml/') ? '<html>busy</html>' : {revisions:[{law_revision_id:'rev'}]});
  });
  const first = await context.requestLiteLaw({type:'egov-prefetch-lite-law',lawId:'law'});
  const next = await context.requestLiteLaw({type:'egov-load-lite-law',lawId:'law'});
  assert.equal(first,next);
  assert.equal(urls.length,2);
  assert.equal(cached.length,0);
  await context.requestLiteLaw({type:'egov-load-lite-law',lawId:'law'});
  assert.equal(urls.length,4);
});

test('revision failure falls back to dated law request', async () => {
  const urls = [];
  const { context } = loader(async url => {
    urls.push(url);
    if (!url.startsWith('xml/')) throw new Error('offline');
    return response('<Law/>');
  });
  const result = await context.loadLiteLaw('law');
  assert.equal(urls[1], 'xml/law?asof=2026-09-27');
  assert.equal(result.cacheTarget, 'law');
});

test('explicit revision starts fetching before revision history completes', async () => {
  let release;
  const urls = [];
  const { context } = loader(async url => {
    urls.push(url);
    if (!url.startsWith('xml/')) return new Promise(resolve => { release = () => resolve(response({ revisions: [] })); });
    return response('<Law/>');
  });
  const pending = context.loadLiteLaw('law', 'old');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(urls[1], 'xml/old?asof=');
  release();
  assert.equal((await pending).cacheTarget, 'old');
});

test('worker stages only network XML and commits once for the original viewer document and revision', async () => {
  const {context,cached}=loader();
  Object.assign(context,{URL,crypto:require('node:crypto').webcrypto});
  context.chrome.runtime={id:'t',getURL:f=>'chrome-extension://t/'+f};
  const sender={id:'t',documentId:'doc',tab:{id:2},url:'chrome-extension://t/viewer.html?lawId=L&revisionId=R'};
  const result={needsSave:true,xmlText:'XML',revisions:[],cacheTarget:'R',downloadedAt:Date.now(),currentRevisionId:'latest'};
  assert.equal(context.stageLiteSave({...result,fromCache:true},sender),undefined);
  assert.equal(context.stageLiteSave({...result,cacheTarget:'L'},sender),undefined);
  const token=context.stageLiteSave(result,sender);
  for(const change of [{id:'other'},{tab:{id:3}},{documentId:'other'},{url:sender.url+'2'}]) {
    assert.equal((await context.commitLiteSave(token,{...sender,...change})).ok,false);
  }
  assert.equal(cached.length,0);
  assert.ok((await context.commitLiteSave(token,sender)).ok);
  assert.equal(cached[0][0],'R');
  assert.equal(cached[0][3].currentRevisionId,'R');
  assert.ok((await context.commitLiteSave(token,sender)).retryLocally);
  assert.equal(cached.length,1);
  const first=context.stageLiteSave(result,sender);
  for(let i=0;i<4;i++)context.stageLiteSave(result,sender);
  assert.ok((await context.commitLiteSave(first,sender)).retryLocally);
  const expired=context.stageLiteSave(result,sender);
  context.Date=class extends Date {static now(){return Date.now()+16000;}};
  assert.ok((await context.commitLiteSave(expired,sender)).retryLocally);
});

test('timeout covers stalled response body', async () => {
  const { context } = loader(async (_url, { signal }) => ({
    ok: true,
    text: () => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  }));
  await assert.rejects(context.fetchLiteLawResponse('slow', 'text', {}, 5), /aborted/);
});

test('failed loads are released so a later request can retry', async () => {
  let failing = true;
  const { context } = loader(async url => {
    if (!url.startsWith('xml/')) return response({ revisions: [] });
    if (failing) throw new Error('offline');
    return response('<Law/>');
  });
  await assert.rejects(context.loadLiteLaw('law'), /offline/);
  failing = false;
  assert.equal((await context.loadLiteLaw('law')).cacheTarget, 'law');
});


async function loadViewer(xmlText, force = false) {
  let renders = 0, finishes = 0, message;
  const label = {};
  const context = vm.createContext({
    lawId: 'law', localRule: null, normalCacheUrl: '', articleElementsCache: [], contentEl: {}, revisionIdParam: '',
    revisions: [], currentRevisionId: '', forceLiteDownload: force,
    lawLoadGeneration: 0, referenceAnalysisGeneration: 0, referenceLawContext: null, referencePrefetchPending: false,
    resetLiteArticleBookmarkGutters() {}, cancelLiteScrollCorrection() {},
    EgovLawUpdates: { setButtonState() {} }, scheduleLiteLawUpdateCheck() {}, runWhenIdle() {},
    document: { getElementById: () => label },
    chrome: { runtime: { sendMessage: async value => {
      if (value.type !== 'egov-load-lite-law') return { ok: true };
      message = value;
      return { ok: true, cacheTarget: 'law', currentRevisionId: 'rev', revisions: [], xmlText, downloadedAt: 1792857600000 };
    } } },
    parseLawXmlForRender: text => ({ doc:{querySelector:()=>null}, law:text }),
    firstChildOfTag: () => ({}), childElements: () => [{tagName:'MainProvision',textContent:'本文'}],
    renderParsedLawXml: ({law:text}) => { renders++; assert.equal(text, xmlText); return text; },
    jumpToInitialHash() {}, renderRevisionSelect() {},
    finishLawLoad: async () => { finishes++; },
  });
  const source = read('viewer.js');
  vm.runInContext(source.slice(source.indexOf('  function parseDownloadedLaw('), source.indexOf('  function isInputActive()')), context);
  await context.loadLaw();
  return { renders, finishes, message, label };
}

test('Lite renders returned XML without requiring a saved cache entry', async () => {
  const result = await loadViewer('<Law/>');
  assert.equal(result.renders, 1);
  assert.equal(result.finishes, 1);
  assert.match(result.label.textContent, /法令ファイル取得日時：/);
  assert.equal(result.message.force, false);
});

test('Lite manual download explicitly bypasses cached content', async () => {
  const result = await loadViewer('<Law/>', true);
  assert.equal(result.renders, 1);
  assert.equal(result.message.force, true);
});

test('direct manual reacquisition resolves the latest revision even when the viewer previously displayed an old one', async () => {
  let requestedUrl;
  const context = vm.createContext({
    forceLiteDownload: true, revisionIdParam: '', lawId: 'law', currentRevisionId: 'old', revisions: [],
    findCurrentLawRevisionId: entries => entries.find(entry => entry.current_revision_status === 'CurrentEnforced')?.law_revision_id || '',
    getJapanDateString: () => '2026-10-25', getLiteLawDataUrl: target => `https://test/${target}`,
    fetchWithTimeout: async url => { requestedUrl = url; return new Response('<Law/>'); },
    cacheLiteLawXml: async () => {},
    loadRevisions: async () => { context.revisions = [{ law_revision_id: 'latest', current_revision_status: 'CurrentEnforced' }]; },
  });
  const source = read('viewer.js');
  vm.runInContext(source.slice(source.indexOf('  async function loadLiteLawDirectly('), source.indexOf('  async function finishLawLoad(')), context);
  const result = await context.loadLiteLawDirectly();
  assert.equal(result.currentRevisionId, 'latest');
  assert.equal(requestedUrl, 'https://test/latest');
});
