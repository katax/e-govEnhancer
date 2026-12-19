// Connection failures use only the normal-mode cache, never the Lite cache/API.
(() => {
  const ORIGIN = 'https://laws.e-gov.go.jp';
  const CACHE = 'egov-normal-responses-v1';
  const READ_BATCH_SIZE = 8;
  const tracking = new Map();
  const fallingBack = new Set();
  // One-use handoff across tabs.update. A restarted worker can still read storage.
  const prepared = new Map();
  const isBusyPage = url => {
    try {
      const parsed = new URL(url);
      return parsed.origin === ORIGIN && parsed.pathname === '/concentration';
    } catch (_) { return false; }
  };
  function view(url) {
    try {
      const parsed = new URL(url);
      if (parsed.origin !== ORIGIN || !/^\/law\/[0-9A-Z]{15}(?:\/|$)/.test(parsed.pathname)) return '';
      parsed.searchParams.delete('tab');
      parsed.searchParams.sort();
      return parsed.pathname.replace(/\/$/, '') + parsed.search;
    } catch (_) { return ''; }
  }
  function binding(pageUrl, request) {
    const target = view(pageUrl);
    if (!target) return {};
    const url = new URL(request.url);
    const body = request.method === 'POST' ? JSON.parse(request.body) : {};
    // A TOC makes a response a candidate only. Verify coverage against the
    // matching edition's structural data when selecting an offline body.
    const candidate = !Array.isArray(body.selTextList) || body.selTextList.some(id=>String(id).replace(/^#/,'')==='TOC');
    const kind = url.pathname.endsWith('_law.html') ? 'html' : url.pathname.endsWith('/SelectLawTextData.json') && candidate ? 'json'
      : url.pathname.endsWith('/SelectLawTocData.json') ? 'toc'
      : url.pathname.endsWith('/SelectLawData.json') ? 'metadata' : '';
    return kind ? { 'x-normal-view': encodeURIComponent(target), 'x-normal-law': target.match(/^\/law\/([0-9A-Z]{15})/)[1],
      'x-normal-kind': kind, 'x-normal-revision': body.law_data_id ? `${body.law_data_id}_${body.subRevision}`
        : url.pathname.match(/\/([0-9]+_[0-9]+)\//)?.[1] || '' } : {};
  }
  const objectId = value => String(value || '').replace(/^#/, '');
  function matchesSelection(rows, requested) {
    if (!Array.isArray(rows) || !rows.length || rows.some(row => !row?.Content || !row.Type)) return false;
    if (!Array.isArray(requested) || !requested.length) return true;
    const ids = new Set(rows.map(row => objectId(row.ObjectId || row.Content['-ObjectId'])));
    return requested.every(id => ids.has(objectId(id)));
  }
  function coversToc(toc, ids) {
    // Articles carry their paragraphs and items. Supplementary provisions
    // likewise arrive as a single row containing all of their descendants.
    let provisions = 0;
    function visit(node, type) {
      if (!node || typeof node !== 'object') return true;
      if (Array.isArray(node)) return node.every(child => visit(child, type));
      const id = objectId(node['-ObjectId']);
      if (id && type !== 'MainProvision' && id !== 'AmendSupplProvision') {
        if (!ids.has(id)) return false;
        if (type === 'Article' || type.endsWith('SupplProvision')) {
          provisions++;
          return true;
        }
      }
      return Object.entries(node).every(([tag, child]) => visit(child, tag));
    }
    return visit(toc, 'TocBody') && provisions > 0;
  }
  function hasView(headers, encoded) {
    return headers.get('x-normal-view') === encoded ||
      !!headers.get('x-normal-aliases')?.split(',').includes(encoded);
  }
  async function verifiedText(record) {
    let text;
    try { text = await record.response.text(); } catch (_) { return null; }
    return await globalThis.EgovShared.lawCacheDigest(text) === record.hash ? text : null;
  }
  async function related(records, revision, lawId) {
    if (!/^\d+_\d+$/.test(revision)) return null;
    for (const record of records) {
      if (record.revision !== revision) continue;
      try {
        const result = JSON.parse(await verifiedText(record))?.result;
        if (record.kind === 'metadata') {
          const data = result?.law_data;
          if (data && (!data.LawId || data.LawId === lawId)) return { record, data };
        } else {
          const toc = result?.Toc_Data;
          if (toc?.TocBody && toc['-LawId'] === lawId &&
              `${toc['-LawDataId']}_${toc['-SubRevision']}` === revision) return { record, data: toc.TocBody };
        }
      } catch (_) { /* Try an older matching record. */ }
    }
    return null;
  }
  async function chooseBody(bodies, tocs, lawId) {
    const structures = new Map();
    let partial = null;
    for (const record of bodies) {
      const text = await verifiedText(record);
      if (!text) continue;
      if (record.kind === 'html') {
        if (globalThis.EgovShared.isNormalLawHtml(text)) return {record, text};
        continue;
      }
      let rows;
      try { rows = JSON.parse(text)?.result?.searchResult_array; } catch (_) { continue; }
      if (!matchesSelection(rows) || !rows.some(row => row.Type === 'Article' || row.Content?.Article)) continue;
      const ids = new Set(rows.map(row => objectId(row.ObjectId || row.Content['-ObjectId'])));
      const revision = record.revision;
      if (!structures.has(revision)) structures.set(revision, await related(tocs, revision, lawId));
      const toc = structures.get(revision);
      if (toc && coversToc(toc.data, ids)) return {record, text, toc: toc.record};
      // Older caches may have no indexed TOC. Prefer a strict superset from
      // the same revision, and never claim that an unverified body is whole.
      if (!partial || (partial.record.revision === revision && ids.size > partial.ids.size &&
          [...partial.ids].every(id => ids.has(id)))) partial = {record, text, ids, partial: true};
    }
    return partial;
  }
  async function read(url) {
    const target = view(url);
    if (!target) return null;
    const lawId = new URL(url).pathname.split('/')[2];
    return globalThis.EgovShared.withLawCache(async ({frequency}) => {
      if (frequency === 'always') return null;
      const cutoff = Date.now();
      const encodedTarget = encodeURIComponent(target);
      const cache = await caches.open(CACHE);
      const bodies = [], metadata = [], tocs = [];
      const keys = await cache.keys();
      for (let i = 0; i < keys.length; i += READ_BATCH_SIZE) {
        // Drain the whole batch inside the lock and preserve key order on ties.
        const batch = keys.slice(i, i + READ_BATCH_SIZE);
        const results = await Promise.allSettled(batch.map(async key => cache.match(key)));
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') continue;
          const response = result.value;
          if (!response || !hasView(response.headers, encodedTarget)) continue;
          const boundId = response.headers.get('x-normal-law');
          if (boundId && boundId !== lawId) continue;
          const kind = response.headers.get('x-normal-kind');
          if (!['html', 'json', 'metadata', 'toc'].includes(kind)) continue;
          const saved = Number(response.headers.get('x-saved'));
          if (!Number.isFinite(saved) || saved <= 0 || saved > cutoff) continue;
          const record = { key: batch[index].url, response, kind, downloadedAt: saved,
            hash: response.headers.get('x-sha256'), revision: response.headers.get('x-normal-revision') };
          (kind === 'metadata' ? metadata : kind === 'toc' ? tocs : bodies).push(record);
        }
      }
      for (const list of [bodies, metadata, tocs]) list.sort((a,b) => b.downloadedAt-a.downloadedAt);
      const body = await chooseBody(bodies, tocs, lawId);
      if (!body) return null;
      const {kind, downloadedAt, revision} = body.record;
      const meta = await related(metadata, revision, lawId);
      const used = [body.record, meta?.record, body.toc].filter(Boolean)
        .map(({key, hash, downloadedAt}) => ({key, hash, downloadedAt}));
      return { text:body.text, kind, downloadedAt, revision, partial:!!body.partial,
        lawData:meta?.data || {}, sourceUrl:url, lawId, used };
    }, {allowReadOnly: true});
  }
  globalThis.EgovNormalCacheFallback = Object.freeze({ view, binding, read, matchesSelection });
  async function markDisplayed(url, used) {
    const target = view(url);
    if (!target || !Array.isArray(used) || !used.length || used.length > 3) return false;
    return globalThis.EgovShared.withLawCache(async ({frequency, canUpdate}) => {
      if (!canUpdate || frequency === 'always') return false;
      const cache = await caches.open(CACHE);
      for (const { key, hash, downloadedAt } of used) {
        if (typeof key !== 'string' || !key.startsWith(ORIGIN + '/__enhancer_normal_cache__/')) return false;
        const response = await cache.match(key);
        if (!response || !hasView(response.headers, encodeURIComponent(target)) ||
            response.headers.get('x-sha256') !== hash ||
            Number(response.headers.get('x-saved')) !== downloadedAt) continue;
        await globalThis.EgovShared.touchLawCacheEntry(CACHE, key, response);
      }
      return true;
    }, {allowReadOnly:true});
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === 'egov-normal-connection-failed') {
      if(sender.id!==chrome.runtime.id || !sender.tab || sender.frameId!==0 || !view(sender.url))return;
      remember({frameId:0,tabId:sender.tab.id,url:sender.url,documentId:sender.documentId})
        .then(()=>fallback({frameId:0,tabId:sender.tab.id,url:sender.url}))
        .then(()=>sendResponse({ok:true}),()=>sendResponse({ok:false}));
      return true;
    }
    if (!['egov-read-normal-offline','egov-normal-offline-displayed'].includes(message?.type)) return;
    const viewer = chrome.runtime.getURL('viewer.html');
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(viewer + '?')) { sendResponse({ok:false}); return; }
    if (message.type === 'egov-normal-offline-displayed') {
      const url = new URL(sender.url).searchParams.get('normalCache');
      markDisplayed(url, message.used).then(ok => sendResponse({ok}), () => sendResponse({ok:false}));
      return true;
    }
    const pending = prepared.get(sender.tab?.id);
    if (pending && pending.record.sourceUrl === message.url && pending.until > Date.now()) {
      prepared.delete(sender.tab.id);
      chrome.storage.local.get('normalResponseCacheFrequency').then(settings =>
        sendResponse(settings.normalResponseCacheFrequency === 'always' ? {ok:false} : {ok:true,record:pending.record}),
      () => sendResponse({ok:false}));
      return true;
    }
    read(message.url).then(record => sendResponse({ok:!!record,record}), () => sendResponse({ok:false}));
    return true;
  });

  const key = tabId => `normalOfflineTarget:${tabId}`;
  function remember(details) {
    const { tabId, url } = details;
    prepared.delete(tabId);
    const task = chrome.storage.session.set({ [key(tabId)]: { url, at: Date.now(), documentId:details.documentId } });
    tracking.set(tabId, task);
    task.finally(() => {
      if (tracking.get(tabId) === task) tracking.delete(tabId);
    }).catch(() => {});
    return task;
  }
  async function fallback(details) {
    if(fallingBack.has(details.tabId))return;
    fallingBack.add(details.tabId);
    try { await fallbackTab(details); } finally { fallingBack.delete(details.tabId); }
  }
  async function fallbackTab(details) {
    if (details.frameId !== 0 || details.error === 'net::ERR_ABORTED') return;
    await tracking.get(details.tabId);
    const stored = (await chrome.storage.session.get(key(details.tabId)))[key(details.tabId)];
    const url = view(details.url) ? details.url : stored?.url;
    if (!url || !stored || view(url) !== view(stored.url) || Date.now()-stored.at > 10*60000) return;
    if (details.sameDocument && stored.documentId && stored.documentId !== details.documentId) return;
    const {normalResponseCacheFrequency} = await chrome.storage.local.get('normalResponseCacheFrequency');
    if (normalResponseCacheFrequency === 'always') return;
    const record = await read(url);
    if (!record) return;
    // Avoid replacing a tab that has navigated elsewhere during cache inspection.
    const tab = await chrome.tabs.get(details.tabId);
    const current = tab.pendingUrl || tab.url || '';
    if (current !== details.url && current !== url && current !== 'chrome-error://chromewebdata/' && !isBusyPage(current)) return;
    const latest = (await chrome.storage.session.get(key(details.tabId)))[key(details.tabId)];
    if (latest?.url !== stored.url || latest.at !== stored.at || latest.documentId !== stored.documentId) return;
    const target = new URL(chrome.runtime.getURL('viewer.html'));
    target.searchParams.set('lawId',new URL(url).pathname.split('/')[2]);
    target.searchParams.set('normalCache',url);
    target.hash = new URL(url).hash;
    const handoff = {record, until:Date.now()+15000};
    if (prepared.size >= 4) prepared.delete(prepared.keys().next().value);
    prepared.set(details.tabId, handoff);
    setTimeout(() => {
      if (prepared.get(details.tabId) === handoff) prepared.delete(details.tabId);
    }, 15000).unref?.();
    await chrome.tabs.update(details.tabId,{url:target.href});
    await chrome.storage.session.remove(key(details.tabId));
  }
  const lawNavigation = { url: [{ schemes: ['https'], hostEquals: 'laws.e-gov.go.jp', pathPrefix: '/law/' }] };
  chrome.webNavigation?.onBeforeNavigate.addListener(details => {
    if (details.frameId === 0 && view(details.url)) remember(details).catch(() => {});
  }, lawNavigation);
  const monitored = { url: [
    { schemes: ['https'], hostEquals: 'laws.e-gov.go.jp', pathEquals: '/concentration' },
    ...lawNavigation.url,
  ] };
  function onPageChange(details, sameDocument) {
    if (details.frameId !== 0) return;
    if (view(details.url)) remember(details).catch(()=>{});
    else if (isBusyPage(details.url)) fallback({...details,sameDocument}).catch(()=>{});
  }
  chrome.webNavigation?.onCommitted.addListener(details => onPageChange(details, false), monitored);
  chrome.webNavigation?.onHistoryStateUpdated?.addListener(details => onPageChange(details, true), monitored);
  chrome.webNavigation?.onErrorOccurred.addListener(details => {
    if (view(details.url)) fallback(details).catch(() => {});
  }, lawNavigation);
  chrome.tabs.onRemoved?.addListener(async tabId => {
    prepared.delete(tabId);
    try {
      await tracking.get(tabId);
      const entry = key(tabId);
      if ((await chrome.storage.session.get(entry))[entry]) await chrome.storage.session.remove(entry);
    } catch (_) {}
  });
})();
