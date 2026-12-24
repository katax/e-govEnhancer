(() => {
  const url = 'https://laws.e-gov.go.jp/api/1/lawlists/1';
  const alarm = 'egov-law-catalog';
  const day = 86400000;
  const fullInterval = 30 * day;
  const dateKey = time => EgovShared.getJapanDateString(new Date(time)).replaceAll('-', '');
  const retry = 30 * 60000;
  let catalog;
  let reading;
  let loading;
  let fullTask;
  let failures = 0;
  let lastFull = 0;
  let lastDelta = 0;
  let count = 0;
  let updating;
  let nextAttempt = 0;
  let checkedAt = 0;

  const normalize = value => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  function index(rows, timestamp) {
    return { timestamp, entries: rows.map(([lawId, lawName, lawNum]) => ({
      lawId, lawName, lawNum, name: normalize(lawName), number: normalize(lawNum),
    })) };
  }

  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = text => text.trim().replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => entities[key]);

  async function parseList(xml) {
    const path = 'shared/law-catalog-parser.html';
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [chrome.runtime.getURL(path)],
    });
    if (!contexts.length) await chrome.offscreen.createDocument({
      url: path, reasons: ['DOM_PARSER'], justification: '法令一覧のXML構文を確認し、検索用データを抽出します。',
    });
    try {
      const rows = await chrome.runtime.sendMessage({ type: 'egov-parse-law-list', xml });
      if (!Array.isArray(rows)) throw Error('Invalid law list XML');
      return rows;
    } finally {
      await chrome.offscreen.closeDocument().catch(() => {});
    }
  }

  function summary() {
    return { lastFull, lastDelta, count };
  }

  async function loadCatalog() {
    if (catalog) return catalog;
    loading ??= (async () => {
      const cache = await caches.open('egov-law-catalog-v1');
      const saved = await cache.match(url);
      if (!saved) return null;
      const { rows, timestamp } = await saved.json();
      if (!rows?.length || !Number.isFinite(timestamp)) return null;
      catalog ??= index(rows, timestamp);
      return catalog;
    })().catch(() => null).finally(() => { loading = null; });
    return loading;
  }

  async function read() {
    const stored = await chrome.storage.local.get([
      'lawCatalogRetryAt', 'lawCatalogCheckedAt', 'lawCatalogSummary', 'lawCatalogFailures',
    ]);
    const info = stored.lawCatalogSummary;
    if (info) {
      ({ lastFull, lastDelta, count } = info);
    } else {
      const previous = await loadCatalog();
      if (previous) {
        lastFull = previous.timestamp;
        count = previous.entries.length;
        await chrome.storage.local.set({ lawCatalogSummary: summary() });
      }
    }
    checkedAt = Math.max(lastFull, Number(stored.lawCatalogCheckedAt) || 0);
    nextAttempt = Number(stored.lawCatalogRetryAt) || 0;
    failures = Number(stored.lawCatalogFailures) || 0;
  }

  async function download(endpoint) {
    const response = await fetch(endpoint, { cache: 'no-store', signal: AbortSignal.timeout(25000) });
    if (response.status !== 200) throw Error('Law list HTTP ' + response.status);
    return new TextDecoder('utf-8', { fatal: true }).decode(await response.arrayBuffer());
  }

  function parseUpdates(xml, date) {
    if (!xml.includes('<Date>' + date + '</Date>') || !/<\/DataRoot>\s*$/.test(xml)) {
      throw Error('Invalid update list: ' + date);
    }
    if (xml.includes('<Code>1</Code>') && /取得結果が[０0]件/.test(xml)) return [];
    const records = [...xml.matchAll(/<LawNameListInfo>([\s\S]*?)<\/LawNameListInfo>/g)];
    if (!xml.includes('<Code>0</Code>') || !records.length ||
        records.length !== xml.split('<LawNameListInfo>').length - 1) throw Error('Incomplete updates: ' + date);
    return records.map(([, record]) => {
      const id = record.match(/<LawId>([A-Z0-9]{15})<\/LawId>/)?.[1];
      const name = record.match(/<LawName>([^<]+)<\/LawName>/)?.[1];
      const number = record.match(/<LawNo>([^<]+)<\/LawNo>/)?.[1];
      if (!id || !name || !number) throw Error('Incomplete law: ' + date);
      const effective = record.match(/<EnforcementDate>(\d{8})<\/EnforcementDate>/)?.[1] || '';
      const pending = record.includes('<EnforcementFlg>1</EnforcementFlg>');
      return { row: [id, decode(name), decode(number)], effective, pending };
    });
  }

  async function changedRows(now) {
    // Revisit the last partial JST day. Never mutate the live search index.
    const changes = new Map();
    const today = dateKey(now);
    for (let time = checkedAt; ; time += day) {
      const date = dateKey(time);
      const xml = await download('https://laws.e-gov.go.jp/api/1/updatelawlists/' + date);
      for (const item of parseUpdates(xml, date)) {
        if (item.pending || item.effective > today) continue;
        const previous = changes.get(item.row[0]);
        if (!previous || item.effective >= previous.effective) changes.set(item.row[0], item);
      }
      if (date === today) break;
    }
    if (!changes.size) return null;
    if (!await loadCatalog()) throw Error('Missing catalog');
    for (const { lawId, lawName, lawNum } of catalog.entries) {
      const row = changes.get(lawId)?.row;
      if (row && row[1] === lawName && row[2] === lawNum) changes.delete(lawId);
    }
    if (!changes.size) return null;
    const rows = catalog.entries.map(({ lawId, lawName, lawNum }) => {
      const replacement = changes.get(lawId)?.row;
      changes.delete(lawId);
      return replacement || [lawId, lawName, lawNum];
    });
    return rows.concat(Array.from(changes.values(), item => item.row));
  }

  function dueAt() {
    return Math.max(lastFull ? Math.min(checkedAt + day, lastFull + fullInterval) : 0, nextAttempt);
  }

  async function refresh(full) {
    const now = Date.now();
    nextAttempt = now + retry;
    await chrome.alarms.create(alarm, { when: nextAttempt });
    await chrome.storage.local.set({ lawCatalogRetryAt: nextAttempt });
    let rows;
    if (!full) {
      try {
        rows = await changedRows(now);
      } catch (error) {
        failures++;
        await chrome.storage.local.set({ lawCatalogFailures: failures });
        if (failures < 2) throw error;
        full = true;
      }
    }
    if (full) rows = await parseList(await download(url));
    if (rows) {
      const timestamp = full ? now : lastFull;
      const replacement = index(rows, timestamp);
      const cache = await caches.open('egov-law-catalog-v1');
      await cache.put(url, Response.json({ timestamp, rows }));
      catalog = replacement;
      count = rows.length;
    }
    if (full) lastFull = now;
    else lastDelta = now;
    checkedAt = now;
    failures = nextAttempt = 0;
    await chrome.storage.local.set({
      lawCatalogCheckedAt: now, lawCatalogRetryAt: 0, lawCatalogFailures: 0, lawCatalogSummary: summary(),
    });
    await chrome.alarms.create(alarm, { when: dueAt() });
    return full;
  }

  function startRefresh(full) {
    updating = refresh(full).catch(error => {
      console.warn('法令一覧の更新失敗', error);
      return null;
    }).finally(() => { updating = null; });
    return updating;
  }

  function ready() {
    return reading ??= read().catch(error => console.warn('法令一覧の読み込み失敗', error));
  }

  async function manualRefresh() {
    await ready();
    if (updating && await updating === true) return true;
    return startRefresh(true);
  }

  async function prepare(schedule = false) {
    await ready();
    const now = Date.now();
    const due = dueAt();
    if (!updating && due <= now) {
      startRefresh(!lastFull || failures >= 2 || now - lastFull >= fullInterval || now - checkedAt >= 7 * day);
    } else if (schedule && !updating) {
      await chrome.alarms.create(alarm, { when: due });
    }
    if (schedule) return;
    // Search the last committed snapshot without waiting for the network.
    if (catalog || (lastFull && await loadCatalog())) return catalog;
    if (!updating && lastFull && now >= nextAttempt) startRefresh(true);
    await updating;
    return catalog;
  }

  async function search(query) {
    const data = await prepare();
    if (!data) return null;
    const key = normalize(query);
    const hits = [];
    for (const entry of data.entries) {
      const { name, number } = entry;
      if (!name.includes(key) && !number.includes(key)) continue;
      const rank = name === key || number === key ? 0 : name.startsWith(key) ? 1 : 2;
      hits.push({ entry, rank });
    }
    hits.sort((a, b) => a.rank - b.rank || a.entry.name.length - b.entry.name.length);
    return hits.slice(0, 31).map(({ entry: { lawId, lawName, lawNum } }) =>
      ({ lawId, lawName, lawNum, lawType: EgovShared.lawTypeFromId(lawId) }));
  }

  chrome.runtime.onStartup.addListener(() => prepare(true));
  chrome.runtime.onInstalled.addListener(() => prepare(true));
  chrome.alarms.onAlarm.addListener(event => {
    if (event.name === alarm) prepare(true);
  });
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'egov-refresh-law-catalog' && sender.url === chrome.runtime.getURL('options.html')) {
      fullTask ??= manualRefresh().finally(() => { fullTask = null; });
      fullTask.then(ok => respond({ ok: !!ok, ...summary() }), () => respond({ ok: false }));
      return true;
    }
    if (message?.type === 'egov-law-catalog-info') {
      ready().then(() => respond(summary()));
      return true;
    }
    if (message?.type !== 'egov-search-law-catalog' || typeof message.query !== 'string') return;
    search(message.query).then(respond, () => respond(null));
    return true;
  });
})();
