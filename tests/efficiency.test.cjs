const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto, createHash } = require('node:crypto');
const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

function cacheEnvironment() {
  const stores = new Map(), settings = { normalResponseCacheFrequency: 'manual', normalResponseCacheCapacityMiB: 4 };
  const touches = {};
  let now = Date.now(), matches = 0, writes = 0, lock = Promise.resolve();
  const caches = {
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    open: async name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const data = stores.get(name), keyOf = key => typeof key === 'string' ? key : key.url;
      return {
        keys: async () => [...data.keys()].map(url => ({ url })),
        match: async key => { matches++; return data.get(keyOf(key))?.clone(); },
        put: async (key, value) => { writes++; data.set(keyOf(key), value.clone()); },
        delete: async key => data.delete(keyOf(key)),
      };
    },
  };
  function context() {
    class Clock extends Date { static now() { return now; } }
    const realm = vm.createContext({
      Date: Clock, crypto: webcrypto, URL, TextEncoder, Response, Headers, caches,
      chrome: { storage: {
        local: { get: async () => ({ ...settings }), set: async values => Object.assign(settings, values) },
        session: { get: async () => ({ ...touches }), set: async values => Object.assign(touches, values),
          remove: async key => { delete touches[key]; } },
      } },
      navigator: { locks: { request: (_, task) => { const next = lock.then(task, task); lock = next.catch(() => {}); return next; } } },
    });
    vm.runInContext(read('shared/egov-shared.js'), realm);
    return realm.EgovShared;
  }
  return { context, caches, stores, settings, matches: () => matches, writes: () => writes,
    now: () => now, advance: ms => { now += ms; } };
}

for (const delay of [10, 61000]) test('another viewer refreshes eviction order after ' + delay + 'ms', async () => {
  const env = cacheEnvironment(), a = env.context(), b = env.context();
  env.settings.normalResponseCacheCapacityMiB = 1;
  const save = id => a.cacheLiteLawXml(id, id.repeat(365000));
  await save('A'); env.advance(1); await save('B'); env.advance(delay);
  await b.readCachedLiteLaw('A'); env.advance(1); await save('C');
  assert.ok(await a.readCachedLiteLaw('A'));
  assert.equal(await a.readCachedLiteLaw('B'), null);
  assert.ok(await a.readCachedLiteLaw('C'));
});

test('failed insertion never evicts and interrupted cleanup resumes under a new lock', async () => {
  const env = cacheEnvironment(), shared = env.context();
  env.settings.normalResponseCacheCapacityMiB = 1;
  const save = id => shared.cacheLiteLawXml(id, id.repeat(365000));
  await save('A'); env.advance(1); await save('B'); env.advance(1);
  const open = env.caches.open;
  const fail = method => {
    env.caches.open = async name => {
      const cache = await open(name);
      cache[method] = async () => { throw Error('interrupted'); };
      return cache;
    };
  };
  fail('put');
  await assert.rejects(save('C'), /interrupted/);
  env.caches.open = open;
  const cache = await open('egov-lite-law-xml-v4');
  assert.equal((await cache.keys()).length, 2);
  assert.equal(await env.context().readCachedLiteLaw('C'), null);
  assert.equal((await cache.keys()).length, 2);
  fail('delete');
  await assert.rejects(save('C'), /interrupted/);
  assert.equal((await cache.keys()).length, 3);
  assert.ok(await env.context().readCachedLiteLaw('B'));
  assert.ok(env.settings.lawCachePendingTrim);
  await assert.rejects(save('D'), /interrupted/);
  env.caches.open = open;
  const restarted = env.context();
  assert.ok(await restarted.readCachedLiteLaw('C'));
  assert.equal(await restarted.readCachedLiteLaw('A'), null);
  assert.ok(await restarted.readCachedLiteLaw('B'));
  assert.equal(env.settings.lawCachePendingTrim, null);
});

test('late writes cannot resurrect an evicted version, even after worker restart', async () => {
  const env = cacheEnvironment(), shared = env.context(), old = env.now();
  env.settings.normalResponseCacheCapacityMiB = 1;
  for (const id of ['A','B','C']) {
    env.advance(10);
    await shared.cacheLiteLawXml(id, id.repeat(365000), env.caches, {downloadedAt:env.now()});
  }
  const restarted = env.context();
  await restarted.cacheLiteLawXml('A', 'stale', env.caches, {downloadedAt:old});
  assert.equal(await restarted.readCachedLiteLaw('A'), null);
  assert.ok(await restarted.readCachedLiteLaw('B'));
  env.advance(1);
  await restarted.cacheLiteLawXml('A', 'fresh', env.caches, {downloadedAt:env.now()});
  assert.equal((await restarted.readCachedLiteLaw('A')).xmlText, 'fresh');
});

