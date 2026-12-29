(function (global) {
  'use strict';

  const LAW_BASE_URL = 'https://laws.e-gov.go.jp';
  const REFERENCES_DB_NAME = 'egov-extension-references';
  const REFERENCES_DB_VERSION = 2;
  const REFERENCES_LAWS_STORE = 'laws';
  const REFERENCES_META_STORE = 'meta';
  const REFERENCES_BUNDLED_CACHE_STORE = 'bundled_cache';
  const REFERENCES_CURRENT_META_KEY = 'current';
  const REVERSE_REFERENCE_SCOPE_KEY = 'reverseReferenceScope';
  // Legacy reader toggle. Restoring the former full corpus requires the backup.
  const REVERSE_REFERENCE_SOURCE = 'api';
  const REVERSE_REFERENCE_SCOPES = new Set(['internal', 'external', 'both']);
  // 旧キャッシュには法令IDの取得結果が現行改正IDとして保存されている可能性があるため、再利用しない。
  const LITE_LAW_CACHE_NAME = 'egov-lite-law-xml-v4';
  const NORMAL_LAW_CACHE_NAME = 'egov-normal-responses-v1';
  let lawCacheWrites = Promise.resolve();
  const LAW_CACHE_EPOCH_KEY = 'lawCacheMetadataEpoch';
  const LAW_CACHE_PENDING = 'lawCachePendingTrim';
  const LAW_CACHE_EVICTIONS = 'lawCacheRecentEvictions';
  // Keep eviction timestamps only as long as late viewer commits are accepted.
  const LAW_CACHE_COMMIT_WINDOW = 5 * 60000;
  const accessKey = url => 'lawCacheUse:' + url;
  const LAW_CACHE_TOUCH_INTERVAL = 60000;
  const LAW_CACHE_READ_BATCH_SIZE = 8;
  const LAW_CACHE_ACCESS_METADATA = 'egov-law-cache-access-v1';
  let lawCacheIndexes = new WeakMap();
  let lawCacheEpoch;
  let lawCacheMutationStarted = false;
  let recentEvictions = {};
  function withLawCache(task, { allowReadOnly = false } = {}) {
    const run = async () => {
      const storage = global.chrome?.storage?.local;
      lawCacheMutationStarted = false;
      let state;
      try {
        state = await storage?.get?.([
          LAW_CACHE_EPOCH_KEY, LAW_CACHE_PENDING, LAW_CACHE_EVICTIONS,
          NORMAL_RESPONSE_CACHE_LIMITS.storageKey, NORMAL_RESPONSE_CACHE_FREQUENCY_KEY,
        ]) || {};
      } catch (error) {
        lawCacheIndexes = new WeakMap();
        throw error;
      }
      const epoch = state[LAW_CACHE_EPOCH_KEY];
      if (epoch !== lawCacheEpoch) lawCacheIndexes = new WeakMap();
      lawCacheEpoch = epoch;
      recentEvictions = state[LAW_CACHE_EVICTIONS] || {};
      const settings = {
        frequency: normalizeNormalResponseCacheFrequency(state[NORMAL_RESPONSE_CACHE_FREQUENCY_KEY]),
        capacity: normalizeNormalResponseCacheCapacity(state[NORMAL_RESPONSE_CACHE_LIMITS.storageKey]) * 1024 * 1024,
        canUpdate: true,
      };
      if (state[LAW_CACHE_PENDING]) {
        try {
          await resumeLawCacheTrim(state[LAW_CACHE_PENDING], storage, settings.capacity);
        } catch (error) {
          // A failed cleanup must not prevent an offline read. Leave the
          // recovery marker intact and prohibit new mutations until it drains.
          lawCacheIndexes = new WeakMap();
          if (!allowReadOnly) throw error;
          settings.canUpdate = false;
        }
        lawCacheMutationStarted = false;
      }
      return task(settings);
    };
    // The fallback viewer and service worker share storage, but not JS memory.
    const locked = () => global.navigator?.locks?.request
      ? global.navigator.locks.request('egov-law-cache', run) : run();
    const result = lawCacheWrites.then(locked, locked);
    lawCacheWrites = result.catch(() => {});
    return result;
  }
  async function beginLawCacheMutation(extra) {
    if (lawCacheMutationStarted && !extra) return;
    lawCacheMutationStarted = true;
    const storage = global.chrome?.storage?.local;
    if (!storage?.set) return;
    // Publish before writing: another context must rebuild even after a crash.
    lawCacheEpoch = global.crypto.randomUUID();
    try { await storage.set({ [LAW_CACHE_EPOCH_KEY]: lawCacheEpoch, ...extra }); }
    catch (error) { lawCacheIndexes = new WeakMap(); throw error; }
  }
  function lawCacheIndex(cachesApi, cacheName) {
    let stores = lawCacheIndexes.get(cachesApi);
    if (!stores) lawCacheIndexes.set(cachesApi, stores = new Map());
    if (!stores.has(cacheName)) stores.set(cacheName, new Map());
    return stores.get(cacheName);
  }
  function rememberLawCacheEntry(cacheName, key, headers, cachesApi = global.caches) {
    lawCacheIndex(cachesApi, cacheName).set(typeof key === 'string' ? key : key.url, {
      bytes: Number(headers.get('x-bytes')) || 0,
      saved: Number(headers.get('x-saved')) || 0,
      accessed: Number(headers.get('x-accessed')) || Number(headers.get('x-saved')) || 0,
    });
  }
  async function putLawCacheEntry(cache, cacheName, key, response, cachesApi = global.caches) {
    await beginLawCacheMutation();
    await cache.put(key, response);
    rememberLawCacheEntry(cacheName, key, response.headers, cachesApi);
    const metadata = lawCacheIndex(cachesApi, cacheName).get(typeof key === 'string' ? key : key.url);
    metadata.persistedAccess = metadata.accessed;
  }
  async function deleteLawCacheEntry(cache, cacheName, key, cachesApi = global.caches) {
    await beginLawCacheMutation();
    await cache.delete(key);
    lawCacheIndex(cachesApi, cacheName).delete(typeof key === 'string' ? key : key.url);
    try { await (await cachesApi.open(LAW_CACHE_ACCESS_METADATA)).delete(key); } catch (_) {}
    try { await global.chrome?.storage?.session?.remove(accessKey(typeof key === 'string' ? key : key.url)); } catch (_) {}
  }
  async function readLawCacheAccess(key, metadata, cache) {
    try {
      const response = await cache?.match(key);
      if (response && Number(response.headers.get('x-saved')) === metadata.saved) {
        metadata.accessed = Math.max(metadata.accessed, Number(response.headers.get('x-accessed')) || 0);
      }
    } catch (_) {}
    metadata.persistedAccess = metadata.accessed;
  }
  async function touchLawCacheEntry(cacheName, key, response, cachesApi = global.caches) {
    const index = lawCacheIndex(cachesApi, cacheName);
    const url = typeof key === 'string' ? key : key.url;
    if (!index.has(url)) rememberLawCacheEntry(cacheName, key, response.headers, cachesApi);
    const metadata = index.get(url);
    if (metadata.persistedAccess === undefined) {
      const accessStore = await cachesApi.open(LAW_CACHE_ACCESS_METADATA).catch(() => null);
      await readLawCacheAccess(key, metadata, accessStore);
    }
    const now = Date.now();
    metadata.accessed = now;
    // Keep sub-minute touches visible to other contexts without rewriting the body.
    const session = global.chrome?.storage?.session;
    if (now - metadata.persistedAccess < LAW_CACHE_TOUCH_INTERVAL) {
      try {
        await session?.set?.({ [accessKey(url)]: { saved: metadata.saved, accessed: now } });
        return;
      } catch (_) { /* Fall back to durable access metadata. */ }
    }
    try {
      const cache = await cachesApi.open(LAW_CACHE_ACCESS_METADATA);
      await beginLawCacheMutation();
      await cache.put(key, new Response(null, { headers: {
        'x-saved': String(metadata.saved), 'x-accessed': String(now),
      } }));
      metadata.persistedAccess = now;
    } catch (_) {}
  }
  async function lawCacheDigest(input) {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    return Array.from(new Uint8Array(await global.crypto.subtle.digest('SHA-256',
      bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  async function resumeLawCacheTrim(pending, storage, capacity) {
    const { name, key, saved, digest } = pending;
    if (name === NORMAL_LAW_CACHE_NAME || name === LITE_LAW_CACHE_NAME) {
      const cache = await global.caches.open(name);
      const response = await cache.match(key);
      if (response && response.headers.get('x-saved') === saved && response.headers.get('x-sha256') === digest) {
        const size = Number(response.headers.get('x-bytes'));
        await trimLawCaches(cache, name, capacity, size <= capacity ? size : 0, size <= capacity ? key : '');
      }
    }
    await storage.set({ [LAW_CACHE_PENDING]: null });
  }

  async function trimLawCaches(cache, cacheName, limit, incomingBytes, replacementKey, cachesApi = global.caches, incoming = null) {
    const names = typeof cachesApi.keys === 'function' ? await cachesApi.keys() : [];
    const accessStore = names.includes(LAW_CACHE_ACCESS_METADATA)
      ? await cachesApi.open(LAW_CACHE_ACCESS_METADATA).catch(() => null)
      : null;
    const stores = [{ cache, name: cacheName }];
    for (const name of [NORMAL_LAW_CACHE_NAME, LITE_LAW_CACHE_NAME]) {
      if (name !== cacheName && names.includes(name)) stores.push({ name, cache: await cachesApi.open(name) });
    }
    const entries = [];
    for (const store of stores) {
      const index = lawCacheIndex(cachesApi, store.name);
      const keys = await store.cache.keys();
      const present = new Set(keys.map(key => key.url));
      for (const key of index.keys()) if (!present.has(key)) index.delete(key);
      const replacing = store.name === cacheName ? replacementKey : '';
      const missing = keys.filter(key => key.url !== replacing && index.get(key.url)?.persistedAccess === undefined);
      for (let i = 0; i < missing.length; i += LAW_CACHE_READ_BATCH_SIZE) {
        // Drain all reads before releasing the cache lock, even if one fails.
        const results = await Promise.allSettled(missing.slice(i, i + LAW_CACHE_READ_BATCH_SIZE).map(async key => {
          if (!index.has(key.url)) {
            const response = await store.cache.match(key);
            if (!response) return;
            rememberLawCacheEntry(store.name, key, response.headers, cachesApi);
          }
          await readLawCacheAccess(key, index.get(key.url), accessStore);
        }));
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      }
      // Preserve cache order for entries with identical timestamps.
      for (const key of keys) {
        if (key.url === replacing) continue;
        const metadata = index.get(key.url);
        if (!metadata) continue;
        entries.push({ ...metadata, bytes: metadata.bytes || limit, cache: store.cache, name: store.name, key });
      }
    }
    let bytes = incomingBytes + entries.reduce((sum, entry) => sum + entry.bytes, 0);
    if (bytes <= limit) {
      if (incoming) await putLawCacheEntry(cache, cacheName, replacementKey, incoming, cachesApi);
      return;
    }
    const session = global.chrome?.storage?.session;
    if (session?.get) {
      const touches = await session.get(entries.map(entry => accessKey(entry.key.url)));
      for (const entry of entries) {
        const touch = touches[accessKey(entry.key.url)];
        if (touch?.saved === entry.saved) entry.accessed = Math.max(entry.accessed, touch.accessed);
      }
    }
    entries.sort((a, b) => a.accessed - b.accessed || a.saved - b.saved);
    const victims = [];
    for (const entry of entries) {
      if (bytes <= limit) break;
      victims.push(entry);
      bytes -= entry.bytes;
    }
    // Never evict on a failed put. A durable marker lets the next lock holder
    // finish the cleanup if the viewer or worker stops after the put.
    const storage = global.chrome?.storage?.local;
    if (incoming) {
      await beginLawCacheMutation({ [LAW_CACHE_PENDING]: {
        name: cacheName, key: replacementKey, saved: incoming.headers.get('x-saved'),
        digest: incoming.headers.get('x-sha256'),
      } });
      await putLawCacheEntry(cache, cacheName, replacementKey, incoming, cachesApi);
    }
    const cutoff = Date.now() - LAW_CACHE_COMMIT_WINDOW;
    const evicted = Object.fromEntries(Object.entries(recentEvictions).filter(([, time]) => time >= cutoff));
    for (const entry of victims) {
      if (entry.saved >= cutoff) evicted[entry.key.url] = Math.max(evicted[entry.key.url] || 0, entry.saved);
    }
    await beginLawCacheMutation({ [LAW_CACHE_EVICTIONS]: evicted });
    recentEvictions = evicted;
    for (const entry of victims) await deleteLawCacheEntry(entry.cache, entry.name, entry.key, cachesApi);
    if (incoming) await storage?.set?.({ [LAW_CACHE_PENDING]: null });
  }

  function obsoleteLawCacheWrite(key, downloadedAt) {
    const now = Date.now();
    return !Number.isFinite(downloadedAt) || downloadedAt > now || downloadedAt < now - LAW_CACHE_COMMIT_WINDOW ||
      (recentEvictions[key] <= now && recentEvictions[key] >= downloadedAt);
  }
  const NORMAL_RESPONSE_CACHE_LIMITS = Object.freeze({
    storageKey: 'normalResponseCacheCapacityMiB', defaultMiB: 256, minMiB: 1, maxMiB: 4096,
  });
  const NORMAL_RESPONSE_CACHE_FREQUENCY_KEY = 'normalResponseCacheFrequency';
  function normalizeNormalResponseCacheFrequency(value) {
    return ['always', 'daily', 'weekly', 'monthly', 'manual'].includes(value) ? value : 'daily';
  }
  function normalizeNormalResponseCacheCapacity(value) {
    return Number.isInteger(value) && value >= NORMAL_RESPONSE_CACHE_LIMITS.minMiB
      && value <= NORMAL_RESPONSE_CACHE_LIMITS.maxMiB ? value : NORMAL_RESPONSE_CACHE_LIMITS.defaultMiB;
  }
  const JAPANESE_REFERENCE_NUMBER_PATTERN = '[0-9０-９〇○零一二三四五六七八九十百千万]+';
  const PRIOR_REFERENCE_PATTERN = new RegExp(`前(${JAPANESE_REFERENCE_NUMBER_PATTERN})(条|項|号)`);
  const ITEM_RANGE_END_PATTERN = new RegExp(`から第?(${JAPANESE_REFERENCE_NUMBER_PATTERN})号まで`);
  const PARAGRAPH_RANGE_END_PATTERN = new RegExp(`から第?(${JAPANESE_REFERENCE_NUMBER_PATTERN})項まで`);
  const BRANCHED_ARTICLE_RANGE_END_PATTERN = new RegExp(
    `から第?(${JAPANESE_REFERENCE_NUMBER_PATTERN})条の(${JAPANESE_REFERENCE_NUMBER_PATTERN})まで`
  );
  const ARTICLE_RANGE_END_PATTERN = new RegExp(`から第?(${JAPANESE_REFERENCE_NUMBER_PATTERN})条まで`);
  const LEADING_ARTICLE_HEADING_PATTERN = new RegExp(
    `^(?:（[^）]*）|\\([^)]*\\))\\s*第${JAPANESE_REFERENCE_NUMBER_PATTERN}条(?:の${JAPANESE_REFERENCE_NUMBER_PATTERN})?\\s*`
  );
  const LEADING_ARTICLE_NUMBER_PATTERN = new RegExp(
    `^第(${JAPANESE_REFERENCE_NUMBER_PATTERN})条(?:の(${JAPANESE_REFERENCE_NUMBER_PATTERN}))?\\s*`
  );
  const LEADING_UNIT_PATTERNS = {
    項: new RegExp(`^(?:第(${JAPANESE_REFERENCE_NUMBER_PATTERN})項|(${JAPANESE_REFERENCE_NUMBER_PATTERN})\\s+)`),
    号: new RegExp(`^(?:第(${JAPANESE_REFERENCE_NUMBER_PATTERN})号|(${JAPANESE_REFERENCE_NUMBER_PATTERN})\\s+)`),
  };

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function normalizeReverseReferenceScope(value) {
    return REVERSE_REFERENCE_SCOPES.has(value) ? value : 'both';
  }

  function getReverseReferenceScopeFlags(value) {
    const scope = normalizeReverseReferenceScope(value);
    return {
      includeInternal: scope !== 'external',
      includeExternal: scope !== 'internal',
    };
  }

  function canCacheLawReferences(frequency, downloadedAt) {
    const days = { daily: 1, weekly: 7, monthly: 30 }[normalizeNormalResponseCacheFrequency(frequency)];
    return frequency !== 'always' && (!days || Date.now() - downloadedAt < days * 86400000);
  }

  async function shouldPrefetchLawReferences(context) {
    if (REVERSE_REFERENCE_SOURCE !== 'api') return false;
    try {
      const stored = await global.chrome.storage.local.get([REVERSE_REFERENCE_SCOPE_KEY, NORMAL_RESPONSE_CACHE_FREQUENCY_KEY]);
      return getReverseReferenceScopeFlags(stored[REVERSE_REFERENCE_SCOPE_KEY]).includeExternal
        && canCacheLawReferences(stored[NORMAL_RESPONSE_CACHE_FREQUENCY_KEY], context.downloadedAt);
    } catch (_) {
      return false; // On-demand lookup remains available.
    }
  }

  function formatLawNameHtml(name, mutedClassName = 'law-name-muted') {
    return escapeHtml(String(name || '')).replace(
      /\uFF08[^\uFF09]*\uFF09/g,
      (match) => `<span class="${mutedClassName}">${match}</span>`
    );
  }

  function buildLawUrl(lawId) {
    return `${LAW_BASE_URL}/law/${encodeURIComponent(lawId)}`;
  }

  function formatArticleNumber(article) {
    const [base, ...suffixes] = String(article || '').split('_').filter(Boolean);
    if (!base) return '';
    return `第${base}条${suffixes.map((suffix) => `の${suffix}`).join('')}`;
  }

  function formatProvisionBranch(value, unit) {
    const [base, ...suffixes] = String(value || '').split(/[-_]/).filter(Boolean);
    if (!base) return '';
    return `第${base}${unit}${suffixes.map((suffix) => `の${suffix}`).join('')}`;
  }

  function parseProvisionHash(hash) {
    const rawHash = decodeURIComponent(String(hash || '')).replace(/^#/, '');
    const articleMatch = rawHash.match(/(?:^|-)At_([0-9_]+)/);
    const article = articleMatch?.[1] || '';
    if (!article) return null;

    const prefix = rawHash.slice(0, articleMatch.index ?? 0);
    const scope = prefix.match(/(?:^|-)(Sp(?:_[0-9]+)?)(?:-|$)/)?.[1] || '';
    const suffix = rawHash.slice((articleMatch.index ?? 0) + articleMatch[0].length);
    const paragraph = suffix.match(/(?:^|-)(?:Co|Pa|Pr)_([0-9_]+)/)?.[1] || '';
    const item = suffix.match(/(?:^|-)(?:It|Sg)_([0-9_]+)/)?.[1] || '';
    return { scope, article, paragraph, item };
  }

  function splitReferenceTargetKey(key) {
    const raw = String(key || '');
    const scopeSeparator = raw.indexOf('::');
    const scope = scopeSeparator >= 0 ? raw.slice(0, scopeSeparator) : '';
    const provision = scopeSeparator >= 0 ? raw.slice(scopeSeparator + 2) : raw;
    const [article = '', paragraph = '', item = ''] = provision.split('.');
    return { scope, article, paragraph, item };
  }

  function getReferenceDomParts(parts) {
    if (parts?.article && parts.paragraph === '1' && !parts.item) {
      return { ...parts, paragraph: '', item: '' };
    }
    return parts;
  }

  function formatScopedReferenceTargetKey(scope, key) {
    const normalizedScope = String(scope || '').trim();
    return normalizedScope ? `${normalizedScope}::${key}` : key;
  }

  function usableLawName(name, lawId = '') {
    const value = String(name || '').trim();
    if (value === lawId || /^(?:e-Gov\s*)?法令検索$/i.test(value)) return '';
    return value;
  }

  function cleanLawNameForSearch(name) {
    return String(name || '')
      .replace(/（[^）]*）/g, '')
      .replace(/\([^)]*\)/g, '')
      .replace(/(?:施行規則|施行令)$/, '')
      .trim();
  }

  function parseProvisionPathFromEgovUrl(url, base = LAW_BASE_URL) {
    try {
      const parsed = new URL(String(url || ''), base);
      return parseProvisionHash(parsed.hash);
    } catch (_) {
      return null;
    }
  }

  function formatProvisionSourcePath(parts) {
    if (!parts?.article) return '';
    let text = parts.scope ? '附則' : '';
    text += formatProvisionBranch(parts.article, '条');
    if (parts.paragraph) text += formatProvisionBranch(parts.paragraph, '項');
    if (parts.item) text += formatProvisionBranch(parts.item, '号');
    return text;
  }

  function formatProvisionSourcePathFromEgovUrl(url, base = LAW_BASE_URL) {
    // Bundled viewer anchors use paragraph-182-2 rather than e-Gov's
    // Mp-At_182-Pr_2. Keep navigation URLs unchanged and decode for display.
    try {
      const parsed = new URL(String(url || ''), base);
      if (parsed.searchParams.has('localRule')) {
        const match = decodeURIComponent(parsed.hash.slice(1)).match(
          /^(?:(Sp(?:_\d+)?)-)?(article|paragraph|item)-(\d+(?:_\d+)*)(?:-(\d+(?:_\d+)*))?(?:-(\d+(?:_\d+)*))?(?:-\d+)?$/
        );
        if (match) {
          const [, scope, level, article, paragraph, item] = match;
          if (level === 'paragraph' && !paragraph)
            return `${scope ? '附則' : '前文'}${formatProvisionBranch(article, '項')}`;
          return formatProvisionSourcePath({ scope, article,
            paragraph: level !== 'article' ? paragraph : '', item: level === 'item' ? item : '' });
        }
      }
    } catch (_) {}
    return formatProvisionSourcePath(parseProvisionPathFromEgovUrl(url, base));
  }

  function sortReferenceSources(sources, currentLawTitle, targetKey = '', normalize = normalizeLawNameForCopy) {
    const currentTitle = normalize(currentLawTitle || '');
    const currentPrefix = currentTitle.slice(0, 5);
    const targetParts = splitReferenceTargetKey(canonicalizeReferenceTargetKey(targetKey));
    const targetArticle = normalizeReferenceKeyPart(targetParts.article);
    return (Array.isArray(sources) ? sources : [])
      .map((source, index) => {
        const sourceTitle = normalize(source?.sourceLawTitle || '');
        const sourcePrefix = sourceTitle.slice(0, 5);
        const isInternal = source?.isInternalLawSource === true;
        const sourceParts = parseProvisionPathFromEgovUrl(source?.sourceUrl || '') || {};
        const sourceArticle = normalizeReferenceKeyPart(sourceParts.article);
        const sourceScope = String(source?.sourceProvisionScope || sourceParts.scope || '');
        return {
          source,
          index,
          isInternal,
          isSameArticle: !!(
            isInternal &&
            targetArticle &&
            sourceArticle === targetArticle &&
            sourceScope === String(targetParts.scope || '')
          ),
          isRelated: !!(!isInternal && (
            (currentPrefix && sourceTitle.includes(currentPrefix)) ||
            (sourcePrefix && currentTitle.includes(sourcePrefix))
          )),
        };
      })
      .sort((a, b) => {
        const getPriority = (row) => {
          if (row.isRelated) return 0;
          if (row.isInternal && !row.isSameArticle) return 1;
          if (row.isInternal && row.isSameArticle) return 2;
          return 3;
        };
        const priority = getPriority(a) - getPriority(b);
        if (priority) return priority;
        return a.index - b.index;
      });
  }

  function normalizeReferenceKeyPart(value) {
    return String(value || '').trim().replace(/_/g, '-');
  }

  function canonicalizeReferenceTargetKey(key) {
    const parts = splitReferenceTargetKey(key);
    const article = normalizeReferenceKeyPart(parts.article);
    const paragraph = normalizeReferenceKeyPart(parts.paragraph);
    const item = normalizeReferenceKeyPart(parts.item);
    if (!article) return '';
    if (paragraph === '1' && !item) return formatScopedReferenceTargetKey(parts.scope, article);
    return formatScopedReferenceTargetKey(
      parts.scope,
      [article, paragraph, item].filter(Boolean).join('.')
    );
  }

  function getReferenceTargetKeyFromEgovUrl(url, base = LAW_BASE_URL) {
    const parts = parseProvisionPathFromEgovUrl(url, base);
    if (!parts?.article) return '';
    return canonicalizeReferenceTargetKey(formatScopedReferenceTargetKey(parts.scope, [
      parts.article,
      parts.paragraph,
      parts.item,
    ].filter(Boolean).join('.')));
  }

  function getParsedProvisionElement(element, cache) {
    if (!(element instanceof Element) || !element.id) return null;
    if (cache?.has(element)) return cache.get(element);
    const parsed = parseProvisionHash(`#${element.id}`);
    cache?.set(element, parsed);
    return parsed;
  }

  function getInternalReferenceSourceParts(anchor, root, parsedProvisionCache) {
    let current = anchor instanceof Element ? anchor : null;
    while (current && current !== root) {
      const parsed = getParsedProvisionElement(current, parsedProvisionCache);
      const article = normalizeReferenceKeyPart(current.dataset?.articleNum);
      const paragraph = normalizeReferenceKeyPart(current.dataset?.paragraphNum);
      const item = normalizeReferenceKeyPart(current.dataset?.itemNum);
      const scope = String(current.dataset?.referenceScope || parsed?.scope || '');
      if (article) return { scope, article, paragraph, item, id: current.id || '', element: current };

      if (parsed?.article) {
        return {
          scope: String(parsed.scope || ''),
          article: normalizeReferenceKeyPart(parsed.article),
          paragraph: normalizeReferenceKeyPart(parsed.paragraph),
          item: normalizeReferenceKeyPart(parsed.item),
          id: current.id,
          element: current,
        };
      }
      current = current.parentElement;
    }
    return null;
  }

  function getInternalReferenceSourceDetails(
    anchor,
    root,
    sourceParts,
    parsedProvisionCache,
    paragraphCountCache
  ) {
    const article = sourceParts?.article || '';
    const scope = String(sourceParts?.scope || '');
    let current = anchor instanceof Element ? anchor : null;
    let articleElement = null;
    while (current && current !== root) {
      const currentArticle = normalizeReferenceKeyPart(current.dataset?.articleNum);
      const parsed = getParsedProvisionElement(current, parsedProvisionCache);
      const parsedArticle = normalizeReferenceKeyPart(parsed?.article);
      const currentScope = String(current.dataset?.referenceScope || parsed?.scope || '');
      if ((currentArticle === article || parsedArticle === article) && currentScope === scope) {
        articleElement = current;
        const articleHeading = current.querySelector([
          ':scope > .article-caption',
          ':scope > .article-title',
          ':scope > .articlecaption',
          ':scope > .articletitle',
          ':scope > ._div_ArticleCaption',
          ':scope > ._div_ArticleTitle',
          ':scope > [class*="ArticleCaption"]',
          ':scope > [class*="ArticleTitle"]',
        ].join(', '));
        if (articleHeading) break;
      }
      current = current.parentElement;
    }
    if (!articleElement) return { text: '', paragraphCount: 0 };

    let paragraphCount = paragraphCountCache?.get(articleElement);
    if (!Number.isInteger(paragraphCount)) {
      const paragraphNumbers = new Set();
      articleElement.querySelectorAll('[data-paragraph-num], [id]').forEach((element) => {
        const elementArticle = normalizeReferenceKeyPart(element.dataset?.articleNum);
        const elementParagraph = normalizeReferenceKeyPart(element.dataset?.paragraphNum);
        const parsed = getParsedProvisionElement(element, parsedProvisionCache);
        const elementScope = String(element.dataset?.referenceScope || parsed?.scope || '');
        if (elementScope !== scope) return;
        if (elementArticle === article && elementParagraph) {
          paragraphNumbers.add(elementParagraph);
          return;
        }
        if (normalizeReferenceKeyPart(parsed?.article) === article && parsed?.paragraph) {
          paragraphNumbers.add(normalizeReferenceKeyPart(parsed.paragraph));
        }
      });
      paragraphCount = paragraphNumbers.size;
      paragraphCountCache?.set(articleElement, paragraphCount);
    }

    const sourceElement = sourceParts?.element instanceof Element ? sourceParts.element : articleElement;
    const clone = sourceElement.cloneNode(true);
    const directNumberSelectors = sourceParts?.item
      ? [
          ':scope > .law-num',
          ':scope > .itemtitle',
          ':scope > .itemnum',
          ':scope > ._div_ItemTitle',
          ':scope > [class*="ItemTitle"]',
          ':scope > [class*="ItemNum"]',
        ]
      : sourceParts?.paragraph
        ? [
            ':scope > .law-num',
            ':scope > .paragraphtitle',
            ':scope > .paragraphnum',
            ':scope > ._div_ParagraphTitle',
            ':scope > [class*="ParagraphTitle"]',
            ':scope > [class*="ParagraphNum"]',
          ]
        : [
            ':scope > .article-caption',
            ':scope > .article-title',
            ':scope > .articlecaption',
            ':scope > .articletitle',
            ':scope > ._div_ArticleCaption',
            ':scope > [class*="ArticleCaption"]',
          ];
    clone.querySelectorAll(directNumberSelectors.join(', ')).forEach((node) => node.remove());
    let text = String(clone.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    const hadEmbeddedHeading = LEADING_ARTICLE_HEADING_PATTERN.test(text);
    if (hadEmbeddedHeading) text = text.replace(LEADING_ARTICLE_HEADING_PATTERN, '').trim();
    const leadingArticleNumber = text.match(LEADING_ARTICLE_NUMBER_PATTERN);
    const expectedArticleParts = String(article || '').split('-').map(Number);
    const sourceClassName = typeof sourceElement.className === 'string' ? sourceElement.className : '';
    const hasCombinedArticleSentence = /(?:^|\s)_div_ArticleTitle(?:\s|$)/.test(sourceClassName);
    if (
      !hadEmbeddedHeading &&
      ((!sourceParts?.paragraph && !sourceParts?.item) || hasCombinedArticleSentence) &&
      leadingArticleNumber &&
      parseJapaneseReferenceNumber(leadingArticleNumber[1]) === expectedArticleParts[0] &&
      (leadingArticleNumber[2] ? parseJapaneseReferenceNumber(leadingArticleNumber[2]) : 0) === (expectedArticleParts[1] || 0)
    ) {
      text = text.slice(leadingArticleNumber[0].length).trim();
    }

    const sourceUnit = sourceParts?.item ? '号' : sourceParts?.paragraph ? '項' : '';
    const sourceUnitValue = sourceParts?.item || sourceParts?.paragraph || '';
    if (sourceUnit && sourceUnitValue) {
      const leadingUnitPattern = LEADING_UNIT_PATTERNS[sourceUnit];
      const leadingUnit = text.match(leadingUnitPattern);
      const expectedUnitNumber = Number(String(sourceUnitValue).split('-')[0]);
      const actualUnitNumber = parseJapaneseReferenceNumber(leadingUnit?.[1] || leadingUnit?.[2]);
      if (Number.isInteger(expectedUnitNumber) && actualUnitNumber === expectedUnitNumber) {
        text = text.slice(leadingUnit[0].length).trim();
      }
    }
    return { text, paragraphCount };
  }

  function buildInternalReferenceSourceUrl(lawId, parts) {
    if (!lawId || !parts?.article) return '';
    if (parts.id && /(?:^|-)At_[0-9_]+/.test(parts.id)) {
      return `${buildLawUrl(lawId)}#${encodeURIComponent(parts.id)}`;
    }
    const article = parts.article.replace(/-/g, '_');
    const paragraph = parts.paragraph ? `-Pr_${parts.paragraph.replace(/-/g, '_')}` : '';
    const item = parts.item ? `-It_${parts.item.replace(/-/g, '_')}` : '';
    const scope = parts.scope ? `${lawId}-${parts.scope}` : 'Mp';
    return `${buildLawUrl(lawId)}#${scope}-At_${article}${paragraph}${item}`;
  }

  function parseJapaneseReferenceNumber(value) {
    const normalized = String(value || '')
      .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0))
      .replace(/[〇○零]/g, '0');
    if (!normalized) return NaN;
    if (/^\d+$/.test(normalized)) return Number(normalized);
    const digits = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (!/[十百千万]/.test(normalized) && /^[0一二三四五六七八九]+$/.test(normalized)) {
      return Number(Array.from(normalized, (char) => char === '0' ? '0' : String(digits[char])).join(''));
    }
    const units = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
    let total = 0;
    let section = 0;
    let digit = 0;
    for (const char of normalized) {
      if (digits[char]) {
        digit = digits[char];
        continue;
      }
      const unit = units[char];
      if (!unit) return NaN;
      if (unit === 10000) {
        total += (section + digit || 1) * unit;
        section = 0;
        digit = 0;
      } else {
        section += (digit || 1) * unit;
        digit = 0;
      }
    }
    return total + section + digit;
  }

  function buildSequentialReferenceKeys(start, end, buildKey, maxEntries = 500) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) return [];
    if (end - start + 1 > maxEntries) return [];
    return Array.from({ length: end - start + 1 }, (_, index) => buildKey(start + index));
  }

  function* buildInternalProvisionOrder(root, parsedProvisionCache) {
    const articlesByScope = new Map();
    const paragraphs = new Map();
    const items = new Map();
    const seenArticles = new Set();
    const seenParagraphs = new Map();
    const seenItems = new Map();
    for (const element of root.querySelectorAll('[data-article-num], [id*="At_"]')) {
      yield;
      const parsed = getParsedProvisionElement(element, parsedProvisionCache);
      const article = normalizeReferenceKeyPart(element.dataset?.articleNum || parsed?.article);
      const paragraph = normalizeReferenceKeyPart(element.dataset?.paragraphNum || parsed?.paragraph);
      const item = normalizeReferenceKeyPart(element.dataset?.itemNum || parsed?.item);
      const scope = String(element.dataset?.referenceScope || parsed?.scope || '');
      if (!article) continue;
      const articleKey = formatScopedReferenceTargetKey(scope, article);
      if (!articlesByScope.has(scope)) articlesByScope.set(scope, []);
      if (!seenArticles.has(articleKey)) {
        seenArticles.add(articleKey);
        articlesByScope.get(scope).push(article);
      }
      if (!paragraph) continue;
      if (!paragraphs.has(articleKey)) paragraphs.set(articleKey, []);
      if (!seenParagraphs.has(articleKey)) seenParagraphs.set(articleKey, new Set());
      if (!seenParagraphs.get(articleKey).has(paragraph)) {
        seenParagraphs.get(articleKey).add(paragraph);
        paragraphs.get(articleKey).push(paragraph);
      }
      if (!item) continue;
      const paragraphKey = formatScopedReferenceTargetKey(scope, `${article}.${paragraph}`);
      if (!items.has(paragraphKey)) items.set(paragraphKey, []);
      if (!seenItems.has(paragraphKey)) seenItems.set(paragraphKey, new Set());
      if (!seenItems.get(paragraphKey).has(item)) {
        seenItems.get(paragraphKey).add(item);
        items.get(paragraphKey).push(item);
      }
    }
    return { articlesByScope, paragraphs, items };
  }

  function getPriorReferenceKeys(parts, unit, count, sourceParts, provisionOrder) {
    if (!Number.isInteger(count) || count < 2 || count > 500) return [];
    let values = [];
    let startValue = '';
    let sourceValue = '';
    let hasMatchingSourceContext = false;
    let buildKey;
    const scope = String(parts.scope || '');
    const sourceScope = String(sourceParts?.scope || '');
    const articleKey = formatScopedReferenceTargetKey(scope, parts.article);
    if (unit === '条') {
      values = provisionOrder?.articlesByScope?.get(scope) || [];
      startValue = parts.article;
      sourceValue = sourceParts?.article || '';
      hasMatchingSourceContext = sourceScope === scope;
      buildKey = (article) => formatScopedReferenceTargetKey(scope, article);
    } else if (unit === '項') {
      values = provisionOrder?.paragraphs?.get(articleKey) || [];
      startValue = parts.paragraph || '1';
      sourceValue = sourceParts?.paragraph || '1';
      hasMatchingSourceContext = sourceScope === scope && sourceParts?.article === parts.article;
      buildKey = (paragraph) => canonicalizeReferenceTargetKey(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`)
      );
    } else if (unit === '号') {
      const paragraph = parts.paragraph || '1';
      values = provisionOrder?.items?.get(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`)
      ) || [];
      startValue = parts.item || '1';
      sourceValue = sourceParts?.item || '';
      hasMatchingSourceContext = sourceScope === scope &&
        sourceParts?.article === parts.article &&
        (sourceParts?.paragraph || '1') === paragraph;
      buildKey = (item) => canonicalizeReferenceTargetKey(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}.${item}`)
      );
    }
    const sourceIndex = hasMatchingSourceContext ? values.indexOf(sourceValue) : -1;
    if (sourceIndex >= 0) {
      return values
        .slice(Math.max(0, sourceIndex - count), sourceIndex)
        .map(buildKey)
        .filter(Boolean);
    }
    const startIndex = values.indexOf(startValue);
    if (startIndex >= 0) {
      const keys = values.slice(startIndex, startIndex + count).map(buildKey).filter(Boolean);
      if (keys.length === count) return keys;
    }

    const start = Number(String(startValue).split('-')[0]);
    return buildSequentialReferenceKeys(start, start + count - 1, (number) => {
      if (unit === '条') return formatScopedReferenceTargetKey(scope, String(number));
      if (unit === '項') {
        return canonicalizeReferenceTargetKey(
          formatScopedReferenceTargetKey(scope, `${parts.article}.${number}`)
        );
      }
      return canonicalizeReferenceTargetKey(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${parts.paragraph || '1'}.${number}`)
      );
    });
  }

  function getAllPriorReferenceKeys(parts, unit, sourceParts, provisionOrder) {
    const scope = String(parts.scope || '');
    const sourceScope = String(sourceParts?.scope || '');
    const sameArticle = sourceScope === scope && sourceParts?.article === parts.article;
    if (unit === '項') {
      const articleKey = formatScopedReferenceTargetKey(scope, parts.article);
      const values = provisionOrder?.paragraphs?.get(articleKey) || [];
      const sourceParagraph = sourceParts?.paragraph || '1';
      const endIndex = sameArticle ? values.indexOf(sourceParagraph) : -1;
      const preceding = endIndex >= 0 ? values.slice(0, endIndex) : values;
      return preceding.map((paragraph) => canonicalizeReferenceTargetKey(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`)
      ));
    }

    const paragraph = parts.paragraph || sourceParts?.paragraph || '1';
    const paragraphKey = formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`);
    const values = provisionOrder?.items?.get(paragraphKey) || [];
    const sourceParagraph = sourceParts?.paragraph || '1';
    const sameParagraph = sameArticle && sourceParagraph === paragraph;
    const endIndex = sameParagraph && sourceParts?.item
      ? values.indexOf(sourceParts.item)
      : -1;
    const preceding = endIndex >= 0 ? values.slice(0, endIndex) : values;
    return preceding.map((item) => canonicalizeReferenceTargetKey(
      formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}.${item}`)
    ));
  }

  function getAllParagraphReferenceKeys(parts, provisionOrder) {
    const scope = String(parts.scope || '');
    const articleKey = formatScopedReferenceTargetKey(scope, parts.article);
    return (provisionOrder?.paragraphs?.get(articleKey) || [])
      .map((paragraph) => canonicalizeReferenceTargetKey(
        formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`)
      ));
  }

  function getAllItemReferenceKeys(parts, provisionOrder, includeAllParagraphs = false) {
    const scope = String(parts.scope || '');
    const articleKey = formatScopedReferenceTargetKey(scope, parts.article);
    const paragraphs = includeAllParagraphs
      ? (provisionOrder?.paragraphs?.get(articleKey) || [])
      : [parts.paragraph || '1'];
    return paragraphs.flatMap((paragraph) => {
      const paragraphKey = formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}`);
      return (provisionOrder?.items?.get(paragraphKey) || [])
        .map((item) => canonicalizeReferenceTargetKey(
          formatScopedReferenceTargetKey(scope, `${parts.article}.${paragraph}.${item}`)
        ));
    });
  }

  function getInternalReferenceTargetKeys(anchor, initialTargetKey, sourceParts, provisionOrder) {
    const targetKey = canonicalizeReferenceTargetKey(initialTargetKey);
    const parts = splitReferenceTargetKey(targetKey);
    if (!parts.article) return [];
    const text = String(anchor?.textContent || '').replace(/\s+/g, '');
    if (text.includes('前各号')) {
      return getAllPriorReferenceKeys(parts, '号', sourceParts, provisionOrder);
    }
    if (text.includes('前各項')) {
      return getAllPriorReferenceKeys(parts, '項', sourceParts, provisionOrder);
    }
    const priorMatch = text.match(PRIOR_REFERENCE_PATTERN);
    if (priorMatch) {
      const count = parseJapaneseReferenceNumber(priorMatch[1]);
      const keys = getPriorReferenceKeys(parts, priorMatch[2], count, sourceParts, provisionOrder);
      if (keys.length) return keys;
    }
    if (text.includes('各号')) {
      const keys = getAllItemReferenceKeys(parts, provisionOrder, text.includes('各項'));
      if (keys.length) return keys;
    }
    if (text.includes('各項')) {
      const keys = getAllParagraphReferenceKeys(parts, provisionOrder);
      if (keys.length) return keys;
    }
    if (!text.includes('から') || !text.includes('まで')) return [targetKey];

    const articleSegments = parts.article.split('-').map(Number);
    const startArticle = articleSegments[0];
    const startArticleBranch = articleSegments[1] || 0;

    if (parts.item) {
      const match = text.match(ITEM_RANGE_END_PATTERN);
      const start = Number(parts.item.split('-')[0]);
      const end = parseJapaneseReferenceNumber(match?.[1]);
      const keys = buildSequentialReferenceKeys(start, end, (number) => (
        formatScopedReferenceTargetKey(
          parts.scope,
          `${parts.article}.${parts.paragraph || '1'}.${number}`
        )
      ));
      return keys.length ? keys : [targetKey];
    }

    if (parts.paragraph) {
      const match = text.match(PARAGRAPH_RANGE_END_PATTERN);
      const start = Number(parts.paragraph.split('-')[0]);
      const end = parseJapaneseReferenceNumber(match?.[1]);
      const keys = buildSequentialReferenceKeys(start, end, (number) => (
        formatScopedReferenceTargetKey(parts.scope, `${parts.article}.${number}`)
      ));
      return keys.length ? keys : [targetKey];
    }

    const branchedEnd = text.match(BRANCHED_ARTICLE_RANGE_END_PATTERN);
    if (branchedEnd) {
      const endArticle = parseJapaneseReferenceNumber(branchedEnd[1]);
      const endBranch = parseJapaneseReferenceNumber(branchedEnd[2]);
      if (endArticle === startArticle && Number.isInteger(endBranch)) {
        const firstBranch = startArticleBranch || 1;
        const keys = buildSequentialReferenceKeys(firstBranch, endBranch, (branch) => (
          formatScopedReferenceTargetKey(
            parts.scope,
            branch === 1 && !startArticleBranch ? String(startArticle) : `${startArticle}-${branch}`
          )
        ));
        return keys.length ? keys : [targetKey];
      }
    }

    const explicitEnd = text.match(ARTICLE_RANGE_END_PATTERN);
    let endArticle = parseJapaneseReferenceNumber(explicitEnd?.[1]);
    if (!Number.isInteger(endArticle) && /から前条まで/.test(text)) {
      endArticle = Number(String(sourceParts?.article || '').split('-')[0]) - 1;
    }
    if (!startArticleBranch) {
      const keys = buildSequentialReferenceKeys(startArticle, endArticle, (number) => (
        formatScopedReferenceTargetKey(parts.scope, String(number))
      ));
      if (keys.length) return keys;
    }
    return [targetKey];
  }

  function* iterateInternalLawReferences(root, {
    lawId,
    lawTitle = '',
    baseUrl = global.location?.href || LAW_BASE_URL,
  } = {}) {
    if (!(root instanceof Element) || !lawId) return {};
    const result = {};
    const seenByTarget = new Map();
    const parsedProvisionCache = new WeakMap();
    const sourceDetailsCache = new WeakMap();
    const paragraphCountCache = new WeakMap();
    const provisionOrder = yield* buildInternalProvisionOrder(root, parsedProvisionCache);
    let baseOrigin = '';
    try {
      baseOrigin = new URL(baseUrl, LAW_BASE_URL).origin;
    } catch (_) {}

    for (const anchor of root.querySelectorAll('a[href]')) {
      yield;
      let parsedUrl;
      try {
        parsedUrl = new URL(anchor.getAttribute('href') || '', baseUrl);
      } catch (_) {
        continue;
      }
      if (baseOrigin && parsedUrl.origin !== baseOrigin) continue;
      const targetLawId = parsedUrl.pathname.match(/\/law\/([^/?#]+)/)?.[1] || '';
      if (targetLawId !== lawId) continue;

      const targetKey = getReferenceTargetKeyFromEgovUrl(parsedUrl.href, baseUrl);
      if (!targetKey) continue;
      const sourceParts = getInternalReferenceSourceParts(anchor, root, parsedProvisionCache);
      if (!sourceParts?.article) continue;
      const sourceUrl = buildInternalReferenceSourceUrl(lawId, sourceParts);
      if (!sourceUrl) continue;
      let sourceDetails = sourceDetailsCache.get(sourceParts.element);
      if (!sourceDetails) {
        sourceDetails = getInternalReferenceSourceDetails(
          anchor,
          root,
          sourceParts,
          parsedProvisionCache,
          paragraphCountCache
        );
        sourceDetailsCache.set(sourceParts.element, sourceDetails);
      }
      const sourceProvisionLabel = formatProvisionSourcePath({
        scope: sourceParts.scope,
        article: sourceParts.article,
        paragraph: sourceDetails.paragraphCount > 1 ? sourceParts.paragraph : '',
        item: sourceParts.item,
      });

      getInternalReferenceTargetKeys(anchor, targetKey, sourceParts, provisionOrder).forEach((resolvedTargetKey) => {
        let seen = seenByTarget.get(resolvedTargetKey);
        if (!seen) {
          seen = new Set();
          seenByTarget.set(resolvedTargetKey, seen);
        }
        if (seen.has(sourceUrl)) return;
        seen.add(sourceUrl);

        if (!result[resolvedTargetKey]) result[resolvedTargetKey] = { externalLawSources: [] };
        result[resolvedTargetKey].externalLawSources.push({
          sourceLawId: lawId,
          sourceLawTitle: lawTitle || lawId,
          sourceUrl,
          sourceProvisionLabel,
          sourceProvisionText: sourceDetails.text,
          sourceProvisionScope: sourceParts.scope || '',
          isInternalLawSource: true,
        });
      });
    }
    return result;
  }

  function* iterateMergedLawReferences(...referenceSets) {
    const merged = {};
    const seenByTarget = new Map();
    for (const referenceSet of referenceSets) {
      for (const [rawTargetKey, value] of Object.entries(referenceSet || {})) {
        yield;
        const targetKey = canonicalizeReferenceTargetKey(rawTargetKey);
        if (!targetKey) continue;
        if (!merged[targetKey]) merged[targetKey] = { externalLawSources: [] };
        let seen = seenByTarget.get(targetKey);
        if (!seen) {
          seen = new Set();
          seenByTarget.set(targetKey, seen);
        }
        const sources = Array.isArray(value?.externalLawSources) ? value.externalLawSources : [];
        for (const source of sources) {
          yield;
          const identity = `${source?.sourceLawId || ''}\n${source?.sourceUrl || ''}`;
          if (seen.has(identity)) continue;
          seen.add(identity);
          merged[targetKey].externalLawSources.push(source);
        }
      }
    }
    return merged;
  }

  function finishReferenceWork(iterator) {
    let step;
    do { step = iterator.next(); } while (!step.done);
    return step.value;
  }

  async function runReferenceWork(iterator, isCurrent = () => true) {
    // A real task boundary lets input and paint run; Promise.resolve() does not.
    // Timer tasks also allow ordinary page timers to progress. Boosted
    // scheduler.yield continuations can repeatedly outrank those tasks.
    const pause = () => new Promise(resolve => global.setTimeout(resolve, 0));
    await pause();
    while (isCurrent()) {
      const start = performance.now();
      for (let count = 0; count < 1000; count++) {
        if (!isCurrent()) return null;
        const step = iterator.next();
        if (step.done) return step.value;
        if (performance.now() - start >= 4) break;
      }
      await pause();
    }
    return null;
  }

  function collectInternalLawReferences(root, options) {
    return finishReferenceWork(iterateInternalLawReferences(root, options));
  }
  const collectInternalLawReferencesAsync = (root, options, isCurrent) =>
    runReferenceWork(iterateInternalLawReferences(root, options), isCurrent);
  function mergeLawReferences(...sets) {
    return finishReferenceWork(iterateMergedLawReferences(...sets));
  }
  const mergeLawReferencesAsync = (sets, isCurrent) => runReferenceWork(iterateMergedLawReferences(...sets), isCurrent);

  function mergeChangedLawReferencesAsync(existing, added, isCurrent) {
    function* mergeChanged() {
      const affected = {};
      for (const rawKey of Object.keys(added || {})) {
        yield;
        const key = canonicalizeReferenceTargetKey(rawKey);
        if (key && Object.hasOwn(existing, key)) affected[key] = existing[key];
      }
      return yield* iterateMergedLawReferences(affected, added);
    }
    return runReferenceWork(mergeChanged(), isCurrent);
  }

  function configureReferenceClickable({
    clickable,
    className,
    targetKey,
    sources,
    sourceMap,
    isEnabled,
    showPopup,
  }) {
    if (!clickable || !sources?.length) return;
    clickable.classList.add(className);
    clickable.tabIndex = clickable.tabIndex >= 0 ? clickable.tabIndex : 0;
    clickable.title = `参照元 ${sources.length}件`;
    clickable.dataset.egovReferenceTargetKey = targetKey;
    const targetParts = splitReferenceTargetKey(targetKey);
    if (targetParts.scope && !targetParts.paragraph && !targetParts.item) {
      clickable.dataset.egovReferenceSupplementArticle = 'true';
    } else {
      delete clickable.dataset.egovReferenceSupplementArticle;
    }
    sourceMap.set(clickable, sources);
    if (clickable.dataset.egovReferenceBound === 'true') return;
    clickable.dataset.egovReferenceBound = 'true';

    const open = (point, ctrlKey = false) => showPopup({
      targetKey: clickable.dataset.egovReferenceTargetKey,
      sources: sourceMap.get(clickable),
      point,
      ctrlKey,
    });
    clickable.addEventListener('click', (event) => {
      if (!isEnabled()) return;
      event.preventDefault();
      event.stopPropagation();
      open({ x: event.clientX, y: event.clientY }, event.ctrlKey);
    });
    clickable.addEventListener('keydown', (event) => {
      if (!isEnabled() || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      const rect = clickable.getBoundingClientRect();
      open({ x: rect.left, y: rect.bottom }, event.ctrlKey);
    });
  }

  function applyReferenceLinksInBatches(lawReferences, {
    isEnabled,
    findTarget,
    makeClickable,
    schedule,
    batchSize = 120,
  }) {
    const references = lawReferences || {};
    const targetKeys = Object.keys(references);
    let index = 0;
    return new Promise((resolve) => {
      const step = () => {
        if (!isEnabled()) {
          resolve(false);
          return;
        }
        const started = performance.now();
        const end = Math.min(targetKeys.length, index + batchSize);
        for (; index < end; index += 1) {
          if (!isEnabled()) {
            resolve(false);
            return;
          }
          const targetKey = targetKeys[index];
          const value = references[targetKey];
          const sources = Array.isArray(value?.externalLawSources) ? value.externalLawSources : [];
          if (!sources.length) continue;
          const target = findTarget(targetKey);
          if (target) makeClickable(target, targetKey, sources);
          if (performance.now() - started >= 4) { index += 1; break; }
        }
        if (index < targetKeys.length) {
          schedule(step);
          return;
        }
        resolve(true);
      };
      schedule(step);
    });
  }

  function formatProvisionNumber(parts, {
    isArticleLevel = false,
    omitSingleParagraphFirst = false,
  } = {}) {
    if (!parts?.article) return '';
    let text = formatArticleNumber(parts.article);
    if (
      parts.paragraph &&
      !isArticleLevel &&
      !(omitSingleParagraphFirst && parts.paragraph === '1' && !parts.item)
    ) {
      text += formatProvisionBranch(parts.paragraph, '項');
    }
    if (parts.item) text += formatProvisionBranch(parts.item, '号');
    return text;
  }

  function normalizeLawNameForCopy(name) {
    return String(name || '')
      .replace(/\s*（[^）]*第[^）]*号）\s*$/, '')
      .trim();
  }

  function buildProvisionCopyPayload({ lawName, numberLabel, bodyText = '', url = '' } = {}, mode = 'url') {
    if (mode === 'url') return url;
    const titleLine = `${normalizeLawNameForCopy(lawName)} ${numberLabel || ''}`.trim();
    if (mode === 'law-number-url') return `${titleLine}\n${url}`;
    if (mode === 'text-url') return `${titleLine}\n---\n${bodyText || ''}\n${url}`;
    return url;
  }

  const DEFINITION_PATTERNS = Object.freeze({
    patternA: /この(法律|政令|省令|規則|章|節|条)(?:[^に]{0,20})?において、?「([^」]+)」とは、([\s\S]+?)をいう/g,
    patternC: /（以下(?:この(?:条|章|節|款)において)?(?:単に)?「([^」]+)」という。）/g,
    patternD: /（([^（）]{2,260}?をいう。以下同じ。)）/g,
  });

  function cloneDefinitionPatterns() {
    return {
      patternA: new RegExp(DEFINITION_PATTERNS.patternA.source, 'g'),
      patternC: new RegExp(DEFINITION_PATTERNS.patternC.source, 'g'),
      patternD: new RegExp(DEFINITION_PATTERNS.patternD.source, 'g'),
    };
  }

  function stripPriorDefinitionParentheses(text, patterns) {
    return patterns.reduce((current, pattern) => current.replace(new RegExp(pattern.source, 'g'), ''), String(text || ''));
  }

  function extractTermBeforeParentheticalDefinition(text, matchIndex, cleanupPatterns = [], normalize = (value) => String(value || '')) {
    const before = stripPriorDefinitionParentheses(String(text || '').slice(0, matchIndex), cleanupPatterns);
    const sentenceTail = before.split(/[。；;]/).pop() || before;
    const clauseTail = sentenceTail.split(/[、，]/).pop() || sentenceTail;
    const match = normalize(clauseTail).match(/([^ 　、。，．；;（）()「」『』]{2,40})$/);
    const term = match?.[1] || '';
    // 「株式会社がその発行済株式（…をいう。以下同じ。）」のような文では、
    // 括弧直前の主語句ではなく、指示語に続く語だけを定義用語として扱う。
    const scopedTerm = term.match(/^.+?[はがも](?:その|当該)(.{2,40})$/);
    return scopedTerm?.[1] || term;
  }

  function extractInlineAliasDefinition(text, matchIndex, cleanupPatterns = [], normalize = (value) => String(value || '')) {
    const before = String(text || '').slice(0, matchIndex);
    const withoutPriorAliases = stripPriorDefinitionParentheses(before, cleanupPatterns);
    const sentenceTail = withoutPriorAliases.split(/[。；;]/).pop() || withoutPriorAliases;
    const clauseTail = sentenceTail.split(/[、，]/).pop() || sentenceTail;
    const connectiveParts = clauseTail.split(/(?:に対して|において|について|に関して|として)/);
    return normalize(connectiveParts.pop() || clauseTail).replace(/^[はがをにへとで、。\s　]+/, '');
  }

  function isJapaneseWordChar(ch) {
    return !!ch && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Letter}\p{Number}]/u.test(ch);
  }

  function isAllowedDefinitionBoundaryChar(ch) {
    return !ch || /[\s　、。，．・（）()「」『』【】［］〔〕《》〈〉・／/]/u.test(ch) || /[はがをにへとでものや及び又はか]/u.test(ch);
  }

  function isTermBoundarySafe(text, start, end) {
    const value = String(text || '');
    const prevText = value.slice(Math.max(0, start - 2), start);
    const prevChar = value[start - 1] || '';
    const nextChar = value[end] || '';
    if (/(?:当該|同|各|本|旧|新)$/.test(prevText)) {
      return !(isJapaneseWordChar(nextChar) && !isAllowedDefinitionBoundaryChar(nextChar));
    }
    if (isJapaneseWordChar(prevChar) && !isAllowedDefinitionBoundaryChar(prevChar)) return false;
    if (isJapaneseWordChar(nextChar) && !isAllowedDefinitionBoundaryChar(nextChar)) return false;
    return true;
  }

  function extractLaws(data) {
    if (Array.isArray(data?.laws)) return data.laws;
    if (Array.isArray(data?.data?.laws)) return data.data.laws;
    if (Array.isArray(data?.result)) return data.result;
    if (Array.isArray(data)) return data;
    if (data?.law_lists) {
      const lawList = data.law_lists;
      if (Array.isArray(lawList.law)) return lawList.law;
      if (lawList.law) return [lawList.law];
    }
    return [];
  }

  function getLawFields(law) {
    const info = law?.law_info || {};
    const rev = law?.current_revision_info || law?.revision_info || {};
    return {
      lawId: info.law_id || law?.law_id || law?.lawId || '',
      lawName: rev.law_title || rev.abbrev || law?.law_title || law?.law_name || law?.lawName || '(名称不明)',
      lawNum: info.law_num || law?.law_num || law?.lawNum || '',
      lawType: info.law_type || rev.law_type || law?.law_type || law?.lawType || '',
    };
  }

  function pageFavoriteFields({ lawId, lawName, lawNum = '', lawType = '' }) {
    const suffix = lawName.match(/[（(]\s*((?:明治|大正|昭和|平成|令和)[^（）()]*?号)\s*[）)]\s*$/);
    if (suffix) lawName = lawName.slice(0, suffix.index).trim();
    lawNum = (lawNum || suffix?.[1] || '').trim().replace(/^[（(](.*)[）)]$/, '$1').trim();
    return { lawId, lawName, lawNum, lawType: lawType || lawTypeFromId(lawId), folderId: null };
  }

  function lawTypeFromId(lawId) {
      const code = lawId.slice(3);
      if (code === 'CONSTITUTION') return 'Constitution';
      if (/^AC|^(CO|IO|DF|DT|DH)1000000/.test(code)) return 'Act';
      if (/^(CO|IO|DF|DT|DH)/.test(code)) return 'CabinetOrder';
      if (/^M/.test(code)) return 'MinisterialOrdinance';
      if (/^R/.test(code)) return 'Rule';
      return '';
  }

  async function searchLawsByTitle(query, { limit = 31, signal } = {}) {
    const url =
      `${LAW_BASE_URL}/api/2/laws?law_title=${encodeURIComponent(query)}` +
      `&limit=${encodeURIComponent(limit)}&response_format=json`;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    return extractLaws(data);
  }

  let catalogUpdate;
  function updateLawCatalog({ force = false, missing = false } = {}) {
    if (catalogUpdate) return catalogUpdate;
    catalogUpdate = chrome.runtime.sendMessage({ type: 'egov-check-law-catalog', force, missing })
      .then(result => result?.ok === true)
      .catch(() => false)
      .finally(() => { catalogUpdate = null; });
    return catalogUpdate;
  }

  function createLawSearch() {
    let active = null;
    function clearTimers(request) {
      clearTimeout(request.timer);
      clearTimeout(request.noticeTimer);
    }
    function cancel() {
      if (!active) return;
      active.controller.abort();
      clearTimers(active);
      active = null;
    }
    function start(query, status) {
      if (active?.query === query && !active.settled) {
        active.status = status;
        if (active.slow) showNotice(active);
        return active;
      }
      cancel();
      const request = { query, status, controller: new AbortController(), settled: false };
      active = request;
      request.isCurrent = () => active === request;
      request.noticeTimer = setTimeout(() => showNotice(request), 10000);
      request.promise = searchCatalog(request)
        .finally(() => { request.settled = true; clearTimers(request); });
      return request;
    }
    async function searchCatalog(request) {
      const { query, controller } = request;
      const lookup = () => chrome.runtime.sendMessage({ type: 'egov-search-law-catalog', query }).catch(() => null);
      const rows = await lookup();
      controller.signal.throwIfAborted();
      if (Array.isArray(rows)) return rows;
      // Only a missing index races the online search. Its download outlives the query.
      const local = updateLawCatalog({ missing: true }).then(async ok => {
        if (!ok || request.settled) throw Error('No catalog');
        controller.signal.throwIfAborted();
        const result = await lookup();
        if (!Array.isArray(result)) throw Error('No catalog');
        return result;
      });
      request.timer = setTimeout(() => {
        controller.abort(new DOMException('e-Govの検索がタイムアウトしました（90秒）。時間をおいて再度検索してください。', 'TimeoutError'));
      }, 90000);
      const online = searchLawsByTitle(query, { signal: controller.signal });
      try {
        const result = await Promise.any([local, online]);
        controller.abort();
        return result;
      } catch (error) {
        throw error.errors[1];
      }
    }
    function showNotice(request) {
      request.slow = true;
      if (request.status?.isConnected) request.status.textContent = 'e-Gov検索中… 応答に時間がかかっています';
    }
    return Object.freeze({ start, cancel });
  }

  function collectSearchTextSegments(searchRoot, { excludeSelector = '' } = {}) {
    const segments = [];
    let text = '';
    const walker = document.createTreeWalker(searchRoot, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const el = node.parentElement;
      const nodeText = node.data;
      if (!el || !nodeText || (excludeSelector && el.closest(excludeSelector))) continue;
      const tag = el.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'noscript') continue;
      segments.push({ node, start: text.length, text: nodeText });
      text += nodeText;
    }
    return { text, segments };
  }

  function findSearchSegment(segments, index) {
    let low = 0;
    let high = segments.length - 1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const segment = segments[mid];
      const end = segment.start + segment.text.length;
      if (index < segment.start) high = mid - 1;
      else if (index >= end) low = mid + 1;
      else return segment;
    }
    return null;
  }

  function rangeFromSearchOffsets(segments, start, end) {
    const startSegment = findSearchSegment(segments, start);
    const endSegment = findSearchSegment(segments, end - 1);
    if (!startSegment || !endSegment) return null;
    const range = document.createRange();
    range.setStart(startSegment.node, start - startSegment.start);
    range.setEnd(endSegment.node, end - endSegment.start);
    return range;
  }

  function rangeFromTextAnchorOffsets(startAnchor, startOffset, endAnchor, endOffset, options = {}) {
    if (!(startAnchor instanceof Element) || !(endAnchor instanceof Element) ||
        !Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || endOffset <= 0) {
      return null;
    }
    const startText = collectSearchTextSegments(startAnchor, options);
    const endText = startAnchor === endAnchor ? startText : collectSearchTextSegments(endAnchor, options);
    const startProbe = rangeFromSearchOffsets(startText.segments, startOffset, startOffset + 1);
    const endProbe = rangeFromSearchOffsets(endText.segments, endOffset - 1, endOffset);
    if (!startProbe || !endProbe) return null;
    try {
      const range = document.createRange();
      range.setStart(startProbe.startContainer, startProbe.startOffset);
      range.setEnd(endProbe.endContainer, endProbe.endOffset);
      return range.collapsed ? null : range;
    } catch (_) {
      return null;
    }
  }

  function rangeFromNormalizedTextAnchorOffsets(startAnchor, startOffset, endAnchor, endOffset, options = {}) {
    if (!(startAnchor instanceof Element) || !(endAnchor instanceof Element) ||
        !Number.isInteger(startOffset) || !Number.isInteger(endOffset) || startOffset < 0 || endOffset <= 0) {
      return null;
    }
    const collectCharacters = (anchor) => {
      const characters = [];
      const { segments } = collectSearchTextSegments(anchor, options);
      segments.forEach(({ node, text }) => {
        for (let index = 0; index < text.length; index += 1) {
          if (!/\s/.test(text[index])) characters.push({ node, offset: index });
        }
      });
      return characters;
    };
    const startCharacters = collectCharacters(startAnchor);
    const endCharacters = startAnchor === endAnchor ? startCharacters : collectCharacters(endAnchor);
    const startCharacter = startCharacters[startOffset];
    const endCharacter = endCharacters[endOffset - 1];
    if (!startCharacter || !endCharacter) return null;
    try {
      const range = document.createRange();
      range.setStart(startCharacter.node, startCharacter.offset);
      range.setEnd(endCharacter.node, endCharacter.offset + 1);
      return range.collapsed ? null : range;
    } catch (_) {
      return null;
    }
  }

  function getTextRangeClientRects(range, { excludeSelector = '' } = {}) {
    if (!range || range.collapsed || !range.startContainer?.isConnected || !range.endContainer?.isConnected) return [];
    const common = range.commonAncestorContainer;
    const nodes = [];
    if (common.nodeType === Node.TEXT_NODE) {
      nodes.push(common);
    } else {
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) nodes.push(node);
    }

    const rects = [];
    for (const node of nodes) {
      const parent = node.parentElement;
      if (!node.textContent || !parent || (excludeSelector && parent.closest(excludeSelector))) continue;
      try {
        if (!range.intersectsNode(node)) continue;
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.textContent.length;
        if (end <= start) continue;
        const textRange = document.createRange();
        textRange.setStart(node, start);
        textRange.setEnd(node, end);
        if (!textRange.toString().trim()) continue;
        Array.from(textRange.getClientRects()).forEach((rect) => {
          if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
        });
      } catch (_) {}
    }
    return rects;
  }

  function getTextRangeText(range, { excludeSelector = '' } = {}) {
    if (!range || range.collapsed || !range.startContainer?.isConnected || !range.endContainer?.isConnected) return '';
    const common = range.commonAncestorContainer;
    const nodes = [];
    if (common.nodeType === Node.TEXT_NODE) {
      nodes.push(common);
    } else {
      const walker = document.createTreeWalker(common, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) nodes.push(node);
    }
    const parts = [];
    for (const node of nodes) {
      const parent = node.parentElement;
      if (!node.textContent || !parent || (excludeSelector && parent.closest(excludeSelector))) continue;
      try {
        if (!range.intersectsNode(node)) continue;
        const start = node === range.startContainer ? range.startOffset : 0;
        const end = node === range.endContainer ? range.endOffset : node.textContent.length;
        if (end > start) parts.push(node.textContent.slice(start, end));
      } catch (_) {}
    }
    return parts.join('');
  }

  function getNormalizedTextSignature(value) {
    const normalized = String(value || '').replace(/\s+/g, '');
    let hash = 2166136261;
    for (let index = 0; index < normalized.length; index += 1) {
      hash ^= normalized.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${normalized.length.toString(36)}-${(hash >>> 0).toString(36)}`;
  }

  const restoredUnionText = new WeakMap();
  function restoreHighlightUnion(record, restore, getText) {
    // Verify each original quote before joining. Never bridge a gap after a revision.
    const ranges = record.parts.map(part => restore(part));
    if (ranges.some(range => !range)) return null;
    ranges.sort((a, b) => a.compareBoundaryPoints(Range.START_TO_START, b));
    const union = ranges[0].cloneRange();
    for (const range of ranges.slice(1)) {
      if (union.comparePoint(range.startContainer, range.startOffset) !== 0) return null;
      if (union.compareBoundaryPoints(Range.END_TO_END, range) < 0) {
        union.setEnd(range.endContainer, range.endOffset);
      }
    }
    restoredUnionText.set(record, getText(union));
    return union;
  }

  function textHighlightQuoteMatches(text, record) {
    if (record.parts) return !!text && restoredUnionText.get(record) === text;
    return !!text && !!record.q && text.length === record.l
      && (record.z ? text.startsWith(record.q) && text.endsWith(record.z) : text === record.q)
      && (!record.w || getNormalizedTextSignature(text) === record.w);
  }

  // Recover shifted offsets only inside the original provision anchors. A second
  // distinct match is ambiguous; never silently choose a different occurrence.
  function recoverTextHighlightQuoteRange(startAnchors, endAnchors, record, options = {}) {
    if (!record.q || !Number.isInteger(record.l) || record.l <= 0 || (record.z && !record.w)) return null;
    let match = null;
    const views = new Map();
    for (const startAnchor of startAnchors) {
      for (const endAnchor of endAnchors) {
        let root = startAnchor;
        while (root && !root.contains(endAnchor)) root = root.parentElement;
        if (!root) continue;
        if (!views.has(root)) {
          const { text, segments } = collectSearchTextSegments(root, options);
          if (text.length > 500000) { views.set(root, null); continue; }
          const characters = [];
          let normalized = '';
          for (const { node, text: part } of segments) {
            for (let offset = 0; offset < part.length; offset++) {
              if (/\s/.test(part[offset])) continue;
              normalized += part[offset];
              characters.push({ node, offset });
            }
          }
          views.set(root, { normalized, characters });
        }
        const view = views.get(root);
        if (!view) continue;
        let from = 0, probes = 0;
        while (from < view.normalized.length) {
          const index = view.normalized.indexOf(record.q, from);
          if (index < 0) break;
          if (++probes > 512) return null;
          from = index + 1;
          const first = view.characters[index], last = view.characters[index + record.l - 1];
          if (!first || !last || !startAnchor.contains(first.node) || !endAnchor.contains(last.node)
              || !textHighlightQuoteMatches(view.normalized.slice(index, index + record.l), record)) continue;
          const range = document.createRange();
          range.setStart(first.node, first.offset);
          range.setEnd(last.node, last.offset + 1);
          if (match && (match.compareBoundaryPoints(0, range) || match.compareBoundaryPoints(2, range))) return null;
          match = range;
        }
      }
    }
    return match;
  }

  async function readTextHighlightStorage(storage, key) {
    for (let attempt = 0; ; attempt++) {
      try { return await storage.get([key]); }
      catch (error) {
        if (attempt >= 2) throw error;
        await new Promise(resolve => setTimeout(resolve, [150, 400][attempt]));
      }
    }
  }

  function showTextHighlightLoadFailure() {
    let notice = document.getElementById('egov-ext-text-highlight-restore-notice');
    if (!notice) {
      notice = document.createElement('div');
      notice.id = 'egov-ext-text-highlight-restore-notice';
      notice.setAttribute('role', 'status');
      document.body.append(notice);
    }
    notice.dataset.loadFailure = 'true';
    const message = document.createElement('span');
    message.textContent = 'メモ・ハイライトを読み込めませんでした。ページを再読み込みしてください。';
    notice.replaceChildren(message);
  }

  function getJapanDateString(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function findCurrentLawRevisionId(revisions, today = getJapanDateString()) {
    const list = Array.isArray(revisions) ? revisions : [];
    const current = list.find((revision) => revision?.current_revision_status === 'CurrentEnforced');
    if (current?.law_revision_id) return current.law_revision_id;

    const enforced = list
      .filter((revision) => {
        if (!revision?.law_revision_id || revision.current_revision_status === 'UnEnforced') return false;
        const date = revision.amendment_enforcement_date || revision.amendment_scheduled_enforcement_date || '';
        return date && date <= today;
      })
      .sort((a, b) => {
        const aDate = a.amendment_enforcement_date || a.amendment_scheduled_enforcement_date || '';
        const bDate = b.amendment_enforcement_date || b.amendment_scheduled_enforcement_date || '';
        return bDate.localeCompare(aDate);
      });
    if (enforced[0]?.law_revision_id) return enforced[0].law_revision_id;

    return list.find((revision) => (
      revision?.current_revision_status === 'PreviousEnforced' && revision.law_revision_id
    ))?.law_revision_id || '';
  }

  function getLiteLawDataUrl(target, asOf = '') {
    const asOfParam = asOf ? `&asof=${encodeURIComponent(asOf)}` : '';
    return `${LAW_BASE_URL}/api/2/law_data/${encodeURIComponent(target)}?response_format=xml&law_full_text_format=xml${asOfParam}`;
  }

  // Service workers lack DOMParser. Require the same article container as the
  // offline reader, even when the server returned HTTP 200 for a busy page.
  function isNormalLawHtml(text) {
    const markup = text.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
    const section = /<section\s[^>]*>/gi;
    let match;
    while ((match = section.exec(markup))) {
      if (!/\sid\s*=\s*["']?[^\s"'>]*-At_\d/i.test(match[0])) continue;
      const classes = /\sclass\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(match[0]);
      if (!classes || !(classes[1] || classes[2] || classes[3] || '').split(/\s+/).includes('Article')) continue;
      const end = markup.indexOf('</section>', section.lastIndex);
      if (end >= 0 && markup.slice(section.lastIndex, end).replace(/<[^>]*>/g, '').trim()) return true;
    }
    return false;
  }

  async function readCachedLiteLaw(target, cachesApi = global.caches, { allowExpired = false, prefetched } = {}) {
    if (!target || !cachesApi) return null;
    try {
      return await withLawCache(async ({frequency, canUpdate}) => {
        if (frequency === 'always') return null;
        const cache = await cachesApi.open(LITE_LAW_CACHE_NAME);
        const key = getLiteLawDataUrl(target);
        const response = await cache.match(key);
        if (!response) return null;
        const downloadedAt = Number(response.headers.get('x-saved'));
        const days = { daily: 1, weekly: 7, monthly: 30 }[frequency];
        if (!Number.isFinite(downloadedAt) || downloadedAt <= 0 || downloadedAt > Date.now()
            || (!allowExpired && days && Date.now() - downloadedAt >= days * 86400000)) return null;
        if (prefetched?.fromCache && prefetched.cacheTarget === target &&
            prefetched.downloadedAt === downloadedAt && prefetched.cacheDigest &&
            prefetched.cacheDigest === response.headers.get('x-sha256')) {
          if (canUpdate) await touchLawCacheEntry(LITE_LAW_CACHE_NAME, key, response, cachesApi);
          return prefetched;
        }
        const body = await response.text();
        if (await lawCacheDigest(body) !== response.headers.get('x-sha256')) {
          if (canUpdate) await deleteLawCacheEntry(cache, LITE_LAW_CACHE_NAME, key, cachesApi);
          return null;
        }
        const record = JSON.parse(body);
        if (typeof record.xmlText !== 'string' || !record.xmlText.trim()) return null;
        if (canUpdate) await touchLawCacheEntry(LITE_LAW_CACHE_NAME, key, response, cachesApi);
        return { ...record, downloadedAt, cacheDigest: response.headers.get('x-sha256') };
      }, {allowReadOnly: true});
    } catch (_) {
      return null;
    }
  }

  async function readCachedLiteLawXml(target, cachesApi = global.caches) {
    return (await readCachedLiteLaw(target, cachesApi))?.xmlText || '';
  }

  async function discardInvalidLiteLaw(target, record, cachesApi = global.caches) {
    if (!record.cacheDigest) return;
    await withLawCache(async () => {
      const cache = await cachesApi.open(LITE_LAW_CACHE_NAME);
      const key = getLiteLawDataUrl(target);
      const response = await cache.match(key);
      if (response?.headers.get('x-sha256') === record.cacheDigest &&
          Number(response.headers.get('x-saved')) === record.downloadedAt) {
        await deleteLawCacheEntry(cache, LITE_LAW_CACHE_NAME, key, cachesApi);
      }
    });
  }

  async function cacheLiteLawXml(target, xmlText, cachesApi = global.caches, metadata = {}) {
    if (!target || !xmlText || !cachesApi) return;
    await withLawCache(async settings => {
      if (settings.frequency === 'always') return;
      const cache = await cachesApi.open(LITE_LAW_CACHE_NAME);
      const body = new TextEncoder().encode(JSON.stringify({ ...metadata, xmlText }));
      const bytes = body.byteLength;
      const limit = settings.capacity;
      const key = getLiteLawDataUrl(target);
      // A slower tab may finish parsing after a more recent download.
      if (metadata.downloadedAt) {
        if (obsoleteLawCacheWrite(key, metadata.downloadedAt)) return;
        const previous = await cache.match(key);
        const saved = Number(previous?.headers.get('x-saved'));
        if (saved >= metadata.downloadedAt && saved <= Date.now()) return;
      }
      if (bytes > Math.min(limit, 8 * 1024 * 1024)) {
        await trimLawCaches(cache, LITE_LAW_CACHE_NAME, limit, 0, '', cachesApi);
        return;
      }
      await trimLawCaches(cache, LITE_LAW_CACHE_NAME, limit, bytes, key, cachesApi, new Response(body, { headers: {
        'content-type': 'application/json', 'x-saved': String(metadata.downloadedAt || Date.now()),
        'x-accessed': String(Date.now()), 'x-bytes': String(bytes), 'x-sha256': await lawCacheDigest(body),
      } }));
    });
  }

  function openReferencesDb({ openErrorMessage = 'IndexedDB open failed' } = {}) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(REFERENCES_DB_NAME, REFERENCES_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(REFERENCES_LAWS_STORE)) {
          db.createObjectStore(REFERENCES_LAWS_STORE, { keyPath: 'lawId' });
        }
        if (!db.objectStoreNames.contains(REFERENCES_META_STORE)) {
          db.createObjectStore(REFERENCES_META_STORE, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(REFERENCES_BUNDLED_CACHE_STORE)) {
          db.createObjectStore(REFERENCES_BUNDLED_CACHE_STORE, { keyPath: 'lawId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error(openErrorMessage));
    });
  }

  function idbRequest(request, errorMessage = 'IndexedDB request failed') {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error(errorMessage));
    });
  }

  function waitForTransaction(
    tx,
    {
      abortMessage = 'IndexedDB transaction aborted',
      errorMessage = 'IndexedDB transaction failed',
    } = {}
  ) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || new Error(abortMessage));
      tx.onerror = () => reject(tx.error || new Error(errorMessage));
    });
  }

  async function getLawReferencesData(lawId, runtime = global.chrome?.runtime, context, isCurrent = () => true) {
    if (!lawId || !runtime?.sendMessage) return {};
    const api = REVERSE_REFERENCE_SOURCE === 'api';
    const normal = api && !context;
    try {
      if (api && !context) {
        const start = Date.now();
        while (!(context = global.EgovNormalLawContext?.get(lawId))) {
          if (!isCurrent()) return {};
          if (Date.now() - start > 15000) throw new Error('法令ファイルの読み込み完了を確認できませんでした。再読み込み後にお試しください');
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      if (!isCurrent()) return {};
      const response = await runtime.sendMessage({
        type: 'egov-get-imported-law-references',
        lawId, context,
      });
      if (normal) {
        const current = global.EgovNormalLawContext?.get(lawId);
        if (!current || current.downloadedAt !== context.downloadedAt || current.normalRevision !== context.normalRevision
            || current.view !== context.view) throw new Error('表示中の法令が変わりました。もう一度お試しください');
      }
      if (response?.ok && isPlainObject(response.lawReferences)) {
        return response.lawReferences;
      }
      if (api) throw new Error(response?.error || '引用元の取得に失敗しました');
    } catch (error) { if (api) throw error; }
    return {};
  }

  function formatTocArticleNumbers(text) {
    return String(text || '').replace(/[―—–−‐‑－〜~\-]/g, '～').replace(/第([0-9０-９〇零一二三四五六七八九十百千万]+)条((?:の[0-9０-９〇零一二三四五六七八九十百千万]+)*)/g,
      (_, article, branches) => `第${parseJapaneseReferenceNumber(article)}条${branches.replace(/の([^の]+)/g,
        (_, branch) => `の${parseJapaneseReferenceNumber(branch)}`)}`);
  }

  const pendingMemoLayouts = new WeakSet();
  function scheduleHighlightMemoLayout(popup) {
    if (!popup || pendingMemoLayouts.has(popup)) return;
    pendingMemoLayouts.add(popup);
    requestAnimationFrame(() => {
      pendingMemoLayouts.delete(popup);
      if (popup.isConnected) positionHighlightMemoEditor(popup);
    });
  }

  function positionHighlightMemoEditor(popup) {
    const editor = popup.querySelector('.egov-ext-text-highlight-memo-editor.is-visible');
    if (!editor) return;
    const padding = 8;
    const viewportWidth = document.documentElement.clientWidth;
    editor.style.maxWidth = `${Math.max(0, viewportWidth - padding * 2)}px`;
    const popupRect = popup.getBoundingClientRect();
    const width = editor.getBoundingClientRect().width;
    const origin = popupRect.left + popup.clientLeft;
    const preferredLeft = origin + width <= viewportWidth - padding
      ? origin : popupRect.right - popup.clientLeft - width;
    const left = Math.max(padding, Math.min(preferredLeft, viewportWidth - padding - width));
    editor.style.setProperty('--egov-memo-left', `${left - origin}px`);
  }

  function createHighlightHitIndex(rangesByColor, sequenceForRange) {
    const byArticle = new Map();
    const shared = [];
    const articleForNode = (node) => (node instanceof Element ? node : node?.parentElement)
      ?.closest('article.article, section.Article, .law-article');
    for (const [colorKey, ranges] of Object.entries(rangesByColor)) {
      for (const range of ranges) {
        if (!range.startContainer?.isConnected || !range.endContainer?.isConnected) continue;
        const entry = { colorKey, range, sequence: sequenceForRange(range) || 0 };
        const article = articleForNode(range.startContainer);
        if (!article || article !== articleForNode(range.endContainer)) {
          shared.push(entry);
          continue;
        }
        if (!byArticle.has(article)) byArticle.set(article, []);
        byArticle.get(article).push(entry);
      }
    }
    return (clientX, clientY, accepts) => {
      if (!byArticle.size && !shared.length) return null;
      const caret = document.caretPositionFromPoint?.(clientX, clientY);
      const fallback = !caret ? document.caretRangeFromPoint?.(clientX, clientY) : null;
      const node = caret?.offsetNode || fallback?.startContainer;
      const offset = caret?.offset ?? fallback?.startOffset;
      if (!node || !Number.isInteger(offset)) return null;
      let best = null;
      for (const candidates of [byArticle.get(articleForNode(node)) || [], shared]) {
        for (const entry of candidates) {
          if ((best && entry.sequence <= best.sequence) || (accepts && !accepts(entry.range))) continue;
          try {
            if (entry.range.comparePoint(node, offset) !== 0) continue;
            if (Array.from(entry.range.getClientRects()).some(rect =>
              clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom)) {
              best = entry;
            }
          } catch (_) {
            // The caret and range can briefly belong to different DOM trees.
          }
        }
      }
      return best;
    };
  }

  async function saveUserData(operation) {
    const reply = await chrome.runtime.sendMessage({ type: 'egov-save-user-data', operation });
    if (!reply?.ok) throw Object.assign(new Error(reply?.error || '保存に失敗しました'), reply?.details);
    return reply.result;
  }

  function initializeMemoInput(input, memo) {
    // maxlength applies to user input. Assign the full imported text programmatically.
    input.value = memo;
    if (input.value.length < input.maxLength) return;
    const hint = input.parentElement.querySelector('.egov-ext-text-highlight-memo-hint');
    if (!hint) return;
    const original = hint.textContent;
    const updateHint = () => {
      hint.textContent = input.value.length >= input.maxLength
        ? '手入力は2,000文字までです。本文を短くすると追記できます。'
        : original;
    };
    updateHint();
    input.addEventListener('input', updateHint);
  }

  global.EgovShared = Object.freeze({
    initializeMemoInput,
    saveUserData,
    formatTocArticleNumbers,
    REVERSE_REFERENCE_SOURCE,
    restoreHighlightUnion,
    textHighlightQuoteMatches,
    recoverTextHighlightQuoteRange,
    readTextHighlightStorage,
    showTextHighlightLoadFailure,
    NORMAL_RESPONSE_CACHE_FREQUENCY_KEY,
    normalizeNormalResponseCacheFrequency,
    NORMAL_RESPONSE_CACHE_LIMITS,
    normalizeNormalResponseCacheCapacity,
    LAW_BASE_URL,
    REFERENCES_BUNDLED_CACHE_STORE,
    REFERENCES_CURRENT_META_KEY,
    REFERENCES_DB_NAME,
    REFERENCES_DB_VERSION,
    REFERENCES_LAWS_STORE,
    REFERENCES_META_STORE,
    REVERSE_REFERENCE_SCOPE_KEY,
    canCacheLawReferences,
    shouldPrefetchLawReferences,
    applyReferenceLinksInBatches,
    buildLawUrl,
    buildProvisionCopyPayload,
    cacheLiteLawXml,
    discardInvalidLiteLaw,
    readCachedLiteLaw,
    isNormalLawHtml,
    withLawCache,
    trimLawCaches,
    obsoleteLawCacheWrite,
    putLawCacheEntry,
    deleteLawCacheEntry,
    touchLawCacheEntry,
    lawCacheDigest,
    canonicalizeReferenceTargetKey,
    cleanLawNameForSearch,
    usableLawName,
    cloneDefinitionPatterns,
    collectInternalLawReferences,
    collectInternalLawReferencesAsync,
    mergeLawReferencesAsync,
    mergeChangedLawReferencesAsync,
    runReferenceWork,
    collectSearchTextSegments,
    configureReferenceClickable,
    positionHighlightMemoEditor,
    scheduleHighlightMemoLayout,
    createHighlightHitIndex,
    DEFINITION_PATTERNS,
    escapeHtml,
    extractInlineAliasDefinition,
    extractLaws,
    extractTermBeforeParentheticalDefinition,
    formatArticleNumber,
    formatLawNameHtml,
    formatProvisionNumber,
    formatProvisionSourcePath,
    formatProvisionSourcePathFromEgovUrl,
    findCurrentLawRevisionId,
    getJapanDateString,
    getLawReferencesData,
    getReferenceTargetKeyFromEgovUrl,
    getLiteLawDataUrl,
    getLawFields,
    pageFavoriteFields,
    lawTypeFromId,
    getReferenceDomParts,
    getReverseReferenceScopeFlags,
    getNormalizedTextSignature,
    getTextRangeClientRects,
    getTextRangeText,
    idbRequest,
    isAllowedDefinitionBoundaryChar,
    isJapaneseWordChar,
    isPlainObject,
    isTermBoundarySafe,
    normalizeLawNameForCopy,
    normalizeReverseReferenceScope,
    openReferencesDb,
    parseProvisionHash,
    parseJapaneseReferenceNumber,
    parseProvisionPathFromEgovUrl,
    rangeFromSearchOffsets,
    rangeFromNormalizedTextAnchorOffsets,
    rangeFromTextAnchorOffsets,
    readCachedLiteLawXml,
    searchLawsByTitle,
    createLawSearch,
    updateLawCatalog,
    sortReferenceSources,
    splitReferenceTargetKey,
    mergeLawReferences,
    stripPriorDefinitionParentheses,
    waitForTransaction,
  });
})(globalThis);
