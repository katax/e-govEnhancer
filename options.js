document.addEventListener('DOMContentLoaded', async () => {
  const extensionVersion = document.getElementById('extensionVersion');
  if (extensionVersion && chrome.runtime?.getManifest) {
    extensionVersion.textContent = `バージョン ${chrome.runtime.getManifest().version}`;
  }

  const googleDriveSyncCard = document.getElementById('googleDriveSyncCard');
  // 一般公開版ではGoogle Drive同期を停止し、manifestからidentity / OAuth関連設定も外している。
  // APIクォータ、プライバシー説明、認証運用を整えて再公開する場合は、background.jsの機能フラグと
  // manifestの権限・OAuth設定・Google APIホスト権限も併せて戻すこと。
  const GOOGLE_DRIVE_SYNC_OPTIONS_VISIBLE = false;
  googleDriveSyncCard.hidden = !GOOGLE_DRIVE_SYNC_OPTIONS_VISIBLE;

  const smoothToggle = document.getElementById('smoothScrollToggle');
  const refreshCatalog = document.getElementById('refreshLawCatalog');
  const catalogStatus = document.getElementById('lawCatalogStatus');
  function displayCatalogInfo({ count, lastFull, lastDelta }) {
    const updated = Math.max(lastFull || 0, lastDelta || 0);
    document.getElementById('lawCatalogCount').textContent = (count || 0).toLocaleString('ja-JP') + '件';
    document.getElementById('lawCatalogUpdated').textContent = updated ? new Date(updated).toLocaleString('ja-JP') : '未取得';
  }
  chrome.runtime.sendMessage({ type: 'egov-law-catalog-info' }).then(displayCatalogInfo)
    .catch(() => {
      document.getElementById('lawCatalogCount').textContent = '不明';
      document.getElementById('lawCatalogUpdated').textContent = '不明';
      catalogStatus.textContent = '取得状況を読み込めませんでした。';
    });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.lawCatalogSummary?.newValue) displayCatalogInfo(changes.lawCatalogSummary.newValue);
  });
  refreshCatalog.addEventListener('click', async () => {
    refreshCatalog.disabled = true;
    catalogStatus.textContent = '法令一覧を取得しています…';
    try {
      if (!await globalThis.EgovShared.updateLawCatalog({ force: true })) throw Error();
      displayCatalogInfo(await chrome.runtime.sendMessage({ type: 'egov-law-catalog-info' }));
      catalogStatus.textContent = '法令一覧を更新しました。';
    } catch {
      catalogStatus.textContent = '全件取得に失敗しました。時間をおいて再度お試しください。';
    } finally {
      refreshCatalog.disabled = false;
    }
  });
  const liteModeDefaultToggle = document.getElementById('liteModeDefaultToggle');
  const hideLawSidebarDefaultToggle = document.getElementById('hideLawSidebarDefaultToggle');
  const readingModeDefaultToggle = document.getElementById('readingModeDefaultToggle');
  const sectionHeaderToggles = {
    sectionHeaderColorEnabled: document.getElementById('sectionHeaderColorToggle'),
    sectionHeaderStickyEnabled: document.getElementById('sectionHeaderStickyToggle'),
  };
  const cacheCapacityInput = document.getElementById('normalResponseCacheCapacity');
  const cacheCapacityStatus = document.getElementById('normalResponseCacheCapacityStatus');
  const cacheFrequencySelect = document.getElementById('normalResponseCacheFrequency');
  const cacheFrequencyStatus = document.getElementById('normalResponseCacheFrequencyStatus');
  const textHighlightsEnabledToggle = document.getElementById('textHighlightsEnabledToggle');
  const lawRefClickToggle = document.getElementById('lawRefClickToggle');
  const lawRefHoverPopupToggle = document.getElementById('lawRefHoverPopupToggle');
  const lawRefHoverPopupRow = document.getElementById('lawRefHoverPopupRow');
  const lawRefOtherLawPopupToggle = document.getElementById('lawRefOtherLawPopupToggle');
  const lawRefOtherLawPopupRow = document.getElementById('lawRefOtherLawPopupRow');
  const liteDefTooltipToggle = document.getElementById('liteDefTooltipToggle');
  const defTooltipClickOnlyToggle = document.getElementById('defTooltipClickOnlyToggle');
  const defTooltipClickOnlyRow = document.getElementById('defTooltipClickOnlyRow');
  const externalReferencesAutoEnableToggle = document.getElementById('externalReferencesAutoEnableToggle');
  const reverseReferenceScopeSelect = document.getElementById('reverseReferenceScopeSelect');
  const googleDriveFavoritesSyncToggle = document.getElementById('googleDriveFavoritesSyncToggle');
  const googleDriveFavoritesSyncDetails = document.getElementById('googleDriveFavoritesSyncDetails');
  const googleDriveSyncFavoritesToggle = document.getElementById('googleDriveSyncFavoritesToggle');
  const googleDriveSyncHighlightsToggle = document.getElementById('googleDriveSyncHighlightsToggle');
  const googleDriveFavoritesAccount = document.getElementById('googleDriveFavoritesAccount');
  const googleDriveFavoritesSyncNowBtn = document.getElementById('googleDriveFavoritesSyncNowBtn');
  const googleDriveFavoritesDisconnectBtn = document.getElementById('googleDriveFavoritesDisconnectBtn');
  const googleDriveFavoritesSyncStatus = document.getElementById('googleDriveFavoritesSyncStatus');
  const googleDriveFavoritesSyncSummary = document.getElementById('googleDriveFavoritesSyncSummary');
  const exportFavoritesBtn = document.getElementById('exportFavoritesBtn');
  const importFavoritesBtn = document.getElementById('importFavoritesBtn');
  const importFavoritesInput = document.getElementById('importFavoritesInput');
  const favoritesTransferStatus = document.getElementById('favoritesTransferStatus');
  const favoritesTransferSummary = document.getElementById('favoritesTransferSummary');
  const exportTextHighlightsBtn = document.getElementById('exportTextHighlightsBtn');
  const importTextHighlightsBtn = document.getElementById('importTextHighlightsBtn');
  const importTextHighlightsInput = document.getElementById('importTextHighlightsInput');
  const textHighlightsTransferStatus = document.getElementById('textHighlightsTransferStatus');
  const textHighlightsTransferSummary = document.getElementById('textHighlightsTransferSummary');
  const exportReferencesBtn = document.getElementById('exportReferencesBtn');
  const importReferencesBtn = document.getElementById('importReferencesBtn');
  const importReferencesInput = document.getElementById('importReferencesInput');
  const referencesTransferStatus = document.getElementById('referencesTransferStatus');
  const referencesTransferSummary = document.getElementById('referencesTransferSummary');

  const FAVORITES_EXPORT_TYPE = 'egov-extension-favorites';
  const FAVORITES_EXPORT_VERSION = 1;
  const GOOGLE_DRIVE_SYNC_KEYS = Object.freeze({
    enabled: 'googleDriveFavoritesSyncEnabled',
    accountEmail: 'googleDriveFavoritesAccountEmail',
    lastSyncAt: 'googleDriveFavoritesLastSyncAt',
    lastError: 'googleDriveFavoritesLastError',
    syncFavorites: 'googleDriveSyncFavoritesEnabled',
    syncHighlights: 'googleDriveSyncHighlightsEnabled',
  });
  const TEXT_HIGHLIGHTS_EXPORT_TYPE = 'egov-extension-text-highlights';
  const TEXT_HIGHLIGHTS_EXPORT_VERSION = 1;
  const TEXT_HIGHLIGHTS_STORAGE_PREFIX = 'textHighlights:v1:';
  const TEXT_HIGHLIGHTS_FILE_SIZE_LIMIT = 25 * 1024 * 1024;
  const { persistLocal: persistSharedLocal } = globalThis.EgovApp;
  const persistLocal = (items) => persistSharedLocal(items, { errorLabel: '設定の保存' });
  const {
    NORMAL_RESPONSE_CACHE_LIMITS,
    NORMAL_RESPONSE_CACHE_FREQUENCY_KEY,
    normalizeNormalResponseCacheFrequency,
    normalizeNormalResponseCacheCapacity,
    REFERENCES_CURRENT_META_KEY,
    REFERENCES_LAWS_STORE,
    REFERENCES_META_STORE,
    REVERSE_REFERENCE_SCOPE_KEY,
    formatProvisionSourcePathFromEgovUrl = () => '',
    idbRequest,
    isPlainObject,
    normalizeReverseReferenceScope,
    openReferencesDb,
    waitForTransaction,
  } = globalThis.EgovShared || {};

  smoothToggle.checked = false;
  liteModeDefaultToggle.checked = false;
  hideLawSidebarDefaultToggle.checked = false;
  readingModeDefaultToggle.checked = false;
  textHighlightsEnabledToggle.checked = true;
  lawRefClickToggle.checked = true;
  lawRefHoverPopupToggle.checked = false;
  lawRefOtherLawPopupToggle.checked = true;
  liteDefTooltipToggle.checked = true;
  defTooltipClickOnlyToggle.checked = true;
  externalReferencesAutoEnableToggle.checked = false;
  reverseReferenceScopeSelect.value = 'both';
  cacheCapacityInput.value = NORMAL_RESPONSE_CACHE_LIMITS.defaultMiB;
  cacheFrequencySelect.addEventListener('change', async () => {
    const value = normalizeNormalResponseCacheFrequency(cacheFrequencySelect.value);
    cacheFrequencySelect.disabled = true;
    try {
      const saved = await persistLocal({ [NORMAL_RESPONSE_CACHE_FREQUENCY_KEY]: value });
      cacheFrequencyStatus.textContent = saved ? '保存しました。次に法令を開くときから適用します。' : '保存できませんでした。もう一度選択してください。';
    } finally { cacheFrequencySelect.disabled = false; }
  });
  cacheCapacityInput.addEventListener('input', () => {
    cacheCapacityInput.setCustomValidity('');
    cacheCapacityStatus.textContent = '';
  });
  cacheCapacityInput.addEventListener('change', async () => {
    const value = cacheCapacityInput.valueAsNumber;
    if (!cacheCapacityInput.checkValidity() || !Number.isInteger(value)) {
      cacheCapacityInput.setCustomValidity('1〜4096の整数を入力してください。');
      cacheCapacityInput.reportValidity();
      cacheCapacityStatus.textContent = '1〜4096MiBの整数を入力してください。';
      return;
    }
    cacheCapacityInput.disabled = true;
    try {
      const saved = await persistLocal({ [NORMAL_RESPONSE_CACHE_LIMITS.storageKey]: value });
      cacheCapacityStatus.textContent = saved ? '保存しました。次のデータ保存時から適用します。' : '保存できませんでした。もう一度変更してください。';
    } finally { cacheCapacityInput.disabled = false; }
  });

  chrome.storage.local.get([
    'scrollBehavior',
    'liteModeDefault',
    'hideLawSidebarDefault',
    'readingModeDefault',
    ...Object.keys(sectionHeaderToggles),
    NORMAL_RESPONSE_CACHE_LIMITS.storageKey,
    NORMAL_RESPONSE_CACHE_FREQUENCY_KEY,
    'textHighlightsEnabled',
    'lawRefClickEnabled',
    'lawRefHoverPopup',
    'lawRefOtherLawPopup',
    'liteDefTooltipEnabled',
    'defTooltipClickOnly',
    'externalReferencesAutoEnable',
    REVERSE_REFERENCE_SCOPE_KEY,
    ...Object.values(GOOGLE_DRIVE_SYNC_KEYS),
  ]).then(({
    scrollBehavior,
    liteModeDefault,
    hideLawSidebarDefault,
    readingModeDefault,
    normalResponseCacheCapacityMiB,
    normalResponseCacheFrequency,
    textHighlightsEnabled,
    lawRefClickEnabled,
    lawRefHoverPopup,
    lawRefOtherLawPopup,
    liteDefTooltipEnabled,
    defTooltipClickOnly,
    externalReferencesAutoEnable,
    reverseReferenceScope,
    googleDriveFavoritesSyncEnabled,
    googleDriveFavoritesAccountEmail,
    googleDriveFavoritesLastSyncAt,
    googleDriveFavoritesLastError,
    googleDriveSyncFavoritesEnabled,
    googleDriveSyncHighlightsEnabled,
    ...sectionHeaderSettings
  }) => {
    smoothToggle.checked = (scrollBehavior === 'smooth');
    liteModeDefaultToggle.checked = (typeof liteModeDefault === 'boolean') ? liteModeDefault : false;
    hideLawSidebarDefaultToggle.checked = (typeof hideLawSidebarDefault === 'boolean') ? hideLawSidebarDefault : false;
    readingModeDefaultToggle.checked = readingModeDefault === true;
    for (const [key, toggle] of Object.entries(sectionHeaderToggles)) {
      toggle.checked = sectionHeaderSettings[key] !== false;
    }
    cacheCapacityInput.value = normalizeNormalResponseCacheCapacity(normalResponseCacheCapacityMiB);
    cacheFrequencySelect.value = normalizeNormalResponseCacheFrequency(normalResponseCacheFrequency);
    textHighlightsEnabledToggle.checked = textHighlightsEnabled !== false;
    lawRefClickToggle.checked = (typeof lawRefClickEnabled === 'boolean') ? lawRefClickEnabled : true;
    lawRefHoverPopupToggle.checked = (typeof lawRefHoverPopup === 'boolean') ? lawRefHoverPopup : false;
    lawRefOtherLawPopupToggle.checked = (typeof lawRefOtherLawPopup === 'boolean') ? lawRefOtherLawPopup : true;
    liteDefTooltipToggle.checked = (typeof liteDefTooltipEnabled === 'boolean') ? liteDefTooltipEnabled : true;
    defTooltipClickOnlyToggle.checked = (typeof defTooltipClickOnly === 'boolean') ? defTooltipClickOnly : true;
    externalReferencesAutoEnableToggle.checked = (typeof externalReferencesAutoEnable === 'boolean') ? externalReferencesAutoEnable : false;
    reverseReferenceScopeSelect.value = normalizeReverseReferenceScope(reverseReferenceScope);
    renderGoogleDriveSyncState({
      enabled: googleDriveFavoritesSyncEnabled === true,
      accountEmail: googleDriveFavoritesAccountEmail || '',
      lastSyncAt: Number(googleDriveFavoritesLastSyncAt) || 0,
      lastError: googleDriveFavoritesLastError || '',
      syncFavorites: googleDriveSyncFavoritesEnabled !== false,
      syncHighlights: googleDriveSyncHighlightsEnabled !== false,
    });
    updateLawRefHoverPopupRow();
    updateDefTooltipClickOnlyRow();
  }).catch((error) => {
    console.warn('[e-Gov Enhancer] 設定の読み込みに失敗しました', error);
    renderGoogleDriveSyncState({
      enabled: false,
      accountEmail: '',
      lastSyncAt: 0,
      lastError: '',
      syncFavorites: true,
      syncHighlights: true,
    });
    updateLawRefHoverPopupRow();
    updateDefTooltipClickOnlyRow();
  });

  function updateLawRefHoverPopupRow() {
    lawRefHoverPopupRow.classList.toggle('is-disabled', !lawRefClickToggle.checked);
    lawRefOtherLawPopupRow.classList.toggle('is-disabled', !lawRefClickToggle.checked);
  }

  function updateDefTooltipClickOnlyRow() {
    const enabled = liteDefTooltipToggle.checked;
    defTooltipClickOnlyRow.classList.toggle('is-disabled', !enabled);
    defTooltipClickOnlyToggle.disabled = !enabled;
  }

  function createTransferUi(statusEl, summaryEl) {
    return {
      setStatus(message, tone = 'info') {
        statusEl.textContent = message;
        statusEl.className = `backup-status is-visible is-${tone}`;
      },
      clearStatus() {
        statusEl.textContent = '';
        statusEl.className = 'backup-status';
      },
      setSummary(message = '') {
        summaryEl.textContent = message;
        summaryEl.classList.toggle('is-visible', !!message);
      },
    };
  }

  const favoritesUi = createTransferUi(favoritesTransferStatus, favoritesTransferSummary);
  const textHighlightsUi = createTransferUi(textHighlightsTransferStatus, textHighlightsTransferSummary);
  const referencesUi = createTransferUi(referencesTransferStatus, referencesTransferSummary);
  const googleDriveSyncUi = createTransferUi(googleDriveFavoritesSyncStatus, googleDriveFavoritesSyncSummary);

  const setTransferStatus = (message, tone) => favoritesUi.setStatus(message, tone);
  const clearTransferStatus = () => favoritesUi.clearStatus();
  const setTransferSummary = (message) => favoritesUi.setSummary(message);
  const setTextHighlightsTransferStatus = (message, tone) => textHighlightsUi.setStatus(message, tone);
  const clearTextHighlightsTransferStatus = () => textHighlightsUi.clearStatus();
  const setTextHighlightsTransferSummary = (message) => textHighlightsUi.setSummary(message);
  const setReferencesTransferStatus = (message, tone) => referencesUi.setStatus(message, tone);
  const clearReferencesTransferStatus = () => referencesUi.clearStatus();
  const setReferencesTransferSummary = (message) => referencesUi.setSummary(message);

  function formatGoogleDriveSyncTime(value) {
    if (!Number.isFinite(value) || value <= 0) return 'まだ同期していません';
    try {
      return `最終同期: ${new Intl.DateTimeFormat('ja-JP', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).format(new Date(value))}`;
    } catch (_) {
      return '同期済み';
    }
  }

  function renderGoogleDriveSyncState({
    enabled,
    accountEmail,
    lastSyncAt,
    lastError,
    syncFavorites = true,
    syncHighlights = true,
  }) {
    googleDriveFavoritesSyncToggle.checked = enabled === true;
    googleDriveFavoritesSyncDetails.classList.toggle('is-disabled', enabled !== true);
    googleDriveSyncFavoritesToggle.checked = syncFavorites !== false;
    googleDriveSyncHighlightsToggle.checked = syncHighlights !== false;
    googleDriveFavoritesAccount.textContent = accountEmail || (enabled ? 'Googleアカウント' : '未連携');
    googleDriveFavoritesSyncNowBtn.disabled = enabled !== true;
    googleDriveFavoritesDisconnectBtn.disabled = enabled !== true;
    googleDriveSyncUi.setSummary(enabled ? formatGoogleDriveSyncTime(Number(lastSyncAt) || 0) : '');
    if (lastError) googleDriveSyncUi.setStatus(lastError, 'error');
    else googleDriveSyncUi.clearStatus();
  }

  async function readGoogleDriveSyncState() {
    const stored = await chrome.storage.local.get(Object.values(GOOGLE_DRIVE_SYNC_KEYS));
    return {
      enabled: stored[GOOGLE_DRIVE_SYNC_KEYS.enabled] === true,
      accountEmail: String(stored[GOOGLE_DRIVE_SYNC_KEYS.accountEmail] || ''),
      lastSyncAt: Number(stored[GOOGLE_DRIVE_SYNC_KEYS.lastSyncAt]) || 0,
      lastError: String(stored[GOOGLE_DRIVE_SYNC_KEYS.lastError] || ''),
      syncFavorites: stored[GOOGLE_DRIVE_SYNC_KEYS.syncFavorites] !== false,
      syncHighlights: stored[GOOGLE_DRIVE_SYNC_KEYS.syncHighlights] !== false,
    };
  }

  async function refreshGoogleDriveSyncState() {
    renderGoogleDriveSyncState(await readGoogleDriveSyncState());
  }

  function setGoogleDriveSyncBusy(busy, message = '') {
    googleDriveFavoritesSyncToggle.disabled = busy;
    googleDriveSyncFavoritesToggle.disabled = busy;
    googleDriveSyncHighlightsToggle.disabled = busy;
    googleDriveFavoritesSyncNowBtn.disabled = busy || !googleDriveFavoritesSyncToggle.checked;
    googleDriveFavoritesDisconnectBtn.disabled = busy || !googleDriveFavoritesSyncToggle.checked;
    if (message) googleDriveSyncUi.setStatus(message, 'info');
  }

  async function sendGoogleDriveSyncMessage(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (!response?.ok) throw new Error(response?.error || 'Google Drive同期を完了できませんでした。');
    return response;
  }

  function runReloadLawTabs() {
    reloadLawTabsIfConfirmed().catch((error) => {
      console.warn('[e-Gov Enhancer] タブのリロードに失敗しました', error);
    });
  }

  function downloadJson(filename, text) {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  // FileSystemFileHandle supports structured cloning in IndexedDB.
  async function backupHandle(key, handle) {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('egov-backup-targets', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('files', handle ? 'readwrite' : 'readonly');
        const store = tx.objectStore('files');
        const request = handle ? store.put(handle, key) : store.get(key);
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  function bindBackup(kind, saveAs, exportData, ui) {
    const overwrite = document.getElementById('overwrite' + kind + 'Btn');
    const permit = document.getElementById('permit' + kind + 'Btn');
    const target = document.getElementById('target' + kind);
    const access = { mode: 'readwrite' };
    let file;
    let busy = false;
    let generation = 0;

    async function refresh(reload = true) {
      if (busy || document.hidden) return;
      const version = ++generation;
      let saved, allowed = false, prompt = false;
      let label = '前回の保存先なし';
      try {
        saved = reload ? await backupHandle(kind) : file;
        if (saved) {
          label = '前回の保存先：' + saved.name;
          const permission = await saved.queryPermission(access);
          if (permission === 'granted') {
            await saved.getFile();
            allowed = true;
          } else {
            prompt = permission === 'prompt';
            label += prompt ? '（再許可が必要です）' : '（アクセスできません。保存先を選び直してください）';
          }
        }
      } catch (error) {
        label += error?.name === 'NotFoundError' ? '（ファイルが見つかりません）' : '（保存先を確認できません）';
      }
      if (version !== generation) return;
      file = saved;
      overwrite.disabled = !allowed;
      permit.hidden = !prompt;
      if (target.textContent !== label) target.textContent = label;
    }

    async function run(action) {
      if (busy) return;
      busy = true;
      ++generation;
      overwrite.disabled = saveAs.disabled = permit.disabled = true;
      ui.clearStatus();
      ui.setSummary('');
      try {
        if (action === 'permit') {
          await file.requestPermission(access);
          return;
        }
        const previous = action === 'overwrite' ? file : null;
        if (action === 'overwrite' && !previous) return;
        await exportData(previous);
      } catch (error) {
        ui.setStatus(error.fileSaved ? error.message : error.name === 'NotFoundError'
          ? '保存先が見つかりません。「名前を付けて保存」で選び直してください。'
          : '保存に失敗しました：' + error.message, 'error');
      } finally {
        busy = false;
        saveAs.disabled = permit.disabled = false;
        refresh();
      }
    }
    overwrite.addEventListener('click', () => run('overwrite'));
    saveAs.addEventListener('click', () => run('saveAs'));
    permit.addEventListener('click', () => run('permit'));
    window.addEventListener('focus', () => refresh());
    document.addEventListener('visibilitychange', () => refresh());
    setInterval(() => { if (file && permit.hidden) refresh(false); }, 5000);
    refresh();
  }

  async function chooseJsonExportFile(filename, kind) {
    if (typeof window.showSaveFilePicker !== 'function') return undefined;

    try {
      return await window.showSaveFilePicker({
        id: 'egov-' + kind,
        suggestedName: filename,
        types: [{ description: 'JSON', accept: { 'application/json': ['.json'] } }],
      });
    } catch (error) {
      if (error.name === 'AbortError') return null;
      throw error;
    }
  }

  async function saveJsonExport(file, filename, text, kind, previous) {
    if (!file) {
      downloadJson(filename, text);
      return;
    }

    await navigator.locks.request('egov-backup-write', async () => {
      const otherKey = kind === 'Favorites' ? 'TextHighlights' : 'Favorites';
      const other = await backupHandle(otherKey);
      if (other && await file.isSameEntry(other)) {
        throw new Error('お気に入りとメモには別々のファイルを指定してください。');
      }
      if (previous) {
        const latest = await backupHandle(kind);
        if (!latest || !await file.isSameEntry(latest)) {
          throw new Error('別の画面で保存先が変更されました。保存先を確認してください。');
        }
      }
      const snapshot = await file.getFile();
      if (previous || snapshot.size) {
        const expected = kind === 'Favorites' ? FAVORITES_EXPORT_TYPE : TEXT_HIGHLIGHTS_EXPORT_TYPE;
        let type;
        try { type = JSON.parse(await snapshot.text())?.type; }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        if (type !== expected) {
          throw new Error('ファイルの種類が異なるか、内容を確認できません。別の名前で保存してください。');
        }
      }
      const writable = await file.createWritable();
      try {
        await writable.write(text);
        await writable.close();
      } catch (error) {
        await writable.abort().catch(() => {});
        throw error;
      }
      if (!previous) {
        try { await backupHandle(kind, file); }
        catch { throw Object.assign(new Error('ファイルは保存しましたが、保存先を記憶できませんでした。'), { fileSaved: true }); }
      }
    });
  }

  function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim() !== '';
  }

  function isReferenceLawId(value) {
    return /^[0-9A-Z]{12,20}$/.test(String(value || ''));
  }

  function isReferenceTargetKey(value) {
    return /^\d+(?:-\d+)*(?:\.\d+(?:-\d+)*){0,2}$/.test(String(value || ''));
  }

  function sanitizeReferenceSource(raw, path) {
    if (!isPlainObject(raw)) throw new Error(`${path} がオブジェクトではありません。`);
    if (!isReferenceLawId(raw.sourceLawId)) throw new Error(`${path}.sourceLawId が不正です。`);
    if (!isNonEmptyString(raw.sourceLawTitle)) throw new Error(`${path}.sourceLawTitle が不正です。`);
    if (!isNonEmptyString(raw.sourceUrl)) throw new Error(`${path}.sourceUrl が不正です。`);
    try {
      const parsed = new URL(raw.sourceUrl);
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'laws.e-gov.go.jp') {
        throw new Error();
      }
    } catch (_) {
      throw new Error(`${path}.sourceUrl は e-Gov の https URL ではありません。`);
    }
    if (!formatProvisionSourcePathFromEgovUrl(raw.sourceUrl)) {
      throw new Error(`${path}.sourceUrl から条項号を生成できません。`);
    }
    return {
      sourceLawId: raw.sourceLawId.trim(),
      sourceLawTitle: raw.sourceLawTitle.trim(),
      sourceUrl: raw.sourceUrl.trim(),
    };
  }

  function validateReferencesImport(raw) {
    if (!isPlainObject(raw)) {
      throw new Error('JSON のトップレベルがオブジェクトではありません。');
    }

    const lawEntries = Object.entries(raw);
    if (!lawEntries.length) throw new Error('参照データが空です。');

    let targetCount = 0;
    let linkCount = 0;
    const laws = [];

    for (const [lawId, lawReferences] of lawEntries) {
      if (!isReferenceLawId(lawId)) throw new Error(`法令IDが不正です: ${lawId}`);
      if (!isPlainObject(lawReferences)) throw new Error(`${lawId} の値がオブジェクトではありません。`);

      const sanitizedReferences = {};
      for (const [targetKey, value] of Object.entries(lawReferences)) {
        if (!isReferenceTargetKey(targetKey)) throw new Error(`${lawId}.${targetKey} の参照先キーが不正です。`);
        if (!isPlainObject(value)) throw new Error(`${lawId}.${targetKey} の値がオブジェクトではありません。`);
        if (!Array.isArray(value.externalLawSources)) {
          throw new Error(`${lawId}.${targetKey}.externalLawSources が配列ではありません。`);
        }

        const externalLawSources = value.externalLawSources.map((source, index) =>
          sanitizeReferenceSource(source, `${lawId}.${targetKey}.externalLawSources[${index}]`)
        );
        sanitizedReferences[targetKey] = { externalLawSources };
        targetCount += 1;
        linkCount += externalLawSources.length;
      }

      laws.push({ lawId, references: sanitizedReferences });
    }

    return {
      laws,
      summary: {
        lawCount: laws.length,
        targetCount,
        linkCount,
      },
    };
  }

  // 同梱データ（検証済みの信頼できるデータ）の件数のみを軽量に集計する。
  function countReferencesSummary(payload) {
    let targetCount = 0;
    let linkCount = 0;
    const laws = isPlainObject(payload) ? Object.values(payload) : [];
    for (const lawReferences of laws) {
      if (!isPlainObject(lawReferences)) continue;
      for (const value of Object.values(lawReferences)) {
        targetCount += 1;
        linkCount += Array.isArray(value?.externalLawSources) ? value.externalLawSources.length : 0;
      }
    }
    return { lawCount: laws.length, targetCount, linkCount };
  }

  function buildReferencesSummary(summary = {}) {
    return [
      `法令 ${summary.lawCount || 0} 件`,
      `参照先 ${summary.targetCount || 0} 件`,
      `リンク元 ${summary.linkCount || 0} 件`,
    ].join(' / ');
  }

  async function saveReferencesImport(validated, file) {
    const db = await openReferencesDb();
    try {
      const tx = db.transaction([REFERENCES_LAWS_STORE, REFERENCES_META_STORE], 'readwrite');
      const lawsStore = tx.objectStore(REFERENCES_LAWS_STORE);
      const metaStore = tx.objectStore(REFERENCES_META_STORE);
      lawsStore.clear();
      for (const law of validated.laws) lawsStore.put(law);
      metaStore.put({
        key: REFERENCES_CURRENT_META_KEY,
        importedAt: new Date().toISOString(),
        fileName: file?.name || '',
        fileSize: file?.size || 0,
        ...validated.summary,
      });
      await waitForTransaction(tx, {
        abortMessage: 'IndexedDB の処理が中断されました。',
        errorMessage: 'IndexedDB の処理に失敗しました。',
      });
    } finally {
      db.close();
    }
  }

  async function readImportedReferences() {
    const db = await openReferencesDb();
    try {
      const metaTx = db.transaction(REFERENCES_META_STORE, 'readonly');
      const meta = await idbRequest(
        metaTx.objectStore(REFERENCES_META_STORE).get(REFERENCES_CURRENT_META_KEY),
        'IndexedDB の読み込みに失敗しました。',
      );
      if (!meta) return null;

      const lawTx = db.transaction(REFERENCES_LAWS_STORE, 'readonly');
      const laws = await idbRequest(
        lawTx.objectStore(REFERENCES_LAWS_STORE).getAll(),
        'IndexedDB の読み込みに失敗しました。',
      );
      const references = {};
      for (const law of laws) {
        if (law?.lawId && law.references) references[law.lawId] = law.references;
      }
      return { meta, references };
    } finally {
      db.close();
    }
  }

  function formatDateForFileName(date = new Date()) {
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  }

  function buildExportSummary(data) {
    const collapsedCount = Object.values(data.folderCollapsed).filter(Boolean).length;
    return [
      `お気に入り ${data.favorites.length} 件`,
      `フォルダ ${data.favFolders.length} 件`,
      `閉じたフォルダ ${collapsedCount} 件`,
    ].join(' / ');
  }

  const { isTextHighlightLawId, validateFavoritesImport, validateTextHighlightsImport, buildTextHighlightsSummary } = globalThis.EgovTransferData;

  async function reloadLawTabsIfConfirmed() {
    const ok = window.confirm('設定を反映するため、開いている e-Gov 法令ページをリロードしますか？');
    if (!ok) return;
    const lawTabs = await chrome.tabs.query({ url: 'https://laws.e-gov.go.jp/law/*' });
    const allTabs = await chrome.tabs.query({});
    const viewerUrl = chrome.runtime.getURL('viewer.html');
    const viewerTabs = allTabs.filter((tab) => String(tab.url || '').startsWith(viewerUrl));
    const tabs = [...lawTabs, ...viewerTabs];
    const seen = new Set();
    for (const tab of tabs) {
      if (!tab.id || seen.has(tab.id)) continue;
      seen.add(tab.id);
      chrome.tabs.reload(tab.id);
    }
  }

  async function exportFavorites(previous) {
    clearTransferStatus();
    setTransferSummary('');

    const filename = `e-GovEnhancerFav-${formatDateForFileName()}.json`;
    const file = previous || await chooseJsonExportFile(filename, 'favorites');
    if (file === null) return;

    const {
      favorites = [],
      favFolders = [],
      folderCollapsed = {},
    } = await chrome.storage.local.get(['favorites', 'favFolders', 'folderCollapsed']);

    const payload = {
      type: FAVORITES_EXPORT_TYPE,
      version: FAVORITES_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      favorites: Array.isArray(favorites) ? favorites : [],
      favFolders: Array.isArray(favFolders) ? favFolders : [],
      folderCollapsed: isPlainObject(folderCollapsed) ? folderCollapsed : {},
    };

    await saveJsonExport(file, filename, `${JSON.stringify(payload, null, 2)}\n`, 'Favorites', previous);

    setTransferStatus('お気に入りを JSON でエクスポートしました。', 'success');
    setTransferSummary(buildExportSummary(payload));
  }

  async function importFavorites(file) {
    if (!file) return;

    clearTransferStatus();
    setTransferSummary('');

    let parsed;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
    } catch (_) {
      setTransferStatus('JSON の読み込みに失敗しました。ファイルが壊れている可能性があります。', 'error');
      return;
    }

    let validated;
    try {
      validated = validateFavoritesImport(parsed);
    } catch (error) {
      setTransferStatus(`インポートできません: ${error.message}`, 'error');
      return;
    }

    const summary = buildExportSummary(validated);
    const merge = document.getElementById('favoritesImportMode').value === 'merge';
    const ok = window.confirm(`${merge ? '現在のお気に入りを残して、ファイルの内容をマージしますか？登録済み法令が含まれる場合は、続けてショートカットキーとフォルダの扱いをそれぞれ一括で確認します。' : 'お気に入りデータを置き換えますか？'}\n\n読み込みファイル：${summary}`);
    if (!ok) {
      setTransferStatus('インポートをキャンセルしました。', 'info');
      return;
    }

    const current = merge ? await chrome.storage.local.get(['favorites', 'favFolders', 'folderCollapsed']) : {};
    const mergeOptions = {};
    if (merge) {
      const registeredIds = new Set((current.favorites || []).map(favorite => favorite.lawId));
      const duplicateCount = validated.favorites.filter(favorite => registeredIds.has(favorite.lawId)).length;
      if (duplicateCount) {
        mergeOptions.overwriteShortcut = window.confirm(`登録済みの法令 ${duplicateCount} 件のショートカットキーを、読み込み元の設定で一括上書きしますか？\n\nOK：読み込み元で上書き（未設定の場合は既存のキーを解除）\nキャンセル：既存の設定を維持して続行`);
        mergeOptions.overwriteFolder = window.confirm(`登録済みの法令 ${duplicateCount} 件のフォルダを、読み込み元の設定で一括上書きしますか？\n\nOK：読み込み元で上書き（未分類の場合は未分類に移動）\nキャンセル：既存の設定を維持して続行`);
      }
    }
    const result = await globalThis.EgovShared.saveUserData({
      kind: 'importFavorites', incoming: validated, merge, mergeOptions,
    });
    setTransferStatus(merge ? 'お気に入りをマージしました。' : 'お気に入りを置き換えました。', 'success');
    setTransferSummary(buildExportSummary(result));
  }

  async function exportTextHighlights(previous) {
    clearTextHighlightsTransferStatus();
    setTextHighlightsTransferSummary('');

    const filename = `e-GovEnhancerHighlightsMemos-${formatDateForFileName()}.json`;
    const file = previous || await chooseJsonExportFile(filename, 'highlights');
    if (file === null) return;

    const stored = await chrome.storage.local.get(null);
    const laws = {};
    for (const [key, value] of Object.entries(stored)) {
      if (!key.startsWith(TEXT_HIGHLIGHTS_STORAGE_PREFIX) || !Array.isArray(value) || !value.length) continue;
      const lawId = key.slice(TEXT_HIGHLIGHTS_STORAGE_PREFIX.length);
      if (isTextHighlightLawId(lawId)) laws[lawId] = value;
    }
    const payload = validateTextHighlightsImport({
      type: TEXT_HIGHLIGHTS_EXPORT_TYPE,
      version: TEXT_HIGHLIGHTS_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      laws,
    });
    const exportPayload = {
      type: payload.type,
      version: payload.version,
      exportedAt: payload.exportedAt,
      laws: payload.laws,
    };

    await saveJsonExport(file, filename, `${JSON.stringify(exportPayload, null, 2)}\n`, 'TextHighlights', previous);
    setTextHighlightsTransferStatus('メモとハイライトを JSON で保存しました。', 'success');
    setTextHighlightsTransferSummary(buildTextHighlightsSummary(payload.summary));
  }

  function chooseMemoConflict(conflict, index, count) {
    const dialog = document.getElementById('memo-conflict');
    dialog.querySelector('[data-progress]').textContent =
      (conflict.lawName || '法令名不明') + '（' + (index + 1) + '/' + count + '）';
    for (const side of ['current', 'incoming']) {
      const panel = dialog.querySelector('[data-' + side + ']');
      panel.replaceChildren();
      for (const record of conflict[side]) {
        const item = document.createElement('article');
        const location = document.createElement('strong');
        const color = { yellow: '黄', green: '緑', pink: 'ピンク' }[record.c];
        location.textContent = color + '　' + record.u + '（' + (record.x + 1) + '文字目）～ ' +
          record.v + '（' + record.y + '文字目）';
        const quote = document.createElement('blockquote');
        quote.textContent = record.q + (record.z ? '…' + record.z : '');
        const memo = document.createElement('p');
        memo.textContent = record.m || '（メモなし）';
        item.append(location, quote, memo);
        panel.append(item);
      }
      panel.scrollTop = 0;
    }
    dialog.querySelector('[value="union"]').disabled = !!conflict.disconnected;
    dialog.querySelector('[value="incoming"]').disabled = !!conflict.incomingOverlap;
    const tooLong = conflict.memo.length > 2000;
    dialog.querySelector('[data-explanation]').textContent =
      (conflict.disconnected ? '移動前後の範囲が離れているため、マージできません。'
        : 'マージすると両方の範囲を含む1件になり、現在の色を残して本文を空行でつなぎます。') +
      (conflict.incomingOverlap ? '取り込み側の範囲同士が重なるため、そのまま置き換えることはできません。' : '') +
      (tooLong ? '結合後も全文を保存します。手入力は2,000文字までです。' : '') +
      '片方を残すと、もう片方は保存されません。すべて選択した後に保存します。';
    dialog.returnValue = 'cancel';
    return new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue || 'cancel'), { once: true });
      dialog.showModal();
    });
  }

  async function importTextHighlights(file) {
    if (!file) return;

    clearTextHighlightsTransferStatus();
    setTextHighlightsTransferSummary('');
    if (file.size > TEXT_HIGHLIGHTS_FILE_SIZE_LIMIT) {
      setTextHighlightsTransferStatus('読み込めません: ファイルサイズは25MBまでです。', 'error');
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (_) {
      setTextHighlightsTransferStatus('JSON の読み込みに失敗しました。ファイルが壊れている可能性があります。', 'error');
      return;
    }

    let validated;
    try {
      validated = validateTextHighlightsImport(parsed);
    } catch (error) {
      setTextHighlightsTransferStatus(`読み込めません: ${error.message}`, 'error');
      return;
    }

    const summary = buildTextHighlightsSummary(validated.summary);
    const merge = document.getElementById('textHighlightsImportMode').value === 'merge';
    const ok = window.confirm(`${merge ? '現在のメモとハイライトを残してマージしますか？同じIDは新しい内容を優先し、統合元の更新や移動先での重複は確認します。別IDで範囲が同じ場合は2,000文字を超えてもメモを全文結合します。一部重なる場合は個別に確認します。' : '現在のメモとハイライトを、読み込んだ内容に置き換えますか？'}\n\n読み込みファイル：${summary}`);
    if (!ok) {
      setTextHighlightsTransferStatus('読み込みをキャンセルしました。', 'info');
      return;
    }

    const request = { kind: 'importHighlights', incoming: validated, merge };
    let result = await globalThis.EgovShared.saveUserData(request);
    if (result.conflicts) {
      const ids = [...new Set(result.conflicts.map(conflict => conflict.lawId))];
      const names = await chrome.runtime.sendMessage({ type: 'egov-conflict-law-names', ids }).catch(() => null);
      const choices = [];
      for (const [index, conflict] of result.conflicts.entries()) {
        conflict.lawName = names?.[conflict.lawId];
        const choice = await chooseMemoConflict(conflict, index, result.conflicts.length);
        if (!['current', 'incoming', 'union'].includes(choice)) {
          setTextHighlightsTransferStatus('取り込みを中止しました。変更はありません。', 'info');
          return;
        }
        choices.push({ choice, current: conflict.current });
      }
      result = await globalThis.EgovShared.saveUserData({ ...request, choices });
    }
    const { summary: totals, stats } = result;
    setTextHighlightsTransferStatus(merge ? 'メモとハイライトをマージしました。' : 'メモとハイライトを置き換えました。', 'success');
    const details = merge
      ? ` / 結合 ${stats.joined}件 / 置き換え ${stats.replaced || 0}件 / 範囲の重複・判定不能で見送り ${stats.skipped}件` : '';
    setTextHighlightsTransferSummary(buildTextHighlightsSummary(totals) + details);
  }

  async function readBundledReferencesForExport() {
    const response = await fetch(chrome.runtime.getURL('data/local-references/references.json'));
    if (!response.ok) throw new Error('同梱逆リンクデータを読み込めませんでした');
    return response.json();
  }

  async function exportReferences() {
    clearReferencesTransferStatus();
    setReferencesTransferSummary('');

    const imported = await readImportedReferences();
    let payload;
    let summary;
    let sourceLabel;

    if (imported) {
      payload = imported.references;
      summary = {
        lawCount: imported.meta.lawCount,
        targetCount: imported.meta.targetCount,
        linkCount: imported.meta.linkCount,
      };
      sourceLabel = '読み込み済みデータ';
    } else {
      payload = await readBundledReferencesForExport();
      summary = countReferencesSummary(payload);
      sourceLabel = '同梱データ';
    }

    downloadJson(`e-GovEnhancerReferences-${formatDateForFileName()}.json`, `${JSON.stringify(payload)}\n`);

    setReferencesTransferStatus(`逆参照リンク用ファイルをエクスポートしました。`, 'success');
    setReferencesTransferSummary(`${sourceLabel} / ${buildReferencesSummary(summary)}`);
  }

  async function importReferences(file) {
    if (!file) return;

    clearReferencesTransferStatus();
    setReferencesTransferSummary('');
    setReferencesTransferStatus('JSON を読み込み、文法チェックを実行しています。', 'info');

    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch (_) {
      setReferencesTransferStatus('JSON の読み込みに失敗しました。ファイルが壊れている可能性があります。', 'error');
      return;
    }

    let validated;
    try {
      validated = validateReferencesImport(parsed);
    } catch (error) {
      setReferencesTransferStatus(`読み込めません: ${error.message}`, 'error');
      return;
    }

    const summary = buildReferencesSummary(validated.summary);
    const ok = window.confirm(`逆参照リンク用データを取り込みますか？\n\n${summary}`);
    if (!ok) {
      setReferencesTransferStatus('読み込みをキャンセルしました。', 'info');
      return;
    }

    setReferencesTransferStatus('文法チェックに成功しました。拡張内へ保存しています。', 'info');
    await saveReferencesImport(validated, file);
    setReferencesTransferStatus('逆参照リンク用ファイルを読み込みました。', 'success');
    setReferencesTransferSummary(`${summary} / ${file.name || 'ファイル名なし'}`);
    runReloadLawTabs();
  }

  smoothToggle.addEventListener('change', () => {
    persistLocal({ scrollBehavior: smoothToggle.checked ? 'smooth' : 'instant' });
  });

  liteModeDefaultToggle.addEventListener('change', () => {
    persistLocal({ liteModeDefault: liteModeDefaultToggle.checked });
  });

  hideLawSidebarDefaultToggle.addEventListener('change', () => {
    persistLocal({ hideLawSidebarDefault: hideLawSidebarDefaultToggle.checked });
  });

  readingModeDefaultToggle.addEventListener('change', () => {
    persistLocal({ readingModeDefault: readingModeDefaultToggle.checked });
  });

  for (const [key, toggle] of Object.entries(sectionHeaderToggles)) {
    toggle.addEventListener('change', async () => {
      const enabled = toggle.checked;
      toggle.disabled = true;
      try {
        if (!await persistLocal({ [key]: enabled })) toggle.checked = !enabled;
      } finally {
        toggle.disabled = false;
      }
    });
  }

  textHighlightsEnabledToggle.addEventListener('change', async () => {
    const saved = await persistLocal({ textHighlightsEnabled: textHighlightsEnabledToggle.checked });
    if (saved) runReloadLawTabs();
  });

  lawRefClickToggle.addEventListener('change', () => {
    persistLocal({ lawRefClickEnabled: lawRefClickToggle.checked });
    updateLawRefHoverPopupRow();
    runReloadLawTabs();
  });

  lawRefHoverPopupToggle.addEventListener('change', () => {
    persistLocal({ lawRefHoverPopup: lawRefHoverPopupToggle.checked });
    runReloadLawTabs();
  });

  lawRefOtherLawPopupToggle.addEventListener('change', () => {
    persistLocal({ lawRefOtherLawPopup: lawRefOtherLawPopupToggle.checked });
    runReloadLawTabs();
  });

  liteDefTooltipToggle.addEventListener('change', () => {
    persistLocal({ liteDefTooltipEnabled: liteDefTooltipToggle.checked });
    updateDefTooltipClickOnlyRow();
  });

  defTooltipClickOnlyToggle.addEventListener('change', () => {
    persistLocal({ defTooltipClickOnly: defTooltipClickOnlyToggle.checked });
  });

  externalReferencesAutoEnableToggle.addEventListener('change', () => {
    persistLocal({ externalReferencesAutoEnable: externalReferencesAutoEnableToggle.checked });
    runReloadLawTabs();
  });

  reverseReferenceScopeSelect.addEventListener('change', async () => {
    const saved = await persistLocal({
      [REVERSE_REFERENCE_SCOPE_KEY]: normalizeReverseReferenceScope(reverseReferenceScopeSelect.value),
    });
    if (saved) runReloadLawTabs();
  });

  googleDriveFavoritesSyncToggle.addEventListener('change', async () => {
    const enabling = googleDriveFavoritesSyncToggle.checked;
    setGoogleDriveSyncBusy(true, enabling
      ? 'Googleアカウントを選択して、Driveへのアクセスを許可してください。'
      : 'Google Drive同期を停止しています。');
    try {
      await sendGoogleDriveSyncMessage({
        type: enabling
          ? 'egov-google-drive-favorites-enable'
          : 'egov-google-drive-favorites-disable',
      });
      await refreshGoogleDriveSyncState();
      if (enabling) googleDriveSyncUi.setStatus('Google Drive同期を有効にしました。', 'success');
    } catch (error) {
      googleDriveFavoritesSyncToggle.checked = !enabling;
      googleDriveSyncUi.setStatus(error.message, 'error');
      await refreshGoogleDriveSyncState().catch(() => {});
    } finally {
      setGoogleDriveSyncBusy(false);
    }
  });

  async function updateGoogleDriveCategory(toggle, storageKey, label) {
    const enabled = toggle.checked;
    setGoogleDriveSyncBusy(true, `${label}の同期設定を更新しています。`);
    try {
      await chrome.storage.local.set({ [storageKey]: enabled });
      if (enabled) {
        await sendGoogleDriveSyncMessage({ type: 'egov-google-drive-favorites-sync-now' });
      }
      await refreshGoogleDriveSyncState();
      googleDriveSyncUi.setStatus(`${label}の同期を${enabled ? '有効' : '無効'}にしました。`, 'success');
    } catch (error) {
      toggle.checked = !enabled;
      googleDriveSyncUi.setStatus(error.message, 'error');
      await refreshGoogleDriveSyncState().catch(() => {});
    } finally {
      setGoogleDriveSyncBusy(false);
    }
  }

  googleDriveSyncFavoritesToggle.addEventListener('change', () => {
    updateGoogleDriveCategory(
      googleDriveSyncFavoritesToggle,
      GOOGLE_DRIVE_SYNC_KEYS.syncFavorites,
      'お気に入り／条文ブックマーク',
    );
  });

  googleDriveSyncHighlightsToggle.addEventListener('change', () => {
    updateGoogleDriveCategory(
      googleDriveSyncHighlightsToggle,
      GOOGLE_DRIVE_SYNC_KEYS.syncHighlights,
      'ハイライト／メモ',
    );
  });

  googleDriveFavoritesSyncNowBtn.addEventListener('click', async () => {
    setGoogleDriveSyncBusy(true, 'Google Driveと同期しています。');
    try {
      const result = await sendGoogleDriveSyncMessage({ type: 'egov-google-drive-favorites-sync-now' });
      await refreshGoogleDriveSyncState();
      const summary = [];
      if (googleDriveSyncFavoritesToggle.checked) {
        summary.push(`お気に入り ${result.favoriteCount || 0} 件`, `条文ブックマーク ${result.bookmarkCount || 0} 件`);
      }
      if (googleDriveSyncHighlightsToggle.checked) {
        summary.push(`ハイライト ${result.highlightCount || 0} 件`, `メモ ${result.memoCount || 0} 件`);
      }
      googleDriveSyncUi.setStatus(`同期しました${summary.length ? `（${summary.join(' / ')}）` : ''}。`, 'success');
    } catch (error) {
      googleDriveSyncUi.setStatus(error.message, 'error');
    } finally {
      setGoogleDriveSyncBusy(false);
    }
  });

  googleDriveFavoritesDisconnectBtn.addEventListener('click', async () => {
    const confirmed = window.confirm(
      'Google Driveとの認証を解除しますか？\n\n端末上とGoogle Drive上のお気に入り、条文ブックマーク、ハイライト、メモは削除されません。',
    );
    if (!confirmed) return;
    setGoogleDriveSyncBusy(true, 'Google Driveとの認証を解除しています。');
    try {
      await sendGoogleDriveSyncMessage({ type: 'egov-google-drive-favorites-disable' });
      await refreshGoogleDriveSyncState();
    } catch (error) {
      googleDriveSyncUi.setStatus(error.message, 'error');
      await refreshGoogleDriveSyncState().catch(() => {});
    } finally {
      setGoogleDriveSyncBusy(false);
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const [key, toggle] of Object.entries(sectionHeaderToggles)) {
      if (changes[key]) toggle.checked = changes[key].newValue !== false;
    }
    if (Object.values(GOOGLE_DRIVE_SYNC_KEYS).some((key) => changes[key])) {
      refreshGoogleDriveSyncState().catch(() => {});
    }
  });

  bindBackup('Favorites', exportFavoritesBtn, exportFavorites, favoritesUi);

  importFavoritesBtn.addEventListener('click', () => {
    importFavoritesInput.value = '';
    importFavoritesInput.click();
  });

  importFavoritesInput.addEventListener('change', () => {
    const file = importFavoritesInput.files?.[0];
    importFavorites(file).catch((error) => {
      setTransferStatus(`インポートに失敗しました: ${error.message}`, 'error');
    });
  });

  bindBackup('TextHighlights', exportTextHighlightsBtn, exportTextHighlights, textHighlightsUi);

  importTextHighlightsBtn.addEventListener('click', () => {
    importTextHighlightsInput.value = '';
    importTextHighlightsInput.click();
  });

  importTextHighlightsInput.addEventListener('change', () => {
    const file = importTextHighlightsInput.files?.[0];
    importTextHighlights(file).catch((error) => {
      setTextHighlightsTransferStatus(`読み込みに失敗しました: ${error.message}`, 'error');
    });
  });

  exportReferencesBtn.addEventListener('click', () => {
    exportReferences().catch((error) => {
      setReferencesTransferStatus(`エクスポートに失敗しました: ${error.message}`, 'error');
    });
  });

  importReferencesBtn.addEventListener('click', () => {
    importReferencesInput.value = '';
    importReferencesInput.click();
  });

  importReferencesInput.addEventListener('change', () => {
    const file = importReferencesInput.files?.[0];
    importReferences(file).catch((error) => {
      setReferencesTransferStatus(`読み込みに失敗しました: ${error.message}`, 'error');
    });
  });

  try {
    const commands = await chrome.commands.getAll();
    const actionCommand = commands.find((c) => c.name === 'open_search_popup');
    const favoritesCommand = commands.find((c) => c.name === 'open_favorites_popup');
    const historyCommand = commands.find((c) => c.name === 'open_history_popup');
    const shortcutEl = document.getElementById('currentShortcut');
    const shortcutItems = [
      { label: '法令検索', command: actionCommand, fallback: 'Ctrl+Shift+E' },
      { label: 'お気に入り', command: favoritesCommand, fallback: 'Ctrl+Shift+F' },
      { label: '履歴', command: historyCommand, fallback: 'Ctrl+Shift+H' },
    ];

    shortcutEl.textContent = '';
    shortcutItems.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'shortcut-row';

      const label = document.createElement('span');
      label.className = 'shortcut-row-label';
      label.textContent = item.label;

      const key = document.createElement('span');
      key.className = 'shortcut-row-key';
      key.textContent = item.command?.shortcut || `未設定（既定: ${item.fallback}）`;
      if (!item.command?.shortcut) {
        key.classList.add('is-unset');
      }

      row.append(label, key);
      shortcutEl.append(row);
    });
  } catch (_) {
    document.getElementById('currentShortcut').textContent = '法令検索: Ctrl+Shift+E / お気に入り: Ctrl+Shift+F / 履歴: Ctrl+Shift+H';
  }

  document.getElementById('openShortcutsPageLink').addEventListener('click', (event) => {
    event.preventDefault();
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });
  const manualLink = document.getElementById('openManualPageLink');
  if (manualLink) {
    manualLink.href = chrome.runtime.getURL('docs/user-manual.html');
    manualLink.addEventListener('click', (event) => {
      event.preventDefault();
      chrome.tabs.create({ url: manualLink.href });
    });
    document.addEventListener('keydown', (event) => {
      if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'm' || event.key === 'M')) {
        event.preventDefault();
        chrome.tabs.create({ url: manualLink.href });
      }
    });
  }
});