test('blocked writes honor frequency and capacity at lock acquisition', async () => {
  for (const always of [true, false]) {
    const env = cacheEnvironment(), shared = env.context(), peer = env.context();
    let release;
    const gate = new Promise(r => { release = r; });
    const block = shared.withLawCache(() => gate);
    const save = peer.cacheLiteLawXml('A', 'x'.repeat(1200000));
    await new Promise(resolve => setImmediate(resolve));
    if (always) env.settings.normalResponseCacheFrequency = 'always';
    else env.settings.normalResponseCacheCapacityMiB = 1;
    release();
    await Promise.all([block, save]);
    assert.equal(env.writes(), 0);
  }
});

test('repeated cache writes reuse metadata instead of reading every saved response', async () => {
  const env = cacheEnvironment(), shared = env.context();
  for (let i = 0; i < 100; i++) await shared.cacheLiteLawXml(`law-${i}`, '<Law>test</Law>');
  assert.equal(env.matches(), 0);
  const restarted = env.context();
  await restarted.cacheLiteLawXml('after-restart', '<Law>test</Law>');
  assert.equal(env.matches(), 100); // One reconstruction after restart.
  await restarted.cacheLiteLawXml('another', '<Law>test</Law>');
  assert.equal(env.matches(), 100);
});

test('cold cache reads are bounded, preserve eviction order and drain before unlocking on error', async () => {
  const env = cacheEnvironment(), shared = env.context();
  const name = 'egov-test', cache = await env.caches.open(name);
  const urls = Array.from({ length: 20 }, (_, i) => 'https://example.test/' + i);
  const headers = { 'x-saved': '1', 'x-bytes': '10' };
  for (const url of urls) await cache.put(url, new Response(null, { headers }));
  const access = await env.caches.open('egov-law-cache-access-v1');
  await access.put(urls[0], new Response(null, { headers: { ...headers, 'x-accessed': '5' } }));
  let active = 0, peak = 0, fail = true;
  const match = cache.match;
  cache.match = async key => {
    if (fail && key.url === urls[2]) throw Error('read failure');
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, key.url === urls[1] ? 10 : 0));
    active--;
    return match(key);
  };
  const trim = () => shared.withLawCache(() => shared.trimLawCaches(cache, name, 180, 0, urls[3], env.caches));
  await assert.rejects(trim(), /read failure/);
  assert.equal(active, 0);
  assert.equal((await cache.keys()).length, 20);
  fail = false;
  await trim();
  assert.ok(peak > 1 && peak <= 8);
  assert.deepEqual((await cache.keys()).map(k => k.url), urls.filter(url => url !== urls[1]));
});

test('warm reads retain the download date and persist only access metadata after a minute', async () => {
  const env = cacheEnvironment(), shared = env.context();
  await shared.cacheLiteLawXml('law', '<Law>test</Law>');
  const original = await shared.readCachedLiteLaw('law');
  for (let i = 0; i < 20; i++) { env.advance(1000); await shared.readCachedLiteLaw('law'); }
  assert.equal(env.writes(), 1);
  env.advance(40000);
  assert.equal((await shared.readCachedLiteLaw('law')).downloadedAt, original.downloadedAt);
  assert.equal(env.writes(), 2);
  const [body] = env.stores.get('egov-lite-law-xml-v4').values();
  const [access] = env.stores.get('egov-law-cache-access-v1').values();
  assert.equal(Number(body.headers.get('x-accessed')), original.downloadedAt);
  assert.ok(Number(access.headers.get('x-accessed')) > original.downloadedAt);
  assert.equal(await access.text(), '');
});

test('the internal reference pass returns changes only and merges shared targets', async () => {
  const realm = vm.createContext({ setTimeout, performance });
  vm.runInContext(read('shared/egov-shared.js'), realm);
  const result = await realm.EgovShared.mergeChangedLawReferencesAsync({
    '1': { externalLawSources: [{ sourceLawId: 'A', sourceUrl: '/one' }] },
    '2': { externalLawSources: [{ sourceLawId: 'A', sourceUrl: '/two' }] },
  }, {
    '2': { externalLawSources: [{ sourceLawId: 'B', sourceUrl: '/internal' }] },
    '3': { externalLawSources: [{ sourceLawId: 'B', sourceUrl: '/other' }] },
  });
  assert.deepEqual(Object.keys(result), ['2', '3']);
  assert.equal(result['2'].externalLawSources.length, 2);
  assert.equal(result['3'].externalLawSources.length, 1);
});

