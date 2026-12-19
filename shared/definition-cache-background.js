// Derived data only. A new body generation or parser version cannot reuse it.
(() => {
  const NAME = 'egov-definitions-v1';
  let writes = Promise.resolve();
  const newest = new Map();
  function identity(context) {
    if (!context || !['normal', 'lite', 'local'].includes(context.mode)
        || !/^[A-Z0-9]{15,24}$/.test(context.lawId) || typeof context.view !== 'string'
        || context.view.length > 2000 || typeof context.version !== 'string' || context.version.length > 100) return null;
    const local = context.mode === 'local';
    if (!local && (!Number.isFinite(context.downloadedAt) || context.downloadedAt <= 0 || context.downloadedAt > Date.now())) return null;
    const slot = `https://laws.e-gov.go.jp/__enhancer_definitions__/${context.mode}/${context.lawId}/${encodeURIComponent(context.view)}`;
    const generation = JSON.stringify([context.version, local ? 0 : context.downloadedAt,
      context.normalRevision || context.revisionId || '']);
    return {slot, generation, at:local ? 0 : context.downloadedAt};
  }
  async function persistent(context) {
    if (context.mode === 'local') return true;
    const shared = globalThis.EgovShared;
    const stored = await chrome.storage.local.get(shared.NORMAL_RESPONSE_CACHE_FREQUENCY_KEY);
    return shared.canCacheLawReferences(stored[shared.NORMAL_RESPONSE_CACHE_FREQUENCY_KEY], context.downloadedAt);
  }
  function mutate(fn) {
    const task = writes.then(fn, fn);
    writes = task.catch(() => {});
    return task;
  }
  async function get(context) {
    const id = identity(context);
    if (!id || !await persistent(context)) return null;
    const response = await (await caches.open(NAME)).match(id.slot);
    if (response?.headers.get('x-generation') !== id.generation) return null;
    return response.json();
  }
  async function put(context, record) {
    const id = identity(context);
    if (!id || !record || typeof record.signature !== 'string' || !await persistent(context)) return false;
    return mutate(async () => {
      if ((newest.get(id.slot) || 0) > id.at) return false;
      const cache = await caches.open(NAME), existing = await cache.match(id.slot);
      if (Number(existing?.headers.get('x-body-acquired')) > id.at) return false;
      if (!Object.hasOwn(record, 'definitions')) {
        // Merge only changes from the exact parser, body and markup generation.
        if (existing?.headers.get('x-generation') !== id.generation) return false;
        const base = await existing.json();
        if (base.signature !== record.signature || !Array.isArray(base.definitions)) return false;
        record = {...base, parts:{...base.parts, ...record.parts}};
      }
      const text = JSON.stringify(record);
      if (text.length > 8 * 1024 * 1024) return false;
      newest.set(id.slot, id.at);
      await cache.put(id.slot, new Response(text, {headers:{'content-type':'application/json',
        'x-generation':id.generation, 'x-body-acquired':String(id.at)}}));
      return true;
    });
  }
  function invalidate(context) {
    // Invalidation uses the existing body-acquisition notification, before a
    // client has supplied its parser version.
    const id = identity({...context, view:context?.view || '', version:'invalidate'});
    if (!id) return Promise.resolve();
    newest.set(id.slot, Math.max(newest.get(id.slot) || 0, id.at));
    return mutate(async () => { await (await caches.open(NAME)).delete(id.slot); });
  }
  globalThis.EgovDefinitionCacheStore = Object.freeze({get, put, invalidate});
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'egov-definition-cache' || sender.id !== chrome.runtime.id) return;
    if (!['get', 'put'].includes(message.action)) { respond({ok:false}); return false; }
    const task = message.action === 'get' ? get(message.context) : put(message.context, message.record);
    task.then(value => respond({ok:true, value}), () => respond({ok:false}));
    return true;
  });
})();
