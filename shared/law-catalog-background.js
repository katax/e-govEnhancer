(() => {
  // Keep the previous cache key so an upgrade can search the old snapshot.
  const url = 'https://laws.e-gov.go.jp/api/1/lawlists/1';
  const day = 86400000;
  const fullInterval = 30 * day;
  const dateKey = time => EgovShared.getJapanDateString(new Date(time)).replaceAll('-', '');
  const retryDelay = hasIndex => (hasIndex ? 30 : 3) * 60000;
  let catalog;
  let reading;
  let loading;
  let version = 1;
  let scheduled = [];
  let queue = Promise.resolve();
  let queued = 0;
  // Serialize writes, but keep searches independent of network requests.
  function enqueue(task) {
    queued++;
    const result = queue.then(task).finally(() => { queued--; });
    queue = result.catch(() => {});
    return result;
  }
  let failures = 0;
  let lastFull = 0;
  let fullGeneration = 0;
  let lastDelta = 0;
  let count = 0;
  let nextAttempt = 0;
  let checkedAt = 0;

  const normalize = value => value.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  function index(rows, timestamp) {
    return { timestamp, entries: rows.map(([lawId, lawName, lawNum, aliases = [], lawType]) => ({
      lawId, lawName, lawNum, name: normalize(lawName), number: normalize(lawNum),
      aliases: aliases.map(normalize), lawType,
    })) };
  }

  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = text => text.trim().replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => entities[key]);

  function summary() {
    return { lastFull, lastDelta, count, version };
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
      'lawCatalogRetryAt', 'lawCatalogCheckedAt', 'lawCatalogSummary', 'lawCatalogFailures', 'lawCatalogScheduled',
    ]);
    scheduled = stored.lawCatalogScheduled || [];
    const info = stored.lawCatalogSummary;
    if (info) {
      ({ lastFull, lastDelta, count, version = 1 } = info);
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
    const future = new Map(scheduled.map(item => [item.row[0] + item.effective, item]));
    const changes = new Map();
    const today = dateKey(now);
    for (let time = checkedAt; ; time += day) {
      const date = dateKey(time);
      const xml = await download('https://laws.e-gov.go.jp/api/1/updatelawlists/' + date);
      for (const item of parseUpdates(xml, date)) {
        const key = item.row[0] + item.effective;
        if (item.effective > today) {
          future.set(key, item);
          continue;
        }
        if (item.pending) continue;
        future.delete(key);
        const previous = changes.get(item.row[0]);
        if (!previous || item.effective >= previous.effective) changes.set(item.row[0], item);
      }
      if (date === today) break;
    }
    return { rows: await mergeRows(changes), future: [...future.values()] };
  }

  async function mergeRows(changes) {
    if (!changes.size) return null;
    if (!await loadCatalog()) throw Error('Missing catalog');
    for (const { lawId, lawName, lawNum } of catalog.entries) {
      const row = changes.get(lawId)?.row;
      if (row && row[1] === lawName && row[2] === lawNum) changes.delete(lawId);
    }
    if (!changes.size) return null;
    const rows = catalog.entries.map(({ lawId, lawName, lawNum, aliases, lawType }) => {
      const replacement = changes.get(lawId)?.row;
      changes.delete(lawId);
      return [...(replacement || [lawId, lawName, lawNum]), aliases, lawType];
    });
    return rows.concat(Array.from(changes.values(), item => item.row));
  }

  // A scheduled change may take effect without another update feed entry.
  async function applyScheduled(now) {
    if (!scheduled.length) return;
    const today = dateKey(now);
    const due = new Map();
    for (const item of scheduled) {
      if (item.effective > today) continue;
      const previous = due.get(item.row[0]);
      if (!previous || previous.effective < item.effective) due.set(item.row[0], item);
    }
    if (!due.size || !await loadCatalog()) return;
    const rows = await mergeRows(due);
    if (rows) await saveRows(rows, lastFull);
    const future = scheduled.filter(item => item.effective > today);
    await chrome.storage.local.set({ lawCatalogScheduled: future, lawCatalogSummary: summary() });
    scheduled = future;
  }

  function dueAt() {
    return Math.max(lastFull ? Math.min(checkedAt + day, lastFull + fullInterval) : 0, nextAttempt);
  }

  async function downloadCatalog() {
    const rows = [];
    const ids = new Set();
    let total;
    for (let offset = 0; ; ) {
      const endpoint = 'https://laws.e-gov.go.jp/api/2/laws?limit=12000&response_format=json&offset=' + offset;
      const page = JSON.parse(await download(endpoint));
      total ??= page.total_count;
      if (!Number.isInteger(total) || total !== page.total_count || !Array.isArray(page.laws) ||
          !page.laws.length || page.count !== page.laws.length) throw Error('Invalid catalog page');
      for (const law of page.laws) {
        const info = law.law_info;
        const revision = law.current_revision_info || law.revision_info;
        if (!info?.law_id || ids.has(info.law_id) || !revision?.law_title || !info.law_num) {
          throw Error('Invalid catalog entry');
        }
        ids.add(info.law_id);
        if (revision.repeal_status !== 'None') continue;
        const aliases = (revision.abbrev || '').split(',').map(value => value.trim()).filter(Boolean);
        rows.push([info.law_id, revision.law_title, info.law_num, aliases, info.law_type]);
      }
      if (ids.size === total) break;
      if (page.next_offset !== offset + page.count || ids.size > total) throw Error('Incomplete catalog');
      offset = page.next_offset;
    }
    if (!rows.length) throw Error('Empty catalog');
    return rows;
  }

  async function refresh(full, missing) {
    const now = Date.now();
    nextAttempt = now + retryDelay(lastFull && !missing);
    await chrome.storage.local.set({ lawCatalogRetryAt: nextAttempt });
    let rows, future;
    if (!full) {
      try {
        ({ rows, future } = await changedRows(now));
      } catch (error) {
        failures++;
        await chrome.storage.local.set({ lawCatalogFailures: failures });
        if (failures < 2) throw error;
        full = true;
      }
    }
    if (full) rows = await downloadCatalog();
    await publish(rows, now, full, future);
    if (full) {
      fullGeneration++;
      const cache = await caches.open('egov-law-catalog-v1');
      await cache.delete(url + '?pending').catch(() => {});
    }
    return { ok: true };
  }

  async function saveRows(rows, timestamp) {
    const replacement = index(rows, timestamp);
    const cache = await caches.open('egov-law-catalog-v1');
    await cache.put(url, Response.json({ timestamp, rows }));
    catalog = replacement;
    count = rows.length;
  }

  async function publish(rows, now, full, future = scheduled) {
    if (rows) await saveRows(rows, full ? now : lastFull);
    scheduled = future;
    if (full) { lastFull = now; version = 2; }
    else lastDelta = now;
    checkedAt = now;
    failures = nextAttempt = 0;
    await chrome.storage.local.set({
      lawCatalogScheduled: scheduled,
      lawCatalogCheckedAt: now, lawCatalogRetryAt: 0, lawCatalogFailures: 0, lawCatalogSummary: summary(),
    });
  }

  function ready() {
    return reading ??= read().catch(error => console.warn('法令一覧の読み込み失敗', error));
  }

  async function prepareUpdate(force, missing) {
    await ready();
    const now = Date.now();
    await applyScheduled(now);
    if (missing && !force && await loadCatalog()) return { ok: true };
    if (!force && (now < nextAttempt || (!missing && version === 2 && now < dueAt()))) return { ok: true };
    return refresh(force || missing || version !== 2 || !lastFull || failures >= 2 ||
      now - lastFull >= fullInterval || now - checkedAt >= 7 * day, missing);
  }

  async function search(query) {
    await ready();
    if (!queued && scheduled.length) {
      const now = Date.now();
      const today = dateKey(now);
      if (scheduled.some(item => item.effective <= today)) await enqueue(() => applyScheduled(now));
    }
    const data = await loadCatalog();
    if (!data) return null;
    const key = normalize(query);
    const hits = [];
    for (const entry of data.entries) {
      const { name, number, aliases } = entry;
      if (!name.includes(key) && !number.includes(key) && !aliases?.some(alias => alias.includes(key))) continue;
      const rank = name === key || number === key || aliases?.includes(key) ? 0
        : name.startsWith(key) || aliases?.some(alias => alias.startsWith(key)) ? 1 : 2;
      hits.push({ entry, rank });
    }
    hits.sort((a, b) => a.rank - b.rank || a.entry.name.length - b.entry.name.length);
    return hits.slice(0, 31).map(({ entry: { lawId, lawName, lawNum, lawType } }) =>
      ({ lawId, lawName, lawNum, lawType: lawType || EgovShared.lawTypeFromId(lawId) }));
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'egov-check-law-catalog') {
      const force = message.force === true && sender.url === chrome.runtime.getURL('options.html');
      const generation = fullGeneration;
      enqueue(() => generation === fullGeneration
        ? prepareUpdate(force, message.missing === true) : { ok: true })
        .then(respond, () => respond({ ok: false }));
      return true;
    }
    if (message?.type === 'egov-conflict-law-names') {
      const ids = new Set(message.ids);
      const names = {};
      const add = (id, name) => {
        if (ids.has(id) && name && name !== id) {
          names[id] = name;
          ids.delete(id);
        }
      };
      (async () => {
        for (const rule of globalThis.EgovCourtRuleCatalog?.rules || []) add(rule.id, rule.title);
        if (!ids.size) return;
        const catalog = await loadCatalog().catch(() => null);
        for (const entry of catalog?.entries || []) {
          add(entry.lawId, entry.lawName);
          if (!ids.size) return;
        }
        const stored = await chrome.storage.local.get(['favorites', 'openedLawHistory', 'articleBookmarks']);
        for (const list of Object.values(stored)) {
          if (Array.isArray(list)) for (const item of list) add(item?.lawId, item?.lawName);
        }
      })().then(() => respond(names), () => respond(names));
      return true;
    }
    if (message?.type === 'egov-saved-law-aliases') {
      const ids = new Set(message.ids);
      loadCatalog().then(data => respond(Object.fromEntries((data?.entries || [])
        .filter(entry => ids.has(entry.lawId) && entry.aliases.length)
        .map(entry => [entry.lawId, entry.aliases]))));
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