test('highlight hit detection measures matching ranges in the pointed article only', () => {
  const article = {};
  const other = {};
  const node = { parentElement: { closest: () => article }, isConnected: true };
  const otherNode = { parentElement: { closest: () => other }, isConnected: true };
  const realm = vm.createContext({
    Element: class {},
    document: { caretPositionFromPoint: () => ({ offsetNode: node, offset: 1 }) },
  });
  vm.runInContext(read('shared/egov-shared.js'), realm);
  let measurements = 0;
  let left = 10;
  const makeRange = (container, measure) => ({
    startContainer: container, endContainer: container, comparePoint: () => 0,
    getClientRects: measure,
  });
  const memo = makeRange(node, () => {
    measurements++;
    return [{ left, right: left + 10, top: 10, bottom: 20 }];
  });
  const withoutMemo = makeRange(node, () => assert.fail('Non-memo range measured'));
  const unrelated = makeRange(otherNode, () => assert.fail('Unrelated article measured'));
  const find = realm.EgovShared.createHighlightHitIndex({ yellow: [memo, withoutMemo, unrelated] }, () => 1);
  assert.equal(measurements, 0);
  assert.equal(find(15, 15, range => range === memo).range, memo);
  left = 30;
  assert.equal(find(15, 15, range => range === memo), null);
  assert.equal(find(35, 15, range => range === memo).range, memo);
  assert.equal(measurements, 3);
});

test('another context replacing an existing key invalidates sizes before eviction', async () => {
  const env = cacheEnvironment(), worker = env.context(), viewer = env.context();
  await worker.cacheLiteLawXml('A', 'x'.repeat(100000));
  await worker.cacheLiteLawXml('B', 'x'.repeat(100000));
  env.advance(1);
  await viewer.cacheLiteLawXml('A', 'x'.repeat(800000));
  env.settings.normalResponseCacheCapacityMiB = 1;
  await worker.cacheLiteLawXml('C', 'x'.repeat(400000));
  const total = [...env.stores.values()].flatMap(entries => [...entries.values()])
    .reduce((sum, response) => sum + Number(response.headers.get('x-bytes')), 0);
  assert.ok(total <= 1024 * 1024);
  assert.ok(await worker.readCachedLiteLaw('C'));
});

test('catalog hits resolve without a remote search', async () => {
  const rows = [{ lawId: 'local', lawName: '民法' }];
  const realm = vm.createContext({ AbortController, setTimeout, clearTimeout,
    chrome: { runtime: { sendMessage: async message => {
      assert.equal(message.type, 'egov-search-law-catalog');
      assert.equal(message.query, '民法');
      return rows;
    } } },
    fetch: () => assert.fail('Unexpected remote search'),
  });
  vm.runInContext(read('shared/egov-shared.js'), realm);
  const request = realm.EgovShared.createLawSearch().start('民法');
  assert.equal(await request.promise, rows);
});

test('search shares an in-flight query and rejects stale results even if transport ignores abort', async () => {
  const calls = [];
  const realm = vm.createContext({ AbortController, setTimeout, clearTimeout,
    chrome: { runtime: { sendMessage: async () => null } },
    fetch: (url, options) => new Promise(resolve => calls.push({ url, options, resolve })),
  });
  vm.runInContext(read('shared/egov-shared.js'), realm);
  const search = realm.EgovShared.createLawSearch();
  const first = search.start('old');
  assert.equal(search.start('old'), first);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 1);
  const next = search.start('new');
  assert.equal(calls[0].options.signal.aborted, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  calls[1].resolve(new Response('{"laws":[{"law_id":"new"}]}'));
  await next.promise;
  calls[0].resolve(new Response('{"laws":[{"law_id":"old"}]}'));
  await first.promise;
  assert.equal(first.isCurrent(), false);
  assert.equal(next.isCurrent(), true);
  search.cancel();
  assert.equal(next.isCurrent(), false);
});

