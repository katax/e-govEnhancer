// All writers use this queue, including imports that span multiple laws.
(() => {
  const storage = chrome.storage.local;
  const prefix = 'textHighlights:v1:';
  let tail = Promise.resolve();

  async function read(keys) {
    try {
      return await storage.get(keys);
    } catch {
      await new Promise(resolve => setTimeout(resolve, 250));
      return storage.get(keys);
    }
  }

  async function save(operation) {
    if (operation.kind === 'highlights') {
      const { storageKey, changes, deleted } = operation;
      if (!storageKey.startsWith(prefix) || storageKey.length === prefix.length) throw new Error('法令IDが不正です');
      const { [storageKey]: records = [] } = await read(storageKey);
      if (!Array.isArray(records)) throw new Error('保存済みメモを読み込めません');
      const merged = new Map(records.map(record => [record.id, record]));
      if (merged.size !== records.length || records.some(record => !record.id)) throw new Error('保存済みメモのIDが不正です');
      for (const id of deleted) merged.delete(id);
      for (const record of changes) merged.set(record.id, record);
      if (merged.size) await storage.set({ [storageKey]: [...merged.values()].sort((a, b) => b.t - a.t) });
      else await storage.remove(storageKey);
      return;
    }
    const transfer = globalThis.EgovTransferData;
    if (operation.kind === 'importHighlights') {
      const { merge, incoming } = operation;
      const stored = await read(null);
      const laws = Object.fromEntries(Object.entries(stored)
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => [key.slice(prefix.length), value]));
      const stats = {};
      const conflicts = [];
      const choices = operation.choices || [];
      const result = merge ? transfer.mergeTextHighlightsImport({ ...incoming, laws }, incoming, stats, conflict => {
        const decision = choices[conflicts.length];
        conflicts.push(conflict);
        if (!decision) return 'current';
        if (JSON.stringify(decision.current) !== JSON.stringify(conflict.current)) {
          throw new Error('確認中にメモが変更されました。もう一度読み込んでください。');
        }
        return decision.choice;
      })
        : transfer.validateTextHighlightsImport(incoming);
      if (merge && choices.length !== conflicts.length) {
        if (choices.length) throw new Error('重複範囲が変わりました。もう一度読み込んでください。');
        return { conflicts };
      }
      const items = {};
      for (const [id, records] of Object.entries(result.laws)) {
        if (!merge || Object.hasOwn(incoming.laws, id)) items[prefix + id] = records;
      }
      if (Object.keys(items).length) await storage.set(items);
      if (!merge) {
        const obsolete = Object.keys(laws).filter(id => !result.laws[id]).map(id => prefix + id);
        if (obsolete.length) await storage.remove(obsolete);
      }
      return { summary: result.summary, stats };
    }
    if (operation.kind === 'shortcut') {
      return globalThis.EgovApp.saveLawShortcut(operation.lawId, operation.value, storage, operation);
    }
    if (operation.kind === 'importFavorites') {
      const { merge, incoming, mergeOptions } = operation;
      const current = await read({ favorites: [], favFolders: [], folderCollapsed: {} });
      const result = merge ? transfer.mergeFavoritesImport({ ...incoming, ...current }, incoming, mergeOptions)
        : transfer.validateFavoritesImport(incoming);
      const { favorites, favFolders, folderCollapsed } = result;
      await storage.set({ favorites, favFolders, folderCollapsed });
      return result;
    }
    if (operation.kind === 'favorite') {
      const { lawId, record, position, move, removeFolder, enabled } = operation;
      let { favorites = [], favFolders = [] } = await read(['favorites', 'favFolders']);
      const index = favorites.findIndex(item => item.lawId === lawId);
      if (removeFolder) {
        favFolders = favFolders.filter(folder => folder.id !== removeFolder);
        favorites = operation.removeContents
          ? favorites.filter(item => item.folderId !== removeFolder)
          : favorites.map(item => item.folderId === removeFolder ? { ...item, folderId: null } : item);
        await storage.set({ favorites, favFolders });
        return;
      }
      if (!lawId) throw new Error('法令IDが不正です');
      if (position) {
        if (index < 0) return;
        Object.assign(favorites[index], position);
      } else if (move) {
        if (index < 0) return;
        const item = favorites[index];
        item.folderId = move.folderId;
        if (move.targetId && favorites.some(entry => entry.lawId === move.targetId)) {
          favorites.splice(index, 1);
          const target = favorites.findIndex(entry => entry.lawId === move.targetId);
          favorites.splice(target + (move.before ? 0 : 1), 0, item);
        }
      } else if (enabled && index < 0 && record?.lawId === lawId) {
        favorites.unshift(record);
        if (favorites.length > 50) favorites.length = 50;
      } else if (enabled === false && index >= 0) favorites.splice(index, 1);
      else return favorites;
      await storage.set({ favorites });
      return favorites;
    }
    throw new Error('保存操作が不正です');
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'egov-save-user-data') return;
    const task = tail.then(() => save(message.operation));
    tail = task.catch(() => {});
    task.then(result => respond({ ok: true, result }), error => respond({
      ok: false, error: error.message, details: { code: error.code, conflicts: error.conflicts },
    }));
    return true;
  });
})();
