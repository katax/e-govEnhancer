// Normal e-Gov pages keep their own renderer. Only public read responses are cached.
(() => {
  const ORIGIN = 'https://laws.e-gov.go.jp';
  const CACHE = 'egov-normal-responses-v1';
  const { withLawCache: withCache, trimLawCaches, putLawCacheEntry, deleteLawCacheEntry,
    touchLawCacheEntry, obsoleteLawCacheWrite } = globalThis.EgovShared;
  const MAX_ITEM = 8 * 1024 * 1024;
  const digest = globalThis.EgovShared.lawCacheDigest;
  const { isNormalLawHtml } = globalThis.EgovShared;
  const japanDay = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);

  function validate(message, sender) {
    if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return null;
    const page = new URL(sender.url);
    const lawId = page.pathname.match(/^\/law\/([0-9A-Z]{15})(?:\/|$)/)?.[1];
    if (page.origin !== ORIGIN || !lawId) return null;
    if (!['get', 'put'].includes(message.action) || typeof message.page !== 'string'
        || message.page.length > 100 || typeof message.build !== 'string' || message.build.length > 2000) return null;
    const request = message.request;
    if (!request || typeof request.body !== 'string' || request.body.length > 256000
        || !Array.isArray(request.headers) || JSON.stringify(request.headers).length > 4000
        || request.headers.some(pair => !Array.isArray(pair) || pair.length !== 2
          || !['accept', 'content-type', 'content-encoding', 'x-requested-with'].includes(pair[0]) || typeof pair[1] !== 'string')) return null;
    const url = new URL(request.url);
    if (url.origin !== ORIGIN || url.search || url.hash || url.username || url.password) return null;
    if (request.method === 'POST' && /^\/internal-api\/SelectLaw(?:Revision|Toc|Text)?Data\.json$/.test(url.pathname)) {
      const body = JSON.parse(request.body);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
      if (body.law_id !== undefined && body.law_id !== lawId) return null;
      if (url.pathname.endsWith('/SelectLawRevisionData.json') && body.law_id !== lawId) return null;
    } else if (!(request.method === 'GET' && request.body === ''
        && new RegExp('^/data/[A-Za-z]+/' + lawId + '/[0-9]+_[0-9]+/' + lawId + '_[0-9A-Z_]+_law\\.html$').test(url.pathname))) return null;
    let bodyKey = request.body;
    if (request.method === 'POST') {
      const body = JSON.parse(request.body);
      // The native app puts today's date into current-law text requests. Keep a
      // stable identity across days, while preserving explicitly dated views.
      if (page.pathname.replace(/\/$/, '') === `/law/${lawId}` && !page.searchParams.has('occasion_date')
          && body.occasion === japanDay().replaceAll('-', '/')) {
        body.occasion = '@current';
        bodyKey = JSON.stringify(body);
      }
    }
    return { lawId, request, bodyKey };
  }

  // One static response can serve a current view and several dated views.
  // Carry aliases across replacements only for the same law, kind and edition.
  function bindViews(binding, previous, hash) {
    if (!binding['x-normal-view'] || !previous) return binding;
    const revision = binding['x-normal-revision'];
    if (previous.get('x-normal-law') !== binding['x-normal-law'] ||
        previous.get('x-normal-kind') !== binding['x-normal-kind'] ||
        previous.get('x-normal-revision') !== revision ||
        (!/^\d+_\d+$/.test(revision) && previous.get('x-sha256') !== hash)) return binding;
    const first = previous.get('x-normal-view');
    if (!first) return binding;
    const aliases = new Set((previous.get('x-normal-aliases') || '').split(',').filter(Boolean));
    aliases.add(binding['x-normal-view']);
    aliases.delete(first);
    binding['x-normal-view'] = first;
    if (aliases.size) binding['x-normal-aliases'] = [...aliases].join(',');
    return binding;
  }

  async function handle(message, sender) {
    const valid = validate(message, sender);
    if (!valid) return null;
    if (message.action === 'get' && message.force === true) return { bypass: true };
    const identity = JSON.stringify(['scheduled-v2', chrome.runtime.getManifest().version, message.build,
      valid.lawId, valid.request.method, valid.request.url, valid.bodyKey, valid.request.headers]);
    // Cache Storage accepts HTTP(S) keys only; this synthetic URL is never fetched.
    const key = `${ORIGIN}/__enhancer_normal_cache__/${await digest(identity)}`;
    if (message.action === 'get') {
      return withCache(async ({frequency, canUpdate}) => {
        if (frequency === 'always') return { bypass: true };
        const cache = await caches.open(CACHE);
        const response = await cache.match(key);
        if (!response) return null;
        const saved = Number(response.headers.get('x-saved'));
        if (!saved || !Number.isFinite(saved) || saved > Date.now()) return null;
        const days = { daily: 1, weekly: 7, monthly: 30 }[frequency];
        if (days && Date.now() - saved >= days * 86400000) return { bypass: true };
        const text = await response.text();
        if (!text || text.length > MAX_ITEM || await digest(text) !== response.headers.get('x-sha256') ||
            (valid.request.method === 'GET' && !isNormalLawHtml(text))) {
          if (canUpdate) await deleteLawCacheEntry(cache, CACHE, key);
          return null;
        }
        const binding = bindViews(globalThis.EgovNormalCacheFallback?.binding(sender.url, valid.request) || {},
          response.headers, response.headers.get('x-sha256'));
        if (canUpdate && Object.entries(binding).some(([name,value])=>response.headers.get(name)!==value)) {
          const headers = new Headers(response.headers);
          for(const [name,value] of Object.entries(binding))headers.set(name,value);
          if (!binding['x-normal-aliases']) headers.delete('x-normal-aliases');
          headers.set('x-accessed', String(Date.now()));
          await putLawCacheEntry(cache,CACHE,key,new Response(text,{headers}));
        } else if (canUpdate) await touchLawCacheEntry(CACHE, key, response);
        return { text, contentType: response.headers.get('content-type'), downloadedAt: saved };
      }, {allowReadOnly: true});
    }
    const value = message.value;
    if (!value || typeof value.text !== 'string' || !value.text || value.text.length > MAX_ITEM
        || typeof value.contentType !== 'string') return null;
    const isJson = valid.request.method === 'POST';
    if (isJson) {
      if (!/^application\/json(?:;|$)/i.test(value.contentType)) return null;
      const parsed = JSON.parse(value.text);
      if (!parsed?.result?.success) return null;
      if (valid.request.url.endsWith('/SelectLawTextData.json') &&
          globalThis.EgovNormalCacheFallback && !globalThis.EgovNormalCacheFallback.matchesSelection(
            parsed.result.searchResult_array, JSON.parse(valid.request.body).selTextList)) return null;
    } else if (!/^(?:text\/html|application\/gzip)(?:;|$)/i.test(value.contentType) ||
               !isNormalLawHtml(value.text)) return null;
    const encoded = new TextEncoder().encode(value.text);
    const bytes = encoded.byteLength;
    if (bytes > MAX_ITEM) return null;
    const downloadedAt = value.downloadedAt ?? Date.now();
    const hash = await digest(encoded);
    const write = async ({frequency, capacity: limit}) => {
      if (frequency === 'always' || obsoleteLawCacheWrite(key, downloadedAt)) return;
      const cache = await caches.open(CACHE);
      const prior = await cache.match(key);
      const previous = Number(prior?.headers.get('x-saved'));
      if (previous > downloadedAt && previous <= Date.now()) return;
      // Do not reserve space for an uncacheable response; still honor a reduced limit.
      if (bytes > limit) { await trimLawCaches(cache, CACHE, limit, 0, ''); return; }
      await trimLawCaches(cache, CACHE, limit, bytes, key, caches, new Response(encoded, { headers: {
        ...bindViews(globalThis.EgovNormalCacheFallback?.binding(sender.url, valid.request) || {}, prior?.headers, hash),
        'content-type': value.contentType, 'x-saved': String(downloadedAt),
        'x-accessed': String(Date.now()), 'x-bytes': String(bytes), 'x-sha256': hash,
      } }));
    };
    await withCache(write);
    return null;
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type !== 'egov-normal-response-cache') return undefined;
    handle(message, sender).then(sendResponse, () => sendResponse(null));
    return true;
  });
})();