test('highlight restoration yields by attempts for all failures and mixed successes in both modes', async () => {
  for (const lite of [false, true]) {
    const code = read(lite ? 'shared/text-highlights.js' : 'content.js');
    const start = code.indexOf(lite ? '    async function restore()' : '  async function restoreTextHighlights()');
    const end = code.indexOf(lite ? '    function scheduleRestore(' : '  function scheduleTextHighlightRestore(', start);
    for (const successes of [0, 25]) {
      let frames = 0, attempts = 0;
      const records = new Map(Array.from({ length: 125 }, (_, id) => [id, { id }]));
      const realm = vm.createContext({
        document: { querySelector: () => ({}) }, root: { isConnected: true },
        enabled: true, textHighlightFeatureEnabled: true, records, textHighlightRecords: records,
        canRestoreTextHighlights: () => true,
        rangesByColor: {}, textHighlightRanges: {},
        loadRecords: async () => {}, loadTextHighlightRecords: async () => {},
        getDisplayRecords: () => [...records.values()], getTextHighlightDisplayRecords: () => [...records.values()],
        buildAnchorIndex: () => new Map(),
        restoreRecord: () => ++attempts <= successes, restoreTextHighlightRecord: () => ++attempts <= successes,
        refreshColor: () => {}, refreshTextHighlightColor: () => {},
        scheduleRestoreNotice: () => {}, scheduleTextHighlightRestoreNotice: () => {},
        requestAnimationFrame: callback => { frames++; callback(); },
      });
      vm.runInContext(code.slice(start, end), realm);
      await (lite ? realm.restore() : realm.restoreTextHighlights());
      assert.equal(attempts, 125);
      assert.equal(frames, 5);
    }
  }
});

test('normal memo restoration rechecks the view after yielding, not per connected range', async () => {
  const code = read('content.js');
  const records = new Map(Array.from({length: 100}, (_, id) => [String(id), {id: String(id)}]));
  let checks = 0, attempts = 0, enabled = true;
  const ranges = { yellow: [...records.values()] };
  const realm = vm.createContext({
    document: { querySelector: () => ({}) }, textHighlightRecords: records, textHighlightRanges: ranges,
    textHighlightRangeRecordId: new Map(ranges.yellow.map(r => [r, r.id])),
    textHighlightRangeMatchesRecord: (range, record) => range === record,
    getTextHighlightDisplayRecords: () => [...records.values()], loadTextHighlightRecords: async () => {},
    canRestoreTextHighlights: () => { checks++; return enabled; },
    restoreTextHighlightRecord: () => { attempts++; return true; },
    requestAnimationFrame: callback => { enabled = false; callback(); },
    refreshTextHighlightColor() {}, scheduleTextHighlightRestoreNotice() {}, clearTextHighlightRestoreNotice() {},
  });
  vm.runInContext(code.slice(code.indexOf('  async function restoreTextHighlights('),
    code.indexOf('  function scheduleTextHighlightRestore(')), realm);
  await realm.restoreTextHighlights();
  assert.equal(attempts, 0);
  assert.equal(checks, 3);
  ranges.yellow = [];
  await realm.restoreTextHighlights();
  assert.equal(attempts, 25);
});

test('normal memo restoration skips compare/cite, including a tab change during loading', async () => {
  const code = read('content.js');
  const helper = code.slice(code.indexOf('  function canRestoreTextHighlights('), code.indexOf('  function scheduleTextHighlightRestoreNotice('));
  const restore = code.slice(code.indexOf('  async function restoreTextHighlights('), code.indexOf('  function discardInvalidTextHighlightRanges('));
  for (const tab of ['compare', 'cite', 'cited']) {
    let loads = 0, attempts = 0, timers = 0;
    const location = { search: '?lawId=example&tab=' + tab };
    const records = new Map([['memo', {id:'memo'}]]);
    const realm = vm.createContext({
      URLSearchParams, location, textHighlightFeatureEnabled:true, textHighlightRestoreTimer:0,
      textHighlightRecords:records, textHighlightRanges:{},
      clearTextHighlightRestoreNotice:()=>{}, scheduleTextHighlightRestoreNotice:()=>{},
      loadTextHighlightRecords:async()=>{loads++;},
      document:{querySelector:selector=>selector==='#provisionview'?{}:null}, getTextHighlightDisplayRecords:()=>[...records.values()],
      restoreTextHighlightRecord:()=>{attempts++;return true;},
      refreshTextHighlightColor:()=>{},
      clearTimeout:()=>{}, setTimeout:()=>{timers++;},
    });
    vm.runInContext(helper + restore, realm);
    realm.scheduleTextHighlightRestore();
    await realm.restoreTextHighlights();
    assert.deepEqual([loads,attempts,timers],[0,0,0]);
    location.search='?tab=law';
    await realm.restoreTextHighlights();
    assert.deepEqual([loads,attempts],[1,1]);
    realm.loadTextHighlightRecords=async()=>{loads++;location.search='?tab='+tab;};
    await realm.restoreTextHighlights();
    assert.deepEqual([loads,attempts],[2,1]);
  }
});
