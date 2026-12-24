(() => {
  const url = 'https://laws.e-gov.go.jp/api/1/lawlists/1';
  const day = 86400000;
  const fullInterval = 30 * day;
  const dateKey = time => EgovShared.getJapanDateString(new Date(time)).replaceAll('-', '');
  const retryDelay = hasIndex => (hasIndex ? 30 : 3) * 60000;
  let catalog;
  let reading;
  let loading;
  const pendingUrl = url + '?pending';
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
    return { timestamp, entries: rows.map(([lawId, lawName, lawNum]) => ({
      lawId, lawName, lawNum, name: normalize(lawName), number: normalize(lawNum),
    })) };
  }

  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = text => text.trim().replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => entities[key]);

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
      'lawCatalogRetryAt', 'lawCatalogCheckedAt', 'lawCatalogSummary', 'lawCatalogFailures', 'lawCatalogScheduled',
    ]);
    scheduled = stored.lawCatalogScheduled || [];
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
    const rows = catalog.entries.map(({ lawId, lawName, lawNum }) => {
      const replacement = changes.get(lawId)?.row;
      changes.delete(lawId);
      return replacement || [lawId, lawName, lawNum];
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
    if (full) {
      // Store before replying: the requesting popup can close at any point.
      const xml = await download(url);
      const cache = await caches.open('egov-law-catalog-v1');
      const pending = { xml, timestamp: now };
      await cache.put(pendingUrl, Response.json(pending));
      return pending;
    }
    await publish(rows, now, false, future);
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
    if (full) lastFull = now;
    else lastDelta = now;
    checkedAt = now;
    failures = nextAttempt = 0;
    await chrome.storage.local.set({
      lawCatalogScheduled: scheduled,
      lawCatalogCheckedAt: now, lawCatalogRetryAt: 0, lawCatalogFailures: 0, lawCatalogSummary: summary(),
    });
  }

  async function pendingList() {
    const cache = await caches.open('egov-law-catalog-v1');
    const response = await cache.match(pendingUrl);
    if (!response) return null;
    const pending = await response.json();
    if (pending.timestamp > lastFull && Date.now() - pending.timestamp < day) return pending;
    await cache.delete(pendingUrl);
    return null;
  }

  async function commit({ timestamp, rows }) {
    await ready();
    const pending = await pendingList();
    if (!pending || pending.timestamp !== timestamp) return { ok: lastFull >= timestamp };
    const cache = await caches.open('egov-law-catalog-v1');
    if (!Array.isArray(rows) || !rows.length) {
      await cache.delete(pendingUrl);
      return { ok: false };
    }
    await publish(rows, timestamp, true);
    fullGeneration++;
    await cache.delete(pendingUrl);
    return { ok: true };
  }

  function ready() {
    return reading ??= read().catch(error => console.warn('法令一覧の読み込み失敗', error));
  }

  async function prepareUpdate(force, missing) {
    await ready();
    const now = Date.now();
    const pending = await pendingList();
    if (pending && !force) return pending;
    await applyScheduled(now);
    if (missing && !force && await loadCatalog()) return { ok: true };
    if (!force && (now < nextAttempt || (!missing && now < dueAt()))) return { ok: true };
    return refresh(force || missing || !lastFull || failures >= 2 ||
      now - lastFull >= fullInterval || now - checkedAt >= 7 * day, missing);
  }

  // Only one connected page receives a snapshot for parsing. Disconnecting
  // releases the queue without deleting the pending XML.
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'egov-law-catalog') return;
    let closed = false;
    let finish;
    port.onDisconnect.addListener(() => {
      closed = true;
      finish?.(null);
    });
    const send = result => { if (!closed) port.postMessage(result); };
    function begin(message) {
      port.onMessage.removeListener(begin);
      const force = message.force === true && port.sender.url === chrome.runtime.getURL('options.html');
      const generation = fullGeneration;
      enqueue(async () => {
        await ready();
        if (generation !== fullGeneration) return { ok: true };
        const result = await prepareUpdate(force, message.missing === true);
        if (!result?.xml || closed) return result;
        const reply = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(null), 15000);
          finish = value => { clearTimeout(timer); resolve(value); };
          port.onMessage.addListener(finish);
          send(result);
        });
        if (!reply || reply.timestamp !== result.timestamp) return { ok: false };
        return commit(reply);
      }).then(send, () => send({ ok: false }));
    }
    port.onMessage.addListener(begin);
  });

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
      const { name, number } = entry;
      if (!name.includes(key) && !number.includes(key)) continue;
      const rank = name === key || number === key ? 0 : name.startsWith(key) ? 1 : 2;
      hits.push({ entry, rank });
    }
    hits.sort((a, b) => a.rank - b.rank || a.entry.name.length - b.entry.name.length);
    return hits.slice(0, 31).map(({ entry: { lawId, lawName, lawNum } }) =>
      ({ lawId, lawName, lawNum, lawType: EgovShared.lawTypeFromId(lawId) }));
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type === 'egov-law-catalog-info') {
      ready().then(() => respond(summary()));
      return true;
    }
    if (message?.type !== 'egov-search-law-catalog' || typeof message.query !== 'string') return;
    search(message.query).then(respond, () => respond(null));
    return true;
  });
})();
