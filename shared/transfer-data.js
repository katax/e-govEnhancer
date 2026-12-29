(function (global) {
  'use strict';
  const FAVORITES_EXPORT_TYPE = 'egov-extension-favorites';
  const FAVORITES_EXPORT_VERSION = 1;
  const FAVORITES_MAX = 50;
  const TEXT_HIGHLIGHTS_EXPORT_TYPE = 'egov-extension-text-highlights';
  const TEXT_HIGHLIGHTS_EXPORT_VERSION = 1;
  const TEXT_HIGHLIGHTS_RECORD_LIMIT = 10000;
  const TEXT_HIGHLIGHTS_COLORS = new Set(['yellow', 'pink', 'green']);
  const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isNonEmptyString = value => typeof value === 'string' && value.trim().length > 0;
  function isTextHighlightLawId(value) {
    return /^[0-9A-Z]{12,20}$/.test(String(value || ''));
  }

  function sanitizeTextHighlightRecord(raw, path) {
    if (!isPlainObject(raw)) throw new Error(`${path} がオブジェクトではありません。`);

    const id = String(raw.id || '');
    const color = String(raw.c || '');
    const anchorId = String(raw.a || '');
    const start = Number(raw.s);
    const end = Number(raw.e);
    const length = Number(raw.l);
    if (!id || id.length > 80) throw new Error(`${path}.id が不正です。`);
    if (!TEXT_HIGHLIGHTS_COLORS.has(color)) throw new Error(`${path}.c が不正です。`);
    if (!anchorId || anchorId.length > 500) throw new Error(`${path}.a が不正です。`);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(length) ||
        start < 0 || end <= start || length <= 0) {
      throw new Error(`${path} の範囲情報が不正です。`);
    }
    const stringFields = [
      ['h', 120, false], ['k', 100, false], ['q', 256, true], ['z', 128, false],
      ['p', 32, false], ['n', 32, false], ['m', Infinity, false],
    ];
    for (const [field, maxLength, required] of stringFields) {
      if (typeof raw[field] !== 'string' || (required && !raw[field]) || raw[field].length > maxLength) {
        throw new Error(`${path}.${field} が不正です。`);
      }
    }
    if (!Number.isFinite(raw.t) || raw.t < 0) throw new Error(`${path}.t が不正です。`);
    const hasPortableRange = raw.u !== undefined || raw.v !== undefined || raw.x !== undefined ||
      raw.y !== undefined || raw.f !== undefined;
    if (!hasPortableRange ||
        typeof raw.u !== 'string' || !raw.u || raw.u.length > 120 ||
         typeof raw.v !== 'string' || !raw.v || raw.v.length > 120 ||
         !Number.isSafeInteger(raw.x) || raw.x < 0 ||
         !Number.isSafeInteger(raw.y) || raw.y <= 0 ||
         raw.f !== 2 ||
         !(raw.w === undefined || (typeof raw.w === 'string' && raw.w.length <= 32))) {
      throw new Error(`${path} のモード共有用範囲情報が不正です。`);
    }

    const sanitized = {
      id,
      c: color,
      a: anchorId,
      h: raw.h,
      k: raw.k,
      s: start,
      e: end,
      l: length,
      q: raw.q,
      z: raw.z,
      p: raw.p,
      n: raw.n,
      m: raw.m,
      t: raw.t,
    };
    if (hasPortableRange) {
      sanitized.u = raw.u;
      sanitized.v = raw.v;
      sanitized.x = raw.x;
      sanitized.y = raw.y;
      sanitized.f = 2;
      if (raw.w) sanitized.w = raw.w;
    }
    if (raw.sources !== undefined) {
      if (!Array.isArray(raw.sources) || raw.sources.some(source =>
        !isNonEmptyString(source?.id) || source.id.length > 80 || !Number.isFinite(source.t) || source.t < 0)) {
        throw new Error(path + ' の統合元情報が不正です。');
      }
      sanitized.sources = raw.sources.map(({id, t}) => ({id, t}));
    }
    if (raw.parts !== undefined) {
      if (!Array.isArray(raw.parts) || raw.parts.length < 2) throw new Error(path + ' の結合範囲が不正です。');
      sanitized.parts = raw.parts.map(part => {
        if (!isPlainObject(part) || part.parts !== undefined) throw new Error(path + ' の結合範囲が不正です。');
        const checked = sanitizeTextHighlightRecord({ ...sanitized, ...part, sources: undefined, m: '' }, path);
        return quotePart(checked);
      });
    }
    return sanitized;
  }

  function validateTextHighlightsImport(raw) {
    if (!isPlainObject(raw)) throw new Error('JSON のトップレベルがオブジェクトではありません。');
    if (raw.type !== TEXT_HIGHLIGHTS_EXPORT_TYPE) {
      throw new Error('メモとハイライトのエクスポートファイルではありません。');
    }
    if (raw.version !== TEXT_HIGHLIGHTS_EXPORT_VERSION) {
      throw new Error(`対応していないバージョンです: ${String(raw.version)}`);
    }
    if (!isPlainObject(raw.laws)) throw new Error('laws がオブジェクトではありません。');

    const laws = {};
    let highlightCount = 0;
    let memoCount = 0;
    for (const [lawId, rawRecords] of Object.entries(raw.laws)) {
      if (!isTextHighlightLawId(lawId)) throw new Error(`法令IDが不正です: ${lawId}`);
      if (!Array.isArray(rawRecords)) throw new Error(`laws.${lawId} が配列ではありません。`);
      if (rawRecords.length > TEXT_HIGHLIGHTS_RECORD_LIMIT) {
        throw new Error(`${lawId} のハイライトは最大 ${TEXT_HIGHLIGHTS_RECORD_LIMIT} 件までです。`);
      }
      const ids = new Set();
      const records = rawRecords.map((record, index) => {
        const sanitized = sanitizeTextHighlightRecord(record, `laws.${lawId}[${index}]`);
        if (ids.has(sanitized.id)) throw new Error(`${lawId} に重複したハイライトIDがあります。`);
        ids.add(sanitized.id);
        if (sanitized.m) memoCount += 1;
        return sanitized;
      });
      if (records.length) laws[lawId] = records;
      highlightCount += records.length;
    }

    return {
      type: TEXT_HIGHLIGHTS_EXPORT_TYPE,
      version: TEXT_HIGHLIGHTS_EXPORT_VERSION,
      exportedAt: typeof raw.exportedAt === 'string' ? raw.exportedAt : '',
      laws,
      summary: { lawCount: Object.keys(laws).length, highlightCount, memoCount },
    };
  }

  function buildTextHighlightsSummary(summary = {}) {
    return [
      `法令 ${summary.lawCount || 0} 件`,
      `ハイライト ${summary.highlightCount || 0} 件`,
      `メモ ${summary.memoCount || 0} 件`,
    ].join(' / ');
  }

  function sanitizeFavoriteRecord(raw, index, folderIds) {
    if (!isPlainObject(raw)) {
      throw new Error(`favorites[${index}] がオブジェクトではありません。`);
    }
    if (!isNonEmptyString(raw.lawId)) {
      throw new Error(`favorites[${index}].lawId が不正です。`);
    }
    if (!isNonEmptyString(raw.lawName)) {
      throw new Error(`favorites[${index}].lawName が不正です。`);
    }
    if (typeof raw.lawNum !== 'string') {
      throw new Error(`favorites[${index}].lawNum が文字列ではありません。`);
    }
    if (typeof raw.lawType !== 'string') {
      throw new Error(`favorites[${index}].lawType が文字列ではありません。`);
    }
    if (!(raw.folderId === null || raw.folderId === undefined || isNonEmptyString(raw.folderId))) {
      throw new Error(`favorites[${index}].folderId が不正です。`);
    }
    if (raw.folderId && !folderIds.has(raw.folderId)) {
      throw new Error(`favorites[${index}].folderId が存在しないフォルダを参照しています。`);
    }
    if (!(raw.lastScrollTop === undefined || (Number.isFinite(raw.lastScrollTop) && raw.lastScrollTop >= 0))) {
      throw new Error(`favorites[${index}].lastScrollTop が不正です。`);
    }
    if (!(raw.lastArticleKey === undefined || isNonEmptyString(raw.lastArticleKey))) {
      throw new Error(`favorites[${index}].lastArticleKey が不正です。`);
    }
    if (!(raw.lastArticleOffset === undefined ||
      (Number.isFinite(raw.lastArticleOffset) && raw.lastArticleOffset >= 0 && raw.lastArticleOffset <= 1))) {
      throw new Error(`favorites[${index}].lastArticleOffset が不正です。`);
    }

    const favorite = {
      lawId: raw.lawId.trim(),
      lawName: raw.lawName.trim(),
      lawNum: raw.lawNum,
      lawType: raw.lawType,
      folderId: raw.folderId ? raw.folderId.trim() : null,
    };

    if (raw.shortcut !== undefined && raw.shortcut !== '') {
      if (typeof raw.shortcut !== 'string' || !/^[A-Za-z0-9]{1,5}$/.test(raw.shortcut)) {
        throw new Error(`favorites[${index}].shortcut は半角英数字1〜5文字で指定してください。`);
      }
      favorite.shortcut = raw.shortcut.toUpperCase();
    }

    if (raw.lastScrollTop !== undefined) {
      favorite.lastScrollTop = Math.round(raw.lastScrollTop);
    }
    if (raw.lastArticleKey !== undefined) {
      favorite.lastArticleKey = raw.lastArticleKey.trim();
      favorite.lastArticleOffset = raw.lastArticleOffset === undefined ? 0 : raw.lastArticleOffset;
    }

    return favorite;
  }

  function sanitizeFolderRecord(raw, index) {
    if (!isPlainObject(raw)) {
      throw new Error(`favFolders[${index}] がオブジェクトではありません。`);
    }
    if (!isNonEmptyString(raw.id)) {
      throw new Error(`favFolders[${index}].id が不正です。`);
    }
    if (!isNonEmptyString(raw.name)) {
      throw new Error(`favFolders[${index}].name が不正です。`);
    }
    return {
      id: raw.id.trim(),
      name: raw.name.trim(),
    };
  }

  function sanitizeFolderCollapsed(raw, folderIds) {
    if (raw === undefined) return {};
    if (!isPlainObject(raw)) {
      throw new Error('folderCollapsed がオブジェクトではありません。');
    }

    const normalized = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key !== '__uncat__' && !folderIds.has(key)) {
        throw new Error(`folderCollapsed.${key} が存在しないフォルダを参照しています。`);
      }
      if (typeof value !== 'boolean') {
        throw new Error(`folderCollapsed.${key} が真偽値ではありません。`);
      }
      normalized[key] = value;
    }
    return normalized;
  }

  function validateFavoritesImport(raw) {
    if (!isPlainObject(raw)) {
      throw new Error('JSON のトップレベルがオブジェクトではありません。');
    }
    if (raw.type !== FAVORITES_EXPORT_TYPE) {
      throw new Error('この拡張機能のエクスポートファイルではありません。');
    }
    if (raw.version !== FAVORITES_EXPORT_VERSION) {
      throw new Error(`対応していないバージョンです: ${String(raw.version)}`);
    }
    if (!Array.isArray(raw.favorites)) {
      throw new Error('favorites が配列ではありません。');
    }
    if (!Array.isArray(raw.favFolders)) {
      throw new Error('favFolders が配列ではありません。');
    }
    if (raw.favorites.length > FAVORITES_MAX) {
      throw new Error(`favorites は最大 ${FAVORITES_MAX} 件までです。`);
    }

    const favFolders = raw.favFolders.map((folder, index) => sanitizeFolderRecord(folder, index));
    const folderIds = new Set();
    for (const folder of favFolders) {
      if (folderIds.has(folder.id)) {
        throw new Error(`favFolders に重複した id があります: ${folder.id}`);
      }
      folderIds.add(folder.id);
    }

    const favorites = raw.favorites.map((favorite, index) => sanitizeFavoriteRecord(favorite, index, folderIds));
    const shortcuts = new Set();
    for (const favorite of favorites) {
      if (!favorite.shortcut) continue;
      if (shortcuts.has(favorite.shortcut)) throw new Error(`起動ショートカットが重複しています: ${favorite.shortcut}`);
      shortcuts.add(favorite.shortcut);
    }
    const lawIds = new Set();
    for (const favorite of favorites) {
      if (lawIds.has(favorite.lawId)) {
        throw new Error(`favorites に重複した lawId があります: ${favorite.lawId}`);
      }
      lawIds.add(favorite.lawId);
    }

    const folderCollapsed = sanitizeFolderCollapsed(raw.folderCollapsed, folderIds);
    const exportedAt = typeof raw.exportedAt === 'string' ? raw.exportedAt : '';

    return {
      type: FAVORITES_EXPORT_TYPE,
      version: FAVORITES_EXPORT_VERSION,
      exportedAt,
      favorites,
      favFolders,
      folderCollapsed,
    };
  }

  function mergeFavoritesImport(current, incoming, { overwriteShortcut = false, overwriteFolder = false } = {}) {
    const local = validateFavoritesImport(current);
    const imported = validateFavoritesImport(incoming);
    const folders = local.favFolders.map(folder => ({ ...folder }));
    const ids = new Set(folders.map(folder => folder.id));
    const remap = new Map();
    const collapsed = new Map(Object.entries(local.folderCollapsed));
    for (const folder of imported.favFolders) {
      const existing = folders.find(item => item.id === folder.id && item.name === folder.name)
        || folders.find(item => item.name === folder.name);
      if (existing) { remap.set(folder.id, existing.id); continue; }
      let id = folder.id, suffix = 1;
      while (ids.has(id)) id = `${folder.id}-import-${suffix++}`;
      ids.add(id);
      folders.push({ id, name: folder.name });
      remap.set(folder.id, id);
      if (Object.hasOwn(imported.folderCollapsed, folder.id)) collapsed.set(id, imported.folderCollapsed[folder.id]);
    }
    if (!collapsed.has('__uncat__') && Object.hasOwn(imported.folderCollapsed, '__uncat__')) {
      collapsed.set('__uncat__', imported.folderCollapsed.__uncat__);
    }
    const favorites = new Map(local.favorites.map(favorite => [favorite.lawId, favorite]));
    for (const favorite of imported.favorites) {
      const existing = favorites.get(favorite.lawId);
      if (existing) {
        if (overwriteShortcut) {
          if (favorite.shortcut) existing.shortcut = favorite.shortcut;
          else delete existing.shortcut;
        }
        if (overwriteFolder) existing.folderId = favorite.folderId ? remap.get(favorite.folderId) : null;
      } else favorites.set(favorite.lawId, {
        ...favorite, folderId: favorite.folderId ? remap.get(favorite.folderId) : null,
      });
    }
    if (favorites.size > FAVORITES_MAX) throw new Error(`マージするとお気に入りが${favorites.size}件になります。上限は${FAVORITES_MAX}件です。現在のデータは変更していません。`);
    return validateFavoritesImport({ ...local, favorites: [...favorites.values()], favFolders: folders,
      folderCollapsed: Object.fromEntries(collapsed) });
  }

  // Compare portable article/paragraph coordinates, including numbered branches.
  const provisionOrder = new Intl.Collator('ja', { numeric: true });
  function point(key, offset) {
    const split = key.lastIndexOf('::');
    const scope = split < 0 ? '' : key.slice(0, split);
    const parts = key.slice(split < 0 ? 0 : split + 2).split('.');
    return { scope, parts, offset };
  }

  function comparePoint(a, b) {
    if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
    for (let i = 0; i < Math.max(a.parts.length, b.parts.length); i++) {
      const delta = provisionOrder.compare(a.parts[i] || '', b.parts[i] || '');
      if (delta) return delta;
    }
    return a.offset - b.offset;
  }

  function quotePart({ u, v, x, y, q, z, l, w }) {
    return { u, v, x, y, q, z, l, ...(w ? { w } : {}) };
  }

  function sourceVersions(records) {
    const versions = new Map();
    for (const record of records) {
      // A merged record's own timestamp is not the revision of its original source.
      const originals = record.sources?.length ? record.sources : [record];
      for (const {id, t} of originals) {
        versions.set(id, Math.max(versions.get(id) || 0, t));
      }
    }
    return [...versions].map(([id, t]) => ({id, t}));
  }

  // Older exports have no provenance. A blank line is also the legacy merge separator.
  const mayBeMerged = record => record.sources?.length || record.parts || record.m.includes('\n\n');

  const sameRange = (a, b) => a.u === b.u && a.v === b.v && a.x === b.x && a.y === b.y;

  // Link candidates both by overlapping positions and by the original note they update.
  function resolvePartialGroups(lawId, merged, additions, interval, byStart, resolve, stats, owners) {
    const entries = [...merged.values()].map(interval);
    const originals = new Map(entries.map(entry => [entry.record.id, entry]));
    for (const record of additions) entries.push({ ...interval(record), incoming: true });
    entries.sort(byStart);
    const root = entry => {
      while (entry.parent) {
        entry.parent = entry.parent.parent || entry.parent;
        entry = entry.parent;
      }
      return entry;
    };
    const link = (a, b) => {
      const left = root(a), right = root(b);
      if (left !== right) right.parent = left;
    };
    let furthest;
    for (const entry of entries) {
      if (furthest && comparePoint(entry.start, furthest.end) < 0) link(furthest, entry);
      if (!furthest || comparePoint(entry.end, furthest.end) > 0) furthest = entry;
      const owner = entry.incoming && owners.get(entry.record.id);
      if (owner) link(originals.get(owner.id), entry);
    }
    const groups = new Map();
    for (const entry of entries) {
      const key = root(entry);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    const handled = new Set();
    for (const group of groups.values()) {
      const current = group.filter(e => !e.incoming).map(e => e.record);
      const incoming = group.filter(e => e.incoming).map(e => e.record);
      if (!current.length || !incoming.length) continue;
      const first = group[0];
      const updates = incoming.filter(record => owners.has(record.id));
      if (!updates.length && group.every(e => sameRange(e.record, first.record))) continue;
      if (group.length === 2 && updates.length && !mayBeMerged(current[0])) {
        merged.set(incoming[0].id, incoming[0]);
        handled.add(incoming[0].id);
        continue;
      }
      let last = first;
      let disconnected = false;
      let previousIncomingEnd;
      let incomingOverlap = false;
      for (const entry of group) {
        if (comparePoint(entry.start, last.end) > 0) disconnected = true;
        if (comparePoint(entry.end, last.end) > 0) last = entry;
        if (entry.incoming) {
          if (previousIncomingEnd && comparePoint(entry.start, previousIncomingEnd) < 0) incomingOverlap = true;
          previousIncomingEnd = entry.end;
        }
      }
      const texts = [];
      for (const { m } of [...current, ...incoming]) {
        if (m && !texts.some(text => ('\n\n' + text + '\n\n').includes('\n\n' + m + '\n\n'))) texts.push(m);
      }
      const memo = texts.join('\n\n');
      const choice = resolve?.({ lawId, current, incoming, memo, disconnected, incomingOverlap }) || 'current';
      for (const record of incoming) handled.add(record.id);
      if (choice === 'current') {
        stats.skipped += incoming.length;
        continue;
      }
      for (const record of current) merged.delete(record.id);
      if (choice === 'incoming' && !incomingOverlap) {
        for (const record of incoming) merged.set(record.id, record);
        stats.replaced = (stats.replaced || 0) + current.length;
        continue;
      }
      if (choice !== 'union' || disconnected) throw new Error('結合の選択が不正です。');
      const base = current[0];
      const parts = group.flatMap(({record}) => record.parts || [quotePart(record)]);
      const result = { ...first.record, sources: sourceVersions([...current, ...incoming]), id: base.id, c: base.c, m: memo, parts,
        v: last.record.v, y: last.record.y, n: last.record.n,
        z: last.record.z || last.record.q.slice(-128), t: Date.now() };
      // For containment the outer quote alone fully describes the result.
      if (first === last) {
        Object.assign(result, quotePart(first.record));
        if (first.record.parts) result.parts = first.record.parts;
        else delete result.parts;
      } else {
        delete result.w;
        if (result.u === result.v) result.l = result.y - result.x;
      }
      // A complete quote is available for short selections inside one paragraph.
      if (result.parts && result.u === result.v && result.l <= 256) {
        const chars = [];
        let compatible = true;
        for (const part of parts) {
          if (part.u !== result.u || part.v !== result.v || part.y - part.x !== part.q.length) {
            compatible = false;
            break;
          }
          for (let j = 0; j < part.q.length; j++) {
            const at = part.x - result.x + j;
            if (chars[at] !== undefined && chars[at] !== part.q[j]) compatible = false;
            chars[at] = part.q[j];
          }
        }
        if (compatible && chars.join('').length === result.l) {
          result.q = chars.join('');
          result.z = '';
          delete result.parts;
        }
      }
      merged.set(base.id, result);
      stats.joined++;
    }
    return additions.filter(record => !handled.has(record.id));
  }

  function mergeTextHighlightsImport(current, incoming, stats = {}, resolve = null) {
    Object.assign(stats, { joined: 0, skipped: 0 });
    const local = validateTextHighlightsImport(current);
    const imported = validateTextHighlightsImport(incoming);
    const laws = { ...local.laws };
    for (const [lawId, records] of Object.entries(imported.laws)) {
      const merged = new Map((laws[lawId] || []).map(record => [record.id, record]));
      const additions = [];
      const owners = new Map();
      const sources = new Map();
      for (const owner of merged.values()) {
        for (const source of owner.sources || []) sources.set(source.id, { owner, t: source.t });
      }
      for (const record of records) {
        const existing = merged.get(record.id);
        const source = sources.get(record.id);
        if (source && record.t <= source.t) continue;
        if (existing && (!source || record.sources?.length) && record.t <= existing.t) continue;
        const owner = existing || source?.owner;
        if (owner && record.t === owner.t && sameRange(record, owner) &&
            owner.m === record.m && owner.c === record.c) continue;
        if (owner && !source && !mayBeMerged(owner) && sameRange(owner, record)) {
          merged.set(record.id, record);
          continue;
        }
        if (owner) owners.set(record.id, owner);
        additions.push(record);
      }

      const interval = record => ({
        record, start: point(record.u, record.x), end: point(record.v, record.y),
      });
      const byStart = (a, b) => comparePoint(a.start, b.start);
      const remaining = resolve || owners.size
        ? resolvePartialGroups(lawId, merged, additions, interval, byStart, resolve, stats, owners)
        : additions;
      const existing = [...merged.values()].map(interval).sort(byStart);
      let cursor = 0;
      let furthest = null;
      let lastAdded = null;
      // Sweep both lists in document order. Existing ranges always take priority.
      for (const candidate of remaining.map(interval).sort(byStart)) {
        const { start, end, record } = candidate;
        if (start.scope !== end.scope || comparePoint(start, end) >= 0) {
          stats.skipped++;
          continue;
        }
        while (cursor < existing.length && comparePoint(existing[cursor].start, start) <= 0) {
          const entry = existing[cursor++];
          if (!furthest || comparePoint(entry.end, furthest.end) > 0) furthest = entry;
        }
        const hit = furthest && comparePoint(furthest.end, start) > 0 ? furthest
          : lastAdded && comparePoint(lastAdded.end, start) > 0 ? lastAdded : null;
        if (hit) {
          const target = hit.record;
          if (target.u !== record.u || target.v !== record.v || target.x !== record.x || target.y !== record.y) {
            stats.skipped++;
            continue;
          }
          const separator = '\n\n';
          if (!record.m || (separator + target.m + separator).includes(separator + record.m + separator)) continue;
          const memo = target.m ? target.m + separator + record.m : record.m;
          target.sources = sourceVersions([target, record]);
          target.m = memo;
          target.t = Math.max(Date.now(), target.t, record.t);
          stats.joined++;
        } else if (cursor < existing.length && comparePoint(existing[cursor].start, end) < 0) {
          stats.skipped++;
        } else {
          merged.set(record.id, record);
          lastAdded = candidate;
        }
      }
      laws[lawId] = [...merged.values()].sort((a, b) => b.t - a.t);
    }
    return validateTextHighlightsImport({ ...local, laws });
  }

  global.EgovTransferData = { isTextHighlightLawId, validateFavoritesImport, validateTextHighlightsImport,
    buildTextHighlightsSummary, mergeFavoritesImport, mergeTextHighlightsImport };
})(globalThis);
