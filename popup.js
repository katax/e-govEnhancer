document.addEventListener('DOMContentLoaded', () => {
  function syncPopupHeight() {
    const screenHeight = window.screen?.availHeight || window.screen?.height;
    if (!screenHeight) return;
    // Chrome extension popups have a practical max height around 600px.
    // Keep a little headroom so the browser itself does not add a scrollbar.
    const popupHeight = Math.max(240, Math.min(Math.floor(screenHeight * 0.8), 580));
    document.documentElement.style.setProperty('--popup-height', `${popupHeight}px`);
  }

  syncPopupHeight();
  window.addEventListener('resize', syncPopupHeight);

  const shared = globalThis.EgovShared;
  const app = globalThis.EgovApp;
  const {
    buildLawUrl,
    escapeHtml,
    formatLawNameHtml,
    getLawFields,
  } = shared;
  const {
    FAVORITES_MAX,
    persistLocal,
    toggleFavoriteRecord,
    isShortcutQuery,
    normalizeShortcutQuery,
    findShortcutFavorite,
    editLawShortcut,
  } = app;
  const searchForm    = document.getElementById('searchForm');
  const searchInput   = document.getElementById('searchInput');
  const searchIconSvg = document.querySelector('.search-icon svg').outerHTML;
  const shortcutStatus = document.getElementById('shortcutStatus');
  const resultsEl     = document.getElementById('searchResults');
  const histPanelEl   = document.getElementById('historyPanel');
  const histListEl    = document.getElementById('historyList');
  const searchHintEl  = document.getElementById('searchHint');
  const liteModeTitleBadge = document.getElementById('liteModeTitleBadge');
  const favFolderBtn  = document.getElementById('favFolderBtn');
  const mode0NavLeft  = document.getElementById('mode0NavLeft');
  const mode0NavRight = document.getElementById('mode0NavRight');
  const modeLeftLabel = document.getElementById('modeLeftLabel');
  const modeCurrentLabel = document.getElementById('modeCurrentLabel');
  const modeRightLabel = document.getElementById('modeRightLabel');

  let debounceTimer      = null;
  const lawSearch = shared.createLawSearch();
  let isComposing        = false;
  let committedCompositionQuery = null;
  let compositionShortcut = null;
  let currentResults     = [];
  let currentSearchQuery = '';
  let currentSearchHasMore = false;
  let focusedResultIndex = -1;
  let mainHoverEnabled   = true;
  let liteModeDefault    = false;
  let ctrlPressed        = false;

  const LOCAL_COURT_RULES = (globalThis.EgovCourtRuleCatalog?.rules || []).map((rule) => ({
    lawId: rule.id,
    lawName: rule.title,
    lawNum: rule.lawNum,
    lawType: rule.lawType || 'Rule',
    localRule: rule.slug,
    aliases: Array.isArray(rule.aliases) ? rule.aliases : [rule.title],
  }));
  const LOCAL_COURT_RULE_BY_ID = new Map(LOCAL_COURT_RULES.map((rule) => [rule.lawId, rule]));

  // 履歴・お気に入りデータ
  let queryHistory     = [];   // 検索クエリ履歴（文字列）
  let openedLawHistory = [];   // 開いた法令履歴（{lawId,lawName,lawNum,lawType,mode,localRule}）
  let favorites        = [];   // お気に入り法令（{lawId,lawName,lawNum,lawType,folderId?}）
  let favFolders       = [];   // お気に入りフォルダ（{id,name}）
  const HIST_MAX = 30;
  const FAV_MAX  = FAVORITES_MAX;

  // パネル状態: null=Mode0, 'law'=Mode2, 'favorites'=Mode3
  let historyMode    = null;
  let histFocusedIdx = -1;
  let shortcutResultQuery = '';
  let isEmptyState   = false; // 入力が空のとき検索履歴をインライン表示中

  // ツールチップ
  let tooltipTimer = null;
  const TOOLTIP_DELAY_MS = 2000;
  const tooltipEl = document.createElement('div');
  tooltipEl.className = 'hist-item-tooltip';
  tooltipEl.style.display = 'none';
  document.body.appendChild(tooltipEl);
  let toastTimer = null;
  const toastEl = document.createElement('div');
  toastEl.className = 'popup-toast';
  toastEl.setAttribute('aria-live', 'polite');
  document.body.appendChild(toastEl);

  function buildLiteViewerUrl(law) {
    const fields = getLawFields(law);
    const lawId = fields.lawId || law?.lawId || '';
    const lawName = fields.lawName || law?.lawName || '';
    if (!lawId) return '';
    const params = new URLSearchParams();
    const localRule = law?.localRule || LOCAL_COURT_RULE_BY_ID.get(lawId)?.localRule || '';
    if (localRule) {
      params.set('localRule', localRule);
      return chrome.runtime.getURL(`viewer.html?${params.toString()}`);
    }
    params.set('lawId', lawId);
    params.set('lawName', lawName || '');
    params.set('sourceUrl', buildLawUrl(lawId));
    return chrome.runtime.getURL(`viewer.html?${params.toString()}`);
  }

  function setHistoryFocusIndex(index) {
    histFocusedIdx = index;
    updateLiteModeTitleBadge();
  }

  function setResultFocusIndex(index) {
    focusedResultIndex = index;
    updateLiteModeTitleBadge();
  }

  function updateLiteModeTitleBadge() {
    if (!liteModeTitleBadge) return;
    const law = historyMode
      ? getHistArray(historyMode)[getFocusedArrayIdx()]
      : !isEmptyState && currentResults[focusedResultIndex];
    liteModeTitleBadge.hidden = !shouldOpenLite(law, ctrlPressed, historyMode === 'law');
  }

  function setCtrlPressed(value) {
    const next = value === true;
    if (ctrlPressed === next) return;
    ctrlPressed = next;
    updateLiteModeTitleBadge();
  }

  function applyLocalChanges(changes) {
    if (changes.openedLawHistory) {
      openedLawHistory = Array.isArray(changes.openedLawHistory.newValue) ? changes.openedLawHistory.newValue : [];
      updateLiteModeTitleBadge();
      if (historyMode === 'law') {
        histListEl.innerHTML = '';
        renderHistList('law');
      }
    }
    if (changes.favorites || changes.favFolders || changes.folderCollapsed) {
      if (changes.favorites) favorites = changes.favorites.newValue || [];
      if (changes.favFolders) favFolders = changes.favFolders.newValue || [];
      if (changes.folderCollapsed) folderCollapsed = changes.folderCollapsed.newValue || {};
      if (historyMode === 'favorites') renderFavoritesPanel();
      updateShortcutStatus();
    }
    if (changes.liteModeDefault) {
      liteModeDefault = changes.liteModeDefault.newValue === true;
      updateLiteModeTitleBadge();
    }
  }

  function shouldOpenLite(law, alternate, fromHistory) {
    if (law && (law.localRule || LOCAL_COURT_RULE_BY_ID.has(getLawFields(law).lawId))) return true;
    const lite = fromHistory ? getRecordedLawMode(law) === 'lite' : liteModeDefault;
    return alternate ? !lite : lite;
  }

  function getRecordedLawMode(law) {
    if (law?.localRule || LOCAL_COURT_RULE_BY_ID.has(law?.lawId)) return 'lite';
    if (law?.mode === 'lite' || law?.mode === 'normal') return law.mode;
    return liteModeDefault ? 'lite' : 'normal';
  }

  function openLaw(law, { alternate = false, fromHistory = false } = {}) {
    const { lawId, lawName, lawNum, lawType } = getLawFields(law);
    if (!lawId) return false;
    const localRule = law?.localRule || LOCAL_COURT_RULE_BY_ID.get(lawId)?.localRule || '';
    const useLite = shouldOpenLite(law, alternate, fromHistory);
    const url = useLite ? buildLiteViewerUrl(law) : buildLawUrl(lawId);
    if (!url) return false;
    pushOpenedLaw({ lawId, lawName, lawNum, lawType, localRule, mode: useLite ? 'lite' : 'normal' });
    chrome.tabs.create({ url });
    window.close();
    return true;
  }

  function showTooltip(el, name, num) {
    clearTimeout(tooltipTimer);
    tooltipEl.style.display = 'none';
    if (!name && !num) return;
    tooltipTimer = setTimeout(() => {
      const rect = el.getBoundingClientRect();
      tooltipEl.innerHTML =
        (name ? `<div class="hist-tooltip-name">${formatLawNameHtml(name)}</div>` : '') +
        (num  ? `<div class="hist-tooltip-num">${escapeHtml(num)}</div>`  : '');
      tooltipEl.style.display = 'block';
      const th = tooltipEl.offsetHeight;
      let top = rect.bottom + 4;
      if (top + th > window.innerHeight - 4) top = rect.top - th - 4;
      tooltipEl.style.top  = Math.max(2, top) + 'px';
      tooltipEl.style.left = Math.max(2, Math.min(rect.left, window.innerWidth - 260)) + 'px';
    }, TOOLTIP_DELAY_MS);
  }

  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipEl.style.display = 'none';
  }

  function getModeMeta(mode) {
    const labels = {
      search: '検索',
      law: '法令履歴',
      favorites: 'お気に入り',
    };

    if (mode === 'law') {
      return { current: labels.law, left: null, right: labels.search };
    }
    if (mode === 'favorites') {
      return { current: labels.favorites, left: labels.search, right: null };
    }
    return { current: labels.search, left: labels.law, right: labels.favorites };
  }

  function syncModeHint(mode) {
    const meta = getModeMeta(mode);

    modeCurrentLabel.textContent = meta.current;

    modeLeftLabel.textContent = meta.left || '';
    modeLeftLabel.hidden = !meta.left;
    mode0NavLeft.hidden = !meta.left;
    mode0NavLeft.title = meta.left ? `${meta.left}へ` : '';

    modeRightLabel.textContent = meta.right || '';
    modeRightLabel.hidden = !meta.right;
    mode0NavRight.hidden = !meta.right;
    mode0NavRight.title = meta.right ? `${meta.right}へ` : '';
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    toastEl.textContent = message;
    toastEl.classList.add('is-visible');
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('is-visible');
    }, 1800);
  }

  // 描画直後に検索入力へフォーカスを戻す（一覧再描画後の共通処理）
  function refocusSearchInput() {
    setTimeout(() => { searchInput.focus(); }, 0);
  }

  // 「e-Govで直接検索する」フォールバックリンクの共通配線
  function wireFallbackLink() {
    resultsEl.querySelector('.fallback-link')?.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: e.currentTarget.dataset.url });
      window.close();
    });
  }

  // ★／☆ お気に入りボタンの表示状態を更新する共通処理
  function applyFavButtonState(btn, isFav, activeClass, { shortcut = false } = {}) {
    if (!btn) return;
    btn.textContent = isFav ? '★' : '☆';
    btn.classList.toggle(activeClass, isFav);
    const suffix = shortcut ? ' (Shift+Enter)' : '';
    btn.title = (isFav ? 'お気に入りから削除' : 'お気に入りに追加') + suffix;
  }

  function isMainModeArrowKey(e) {
    return !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
      && (e.key === 'ArrowLeft' || e.key === 'ArrowRight');
  }

  function isEditableForModeSwitch(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  function canSwitchModeFromSearch() {
    if (historyMode !== null) return true;

    const query = searchInput.value.trim();
    if (query.length === 0) return true;
    if (isShortcutQuery(query)) return true;

    return focusedResultIndex >= 0;
  }

  function handleModeArrowNavigation(e) {
    if (isComposing || e.isComposing || e.keyCode === 229) return false;
    if (!isMainModeArrowKey(e)) return false;

    const activeEl = document.activeElement;
    if (isEditableForModeSwitch(activeEl) && activeEl !== searchInput) return false;
    if (activeEl === searchInput) {
      const start = searchInput.selectionStart ?? 0;
      const end = searchInput.selectionEnd ?? start;
      if (start !== end) return false;
      if (e.key === 'ArrowLeft' && start !== 0) return false;
      if (e.key === 'ArrowRight' && end !== searchInput.value.length) return false;
    }

    if (historyMode === null) {
      if (!canSwitchModeFromSearch()) return false;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        showHistoryPanel('law');
        return true;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        showHistoryPanel('favorites');
        return true;
      }
      return false;
    }

    if (historyMode === 'law' && e.key === 'ArrowRight') {
      e.preventDefault();
      hideHistoryPanel();
      return true;
    }
    if (historyMode === 'favorites' && e.key === 'ArrowLeft') {
      e.preventDefault();
      hideHistoryPanel();
      return true;
    }

    return false;
  }

  // D&D 状態
  let dragFromArrayIdx = -1;
  let dragType         = '';   // 'item' | 'folder'
  let dragFolderIdx    = -1;

  // D&D オートスクロール
  let autoScrollRAF = null;
  function startAutoScroll(speed) {
    if (autoScrollRAF !== null) return;
    (function step() {
      histListEl.scrollTop += speed;
      autoScrollRAF = requestAnimationFrame(step);
    })();
  }
  function stopAutoScroll() {
    if (autoScrollRAF !== null) { cancelAnimationFrame(autoScrollRAF); autoScrollRAF = null; }
  }

  // dragend が発火しない場合（ウィンドウ外でドロップなど）の安全停止
  document.addEventListener('mouseup', () => {
    if (dragType) {
      stopAutoScroll();
      clearDropIndicators();
      dragType         = '';
      dragFolderIdx    = -1;
      dragFromArrayIdx = -1;
    }
  });

  // ================================================
  // UI ユーティリティ
  // ================================================

  // カーソルを一時的に非表示（描画直後のちらつき防止）
  // ※ render系関数で重複していたコードを統一
  function hideCursorBriefly() {
    mainHoverEnabled = false;
    document.documentElement.classList.add('keyboard-nav-hide-cursor');
    document.body.classList.add('keyboard-nav-hide-cursor');
    document.addEventListener('mousemove', () => {
      mainHoverEnabled = true;
      document.documentElement.classList.remove('keyboard-nav-hide-cursor');
      document.body.classList.remove('keyboard-nav-hide-cursor');
    }, { once: true, passive: true });
  }

  // ホバー有効フラグ（描画直後のマウスオーバー誤検知防止）
  // 返り値: () => boolean — true になったらホバー処理を実行してよい
  function makeHoverGuard(delay = 200) {
    let ready = false;
    setTimeout(() => { ready = true; }, delay);
    return () => ready;
  }

  // フォルダ折りたたみ状態 { folderId: true/false }
  let folderCollapsed = {};

  syncModeHint('search');
  setupFavoritesDnD();
  searchInput.focus();
  showEmptyState();

  // 起動直後の入力・手動切替を、後から届いたコマンドで取り消さない。
  let initialModePending = true;
  favFolderBtn.disabled = true;
  const popupStorageKeys = [
    'queryHistory', 'openedLawHistory', 'favorites', 'favFolders', 'folderCollapsed', 'liteModeDefault',
  ];
  // 初期データの取得中に届いた変更は、取得時点の値より優先する。
  let startupChanges = {};
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!startupChanges) return applyLocalChanges(changes);
    for (const key of popupStorageKeys) {
      if (changes[key]) startupChanges[key] = changes[key].newValue;
    }
  });

  // 検索欄を初期化してから、履歴・設定と起動モードを並行して取得する。
  let savedAliases = {};
  async function refreshSavedAliases() {
    const ids = [...new Set([...favorites, ...openedLawHistory].map(item => item.lawId))];
    if (!ids.length) return;
    savedAliases = await chrome.runtime.sendMessage({ type: 'egov-saved-law-aliases', ids }).catch(() => null) || {};
  }
  shared.updateLawCatalog();
  const popupDataReady = chrome.storage.local.get(popupStorageKeys).catch(() => ({}));
  const popupModeReady = chrome.storage.session.get('requestedPopupMode')
    .then(({ requestedPopupMode }) => {
      chrome.storage.session.remove('requestedPopupMode').catch(() => {});
      return requestedPopupMode;
    })
    .catch(() => '');
  const historiesReady = popupDataReady.then(stored => {
    const data = { ...stored, ...startupChanges };
    startupChanges = null;
    if (Array.isArray(data.queryHistory))     queryHistory     = data.queryHistory;
    if (Array.isArray(data.openedLawHistory)) openedLawHistory = data.openedLawHistory;
    if (Array.isArray(data.favorites))        favorites        = data.favorites;
    if (Array.isArray(data.favFolders))       favFolders       = data.favFolders;
    if (data.folderCollapsed && typeof data.folderCollapsed === 'object') folderCollapsed = data.folderCollapsed;
    liteModeDefault = data.liteModeDefault === true;
    updateLiteModeTitleBadge();
    favFolderBtn.disabled = false;

    if (!initialModePending) {
      if (historyMode === 'favorites' && isShortcutQuery(searchInput.value)) updateShortcutStatus();
      else if (historyMode) showHistoryPanel(historyMode);
      else if (!isComposing && !searchInput.value.trim()) showEmptyState();
    }
  });
  historiesReady.then(refreshSavedAliases);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.lawCatalogSummary || changes.favorites || changes.openedLawHistory)) {
      refreshSavedAliases();
    }
  });
  Promise.all([historiesReady, popupModeReady]).then(([, mode]) => {
    if (!initialModePending || isComposing || searchInput.value.trim()) return;
    if (mode === 'law' || mode === 'favorites') showHistoryPanel(mode);
    else showEmptyState();
  });
  document.addEventListener('keydown', (e) => {
    setCtrlPressed(e.ctrlKey || e.key === 'Control');
  }, true);
  document.addEventListener('keyup', (e) => {
    setCtrlPressed(e.ctrlKey && e.key !== 'Control');
  }, true);
  window.addEventListener('blur', () => setCtrlPressed(false));
  document.addEventListener('keydown', (e) => {
    if (handleModeArrowNavigation(e)) e.stopPropagation();
  }, true);
  document.addEventListener('keydown', (e) => {
    const activeEl = document.activeElement;
    if (activeEl === searchInput) return;
    if (isEditableForModeSwitch(activeEl)) return;
    if (document.getElementById('egov-law-shortcut-dialog')) return;
    // Continue the code when typing from its candidate list.
    if (!e.ctrlKey && !e.altKey && !e.metaKey && !e.isComposing && /^[A-Za-z0-9]$/.test(e.key)) {
      e.preventDefault();
      searchInput.value = historyMode === 'favorites' && isShortcutQuery(searchInput.value)
        ? searchInput.value + e.key : e.key;
      searchInput.focus();
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (historyMode !== null) {
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Delete', 'Backspace', 'Enter', 'Escape'].includes(e.key)) {
        handleHistoryKeydown(e);
      }
      return;
    }
    handleMainListKeydown(e);
  });

  // ================================================
  // IME変換中は起動コードの候補だけを表示し、法令検索は確定後に実行
  // ================================================
  searchInput.addEventListener('compositionstart', () => {
    initialModePending = false;
    compositionShortcut = null;
    lawSearch.cancel();
    clearTimeout(debounceTimer);
    showLoading(false);
    committedCompositionQuery = null;
    isComposing = true;
    shortcutStatus.hidden = true;
    if (historyMode !== null) hideHistoryPanel();
  });
  searchInput.addEventListener('compositionend', () => {
    isComposing = false;
    const shortcut = compositionShortcut;
    if (shortcut) {
      // Let Chrome finish applying the committed input before opening the law.
      setTimeout(() => {
        if (compositionShortcut !== shortcut) return;
        compositionShortcut = null;
        if (normalizeShortcutQuery(searchInput.value) === shortcut.code) {
          launchShortcut({ alternate: shortcut.alternate });
        }
      }, 0);
    }
    clearTimeout(debounceTimer);
    const query = searchInput.value.trim();
    committedCompositionQuery = query;
    if (updateShortcutStatus()) return;
    if (query.length >= 1) debounceTimer = setTimeout(() => {
      committedCompositionQuery = null;
      doSearch(query);
    }, 400);
  });
  searchInput.addEventListener('keyup', (e) => {
    if (isComposing && (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter')) {
      compositionShortcut = null;
    }
  });
  searchInput.addEventListener('blur', () => { compositionShortcut = null; });

  // ================================================
  // 通常入力（IME非使用時・400msデバウンス）
  // ================================================
  searchInput.addEventListener('input', (event) => {
    initialModePending = false;
    lawSearch.cancel();
    showLoading(false);
    if (historyMode !== null && (searchInput.value.length > 0 || isComposing) && !isShortcutQuery(searchInput.value)) {
      hideHistoryPanel();
    }
    clearTimeout(debounceTimer);
    if (updateShortcutStatus()) return;
    if (isComposing || event.isComposing) return;
    const query = searchInput.value.trim();
    const justCommitted = committedCompositionQuery === query;
    committedCompositionQuery = null;
    if (query.length >= 2 || (justCommitted && query.length >= 1)) {
      isEmptyState = false;
      debounceTimer = setTimeout(() => doSearch(query), 400);
    } else if (query.length === 0) {
      currentResults     = [];
      setResultFocusIndex(-1);
      showEmptyState();
    } else {
      // 1文字: 検索しないが履歴も非表示
      isEmptyState       = false;
      resultsEl.innerHTML = '';
      currentResults     = [];
      setResultFocusIndex(-1);
    }
  });

  // ================================================
  // キーボードナビゲーション（Mode0）
  // ================================================
  searchInput.addEventListener('keydown', (e) => {
    if (e.isComposing || isComposing || e.keyCode === 229) {
      const value = searchInput.value;
      const confirms = e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter';
      compositionShortcut = confirms && !e.shiftKey && !e.altKey && !e.metaKey && isShortcutQuery(value) && value.length <= 5
        ? { code: normalizeShortcutQuery(value), alternate: e.ctrlKey }
        : null;
      return;
    }
    if (compositionShortcut && e.key === 'Enter') {
      e.preventDefault();
      return;
    }
    if (e.key === 'Enter' && e.shiftKey && historyMode === 'favorites') {
      e.stopPropagation();
      handleHistoryKeydown(e);
      return;
    }
    if (e.key === 'Enter' && !isComposing && !e.isComposing && isShortcutQuery(searchInput.value)) {
      e.preventDefault();
      e.stopPropagation();
      launchShortcut({ alternate: e.ctrlKey });
      return;
    }
    // 履歴パネル表示中はパネル内操作に委譲
    if (historyMode !== null) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        hideHistoryPanel();
        return;
      }
      if (!isComposing && ['Enter', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        e.stopPropagation();
        handleHistoryKeydown(e);
        return;
      }
      return;
    }
    if (handleMainListKeydown(e)) {
      e.stopPropagation();
      return;
    }
  });

  // ================================================
  // 履歴パネル内キー操作
  // ================================================
  function handleHistoryKeydown(e) {
    if (handleModeArrowNavigation(e)) return;

    e.preventDefault();

    if (historyMode === 'favorites' && isShortcutQuery(searchInput.value)) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const count = getHistItemCount();
        if (count) {
          const direction = e.key === 'ArrowDown' ? 1 : -1;
          highlightHistItem((histFocusedIdx + direction + count) % count, { keepInputFocus: true });
          searchInput.focus();
        }
        return;
      }
      if (e.key === 'Backspace') {
        searchInput.value = searchInput.value.slice(0, -1);
        searchInput.focus();
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
    }

    if (e.key === 'ArrowUp')   { moveHistFocus(-1, getHistItemCount()); return; }
    if (e.key === 'ArrowDown') { moveHistFocus(+1, getHistItemCount()); return; }

    if (e.key === 'ArrowLeft') {
      if (historyMode === 'favorites') hideHistoryPanel();  // Mode3 → Mode0（閉じる）
      // Mode2: ◀ は非表示なので何もしない
      return;
    }
    if (e.key === 'ArrowRight' && historyMode === 'law') {
      hideHistoryPanel(); // Mode2 → Mode0（閉じる）
      return;
    }
    if (e.key === 'Delete' && e.ctrlKey) {
      deleteHistItem(getFocusedArrayIdx()); return;
    }
    if (e.key === 'Enter') {
      if (e.shiftKey && historyMode === 'favorites') {
        const favorite = favorites[getFocusedArrayIdx()];
        if (favorite) openFavoriteShortcutEditor(favorite.lawId);
        return;
      }
      if (e.shiftKey && historyMode === 'law') {
        // Mode2: Shift+Enter でお気に入りトグル
        const idx = getFocusedArrayIdx();
        if (idx >= 0 && openedLawHistory[idx]) {
          toggleFavorite(openedLawHistory[idx]);
          // ★ボタン表示を更新
          const items = histListEl.querySelectorAll('.history-item');
          if (items[histFocusedIdx]) {
            const btn = items[histFocusedIdx].querySelector('.hist-fav-btn');
            applyFavButtonState(btn, isFavorite(openedLawHistory[idx].lawId), 'hist-fav-active');
          }
        }
        return;
      }
      selectHistItem(getFocusedArrayIdx(), { alternate: e.ctrlKey }); return;
    }
    if (e.key === 'Escape') { hideHistoryPanel(); return; }
  }

  function clearMainListFocus() {
    resultsEl.querySelectorAll('.result-item').forEach((el) => {
      el.classList.remove('result-item-focused');
    });
    setResultFocusIndex(-1);
  }

  function clearHistoryListFocus() {
    histListEl.querySelectorAll('.history-item').forEach((el) => {
      el.classList.remove('history-item-focused');
    });
    setHistoryFocusIndex(-1);
    hideTooltip();
  }

  function blurSearchInputForListSelection() {
    if (document.activeElement === searchInput) searchInput.blur();
  }

  function focusSearchInputFromList(kind) {
    if (kind === 'history') clearHistoryListFocus();
    else clearMainListFocus();
    searchInput.focus();
  }

  function handleMainListKeydown(e) {
    if (handleModeArrowNavigation(e)) return true;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveFocus(+1);
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveFocus(-1);
      return true;
    }

    if (isEmptyState && e.key === 'Delete' && e.ctrlKey && focusedResultIndex >= 0) {
      e.preventDefault();
      queryHistory.splice(focusedResultIndex, 1);
      persistLocal({ queryHistory });
      const nextIdx = Math.min(focusedResultIndex, queryHistory.length - 1);
      showEmptyState();
      if (nextIdx >= 0) {
        const items = resultsEl.querySelectorAll('.result-item');
        items.forEach((el, i) => el.classList.toggle('result-item-focused', i === nextIdx));
        setResultFocusIndex(nextIdx);
        blurSearchInputForListSelection();
      }
      return true;
    }

    if (e.key === 'Enter' && !isComposing) {
      e.preventDefault();
      if (isEmptyState && focusedResultIndex >= 0 && queryHistory[focusedResultIndex]) {
        const query = queryHistory[focusedResultIndex];
        isEmptyState = false;
        searchInput.value = query;
        doSearch(query);
      } else if (e.ctrlKey) {
        if (focusedResultIndex >= 0 && currentResults[focusedResultIndex]) {
          openResult(currentResults[focusedResultIndex], { alternate: true });
        }
      } else if (e.shiftKey) {
        if (focusedResultIndex >= 0 && currentResults[focusedResultIndex]) {
          const law = currentResults[focusedResultIndex];
          const { lawId } = getLawFields(law);
          toggleFavorite(law);
          showResults(currentResults, currentSearchQuery, currentSearchHasMore, lawId);
        }
      } else {
        if (focusedResultIndex >= 0 && currentResults[focusedResultIndex]) {
          openResult(currentResults[focusedResultIndex]);
        } else {
          const query = searchInput.value.trim();
          if (query) doSearch(query);
        }
      }
      return true;
    }

    return false;
  }

  // ================================================
  // 履歴配列取得・ナビゲーション補助
  // ================================================
  function getHistArray(mode) {
    if (mode === 'search')    return queryHistory;
    if (mode === 'law')       return openedLawHistory;
    if (mode === 'favorites') return favorites;
    return [];
  }

  // .history-item 要素数（favoriteではフォルダヘッダーを除く）
  function getHistItemCount() {
    return histListEl.querySelectorAll('.history-item').length;
  }

  // histFocusedIdx（DOM上のvisual index）から配列インデックスを取得
  function getFocusedArrayIdx() {
    const items = histListEl.querySelectorAll('.history-item');
    const el = items[histFocusedIdx];
    if (!el) return -1;
    return parseInt(el.dataset.idx ?? '-1');
  }

  // ================================================
  // 履歴パネル 表示・切替
  // ================================================
  function showHistoryPanel(mode) {
    initialModePending = false;
    lawSearch.cancel();
    clearTimeout(debounceTimer);
    showLoading(false);
    hideTooltip();
    historyMode = mode;
    setHistoryFocusIndex(-1);
    syncModeHint(mode);
    favFolderBtn.style.display = mode === 'favorites' ? '' : 'none';
    histListEl.innerHTML = '';

    if (mode === 'favorites') {
      renderFavoritesPanel();
    } else {
      renderHistList(mode);
    }

    histPanelEl.style.display = 'flex';
    searchHintEl.style.display = '';
    resultsEl.style.display = 'none';
    searchInput.focus();
  }

  function hideHistoryPanel() {
    hideTooltip();
    historyMode = null;
    setHistoryFocusIndex(-1);
    syncModeHint('search');
    document.body.style.cursor = '';
    histPanelEl.style.display = 'none';
    searchHintEl.style.display = '';
    resultsEl.style.display = '';
    favFolderBtn.style.display = 'none';
    document.getElementById('folderDelConfirm')?.remove();
    searchInput.focus();
    if (!searchInput.value.trim()) showEmptyState();
  }

  // ================================================
  // 空欄状態: 検索履歴をインライン表示（resultsEl 内）
  // ================================================
  function showEmptyState() {
    if (historyMode !== null) return; // パネル表示中は割り込まない
    isEmptyState       = true;
    setResultFocusIndex(-1);
    currentResults     = [];
    resultsEl.innerHTML = '';

    if (queryHistory.length === 0) return;

    const isHoverReady = makeHoverGuard();

    const label = document.createElement('div');
    label.className   = 'results-label';
    label.textContent = `検索履歴 ${queryHistory.length}件 ｜ ↑↓ 選択 ｜ Enter 検索 ｜ Ctrl+Del 削除`;
    resultsEl.appendChild(label);

    const list = document.createElement('ul');
    list.className = 'results-list';

    queryHistory.forEach((query, i) => {
      const li = document.createElement('li');
      li.className      = 'result-item';
      li.dataset.histIdx = String(i);
      li.innerHTML =
        `<span class="hist-icon">${searchIconSvg}</span>` +
        `<span class="hist-text">${escapeHtml(query)}</span>` +
        `<button class="hist-del-btn" title="削除 (Ctrl+Del)">×</button>`;

      li.querySelector('.hist-del-btn').addEventListener('click', (ev) => {
        ev.stopPropagation();
        queryHistory.splice(i, 1);
        persistLocal({ queryHistory });
        showEmptyState();
        searchInput.focus();
      });
      li.addEventListener('mouseenter', () => {
        if (!isHoverReady() || !mainHoverEnabled) return;
        const items = resultsEl.querySelectorAll('.result-item');
        items.forEach((el, j) => el.classList.toggle('result-item-focused', j === i));
        setResultFocusIndex(i);
        blurSearchInputForListSelection();
      });
      li.addEventListener('click', (ev) => {
        if (ev.target instanceof Element && ev.target.closest('.hist-del-btn')) return;
        isEmptyState = false;
        searchInput.value = query;
        doSearch(query);
      });
      list.appendChild(li);
    });
    resultsEl.appendChild(list);
  }

  // ================================================
  // 通常履歴リスト描画（Mode2）
  // ================================================
  function renderHistList(mode) {
    const hist = getHistArray(mode);

    hideCursorBriefly();
    const isHoverReady = makeHoverGuard();

    if (hist.length === 0) {
      const empty = document.createElement('li');
      empty.className   = 'history-empty';
      empty.textContent = '履歴はありません';
      histListEl.appendChild(empty);
      setHistoryFocusIndex(-1);
      return;
    }

    hist.forEach((item, i) => {
      const li = document.createElement('li');
      li.className  = 'history-item';
      li.dataset.idx = i;

      let inner = '';
      if (mode === 'search') {
        inner =
          `<span class="hist-icon">${searchIconSvg}</span>` +
          `<span class="hist-text">${escapeHtml(item)}</span>`;
      } else if (mode === 'law') {
        const fav = isFavorite(item.lawId);
        const isLite = getRecordedLawMode(item) === 'lite';
        inner =
          `<span class="hist-icon">📄</span>` +
          `<span class="hist-law-mode${isLite ? ' is-lite' : ''}">${isLite ? 'Lite' : 'e-Gov'}</span>` +
          `<span class="hist-text">${formatLawNameHtml(item.lawName)}</span>` +
          `<button class="hist-fav-btn${fav ? ' hist-fav-active' : ''}" title="${fav ? 'お気に入りから削除' : 'お気に入りに追加'}">${fav ? '★' : '☆'}</button>`;
        // ツールチップ用データ属性（法令名＋法令番号）
        li.dataset.tooltipName = item.lawName || '';
        li.dataset.tooltipNum  = item.lawNum  || '';
      }
      inner += `<button class="hist-del-btn" title="削除 (Ctrl+Del)">×</button>`;
      li.innerHTML = inner;

      // ★ ボタン（Mode2 のみ）
      if (mode === 'law') {
        li.querySelector('.hist-fav-btn').addEventListener('click', (ev) => {
          ev.stopPropagation();
          toggleFavorite(item);
          applyFavButtonState(ev.currentTarget, isFavorite(item.lawId), 'hist-fav-active');
          refocusSearchInput();
        });
      }

      // × ボタン
      li.querySelector('.hist-del-btn').addEventListener('click', (ev) => {
        ev.stopPropagation();
        deleteHistItem(parseInt(li.dataset.idx));
        refocusSearchInput();
      });

      li.addEventListener('mouseenter', () => {
        if (isHoverReady() && mainHoverEnabled) {
          highlightHistItem(i);
          if (mode === 'law') showTooltip(li, li.dataset.tooltipName, li.dataset.tooltipNum);
        }
      });
      li.addEventListener('mouseleave', () => hideTooltip());
      li.addEventListener('click', (ev) => {
        if (ev.target instanceof Element && (ev.target.closest('.hist-del-btn') || ev.target.closest('.hist-fav-btn'))) return;
        selectHistItem(parseInt(li.dataset.idx), { alternate: ev.ctrlKey });
      });
      histListEl.appendChild(li);
    });
    highlightHistItem(0);
  }

  // ================================================
  // お気に入りパネル描画（Mode3）フォルダ対応
  // ================================================
  function renderFavoritesPanel() {
    histListEl.innerHTML = '';
    // 確認ダイアログが残っていたら除去
    document.getElementById('folderDelConfirm')?.remove();

    hideCursorBriefly();
    const isHoverReady = makeHoverGuard();

    const value = searchInput.value;
    const code = isShortcutQuery(value) ? normalizeShortcutQuery(value) : '';
    favFolderBtn.style.display = code ? 'none' : '';
    if (code) {
      shortcutResultQuery = value;
      // Search all folders, including collapsed ones, without changing saved order.
      const matches = favorites.map((item, arrayIdx) => ({ ...item, arrayIdx }))
        .filter(item => typeof item.shortcut === 'string' && item.shortcut.toUpperCase().startsWith(code))
        .sort((a, b) => Number(b.shortcut.toUpperCase() === code) - Number(a.shortcut.toUpperCase() === code));
      matches.forEach((item, visualIdx) => {
        const li = createFavItemLi(item, item.arrayIdx, visualIdx, isHoverReady);
        li.draggable = false;
        histListEl.appendChild(li);
      });
      setHistoryFocusIndex(-1);
      if (matches.length) highlightHistItem(0, { keepInputFocus: true });
      else {
        const empty = document.createElement('li');
        empty.className = 'history-empty shortcut-empty';
        empty.textContent = '一致する起動コードはありません';
        histListEl.appendChild(empty);
      }
      return;
    }
    shortcutResultQuery = '';

    if (favorites.length === 0 && favFolders.length === 0) {
      const empty = document.createElement('li');
      empty.className   = 'history-empty';
      empty.textContent = 'お気に入りはありません';
      histListEl.appendChild(empty);
      setHistoryFocusIndex(-1);
      return;
    }

    // ---- 全折りたたみ/全展開コントロールバー ----
    if (favFolders.length > 0) {
      const bar = document.createElement('li');
      bar.className = 'fav-control-bar';
      bar.innerHTML =
        `<button class="fav-ctrl-btn" data-action="collapse-all">全折りたたみ</button>` +
        `<button class="fav-ctrl-btn" data-action="expand-all">全展開</button>`;
      bar.querySelector('[data-action="collapse-all"]').addEventListener('click', () => {
        favFolders.forEach(f => { folderCollapsed[f.id] = true; });
        folderCollapsed['__uncat__'] = true;
        persistLocal({ folderCollapsed });
        renderFavoritesPanel();
        refocusSearchInput();
      });
      bar.querySelector('[data-action="expand-all"]').addEventListener('click', () => {
        favFolders.forEach(f => { folderCollapsed[f.id] = false; });
        folderCollapsed['__uncat__'] = false;
        persistLocal({ folderCollapsed });
        renderFavoritesPanel();
        refocusSearchInput();
      });
      histListEl.appendChild(bar);
    }

    let visualIdx = 0; // .history-item の DOM 順インデックス

    // ---- フォルダ（名前付きフォルダを先に）----
    favFolders.forEach((folder, folderIdx) => {
      const folderItems = favorites
        .map((fav, arrayIdx) => ({ ...fav, arrayIdx }))
        .filter(fav => fav.folderId === folder.id);

      const collapsed    = !!folderCollapsed[folder.id];
      const folderHeader = createFolderHeaderEl(folder, folderIdx, collapsed);
      histListEl.appendChild(folderHeader);

      if (!collapsed) {
        if (folderItems.length === 0) {
          const emptyZone = document.createElement('li');
          emptyZone.className = 'fav-folder-empty-zone';
          emptyZone.textContent = 'ここにドロップ';
          emptyZone.dataset.folderId = folder.id;
          histListEl.appendChild(emptyZone);
        } else {
          folderItems.forEach(item => {
            const li = createFavItemLi(item, item.arrayIdx, visualIdx++, isHoverReady);
            li.classList.add('fav-folder-item');
            histListEl.appendChild(li);
          });
        }
      }
    });

    // ---- 未分類フォルダ（最下部固定）----
    const uncatItems = favorites
      .map((item, arrayIdx) => ({ ...item, arrayIdx }))
      .filter(item => !item.folderId);

    const uncatCollapsed = !!folderCollapsed['__uncat__'];
    const uncatHeader = createUncatFolderHeaderEl(uncatCollapsed);
    histListEl.appendChild(uncatHeader);

    if (!uncatCollapsed) {
      if (uncatItems.length === 0) {
        const emptyZone = document.createElement('li');
        emptyZone.className = 'fav-folder-empty-zone';
        emptyZone.textContent = 'ここにドロップ';
        emptyZone.dataset.folderId = '';
        histListEl.appendChild(emptyZone);
      } else {
        uncatItems.forEach(item => {
          const li = createFavItemLi(item, item.arrayIdx, visualIdx++, isHoverReady);
          li.classList.add('fav-folder-item');
          histListEl.appendChild(li);
        });
      }
    }

    if (visualIdx > 0) {
      setHistoryFocusIndex(-1);
      highlightHistItem(0);
    } else {
      setHistoryFocusIndex(-1);
    }
  }

  function openFavoriteShortcutEditor(lawId) {
    hideTooltip();
    editLawShortcut(lawId, { onSaved(updated) {
      favorites = updated;
      renderFavoritesPanel();
      updateShortcutStatus();
    } }).catch(error => showToast(error.message));
  }

  // isHoverReady: () => boolean（makeHoverGuard の戻り値）
  function createFavItemLi(item, arrayIdx, visualIdx, isHoverReady) {
    const li = document.createElement('li');
    li.className   = 'history-item fav-item';
    li.draggable   = true;
    li.dataset.idx = arrayIdx;
    li.dataset.folderId = item.folderId || '';

    li.innerHTML =
      `<span class="hist-icon">★</span>` +
      `<span class="hist-text">${formatLawNameHtml(item.lawName)}</span>` +
      `<button type="button" class="fav-shortcut-btn" title="起動ショートカットを設定 (Shift+Enter)">${escapeHtml(item.shortcut || '未設定')}</button>` +
      `<button class="hist-del-btn" title="削除 (Ctrl+Del)">×</button>`;
    li.querySelector('.fav-shortcut-btn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      openFavoriteShortcutEditor(item.lawId);
    });
    li.dataset.tooltipName = item.lawName || '';
    li.dataset.tooltipNum  = item.lawNum  || '';

    li.querySelector('.hist-del-btn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      hideTooltip();
      deleteHistItem(parseInt(li.dataset.idx));
      refocusSearchInput();
    });

    li.addEventListener('mouseenter', () => {
      if (isHoverReady() && mainHoverEnabled) {
        highlightHistItem(visualIdx, { scroll: false });
        showTooltip(li, li.dataset.tooltipName, li.dataset.tooltipNum);
      }
    });
    li.addEventListener('mouseleave', () => hideTooltip());
    li.addEventListener('click', (ev) => {
      if (ev.target instanceof Element && ev.target.closest('.hist-del-btn, .fav-shortcut-btn')) return;
      selectHistItem(parseInt(li.dataset.idx), { alternate: ev.ctrlKey });
    });

    // ---- Drag & Drop (dragstart/dragend のみ。dragover/drop は委譲ハンドラで処理) ----
    li.addEventListener('dragstart', (e) => {
      dragType         = 'item';
      dragFromArrayIdx = arrayIdx;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', arrayIdx.toString());
      setTimeout(() => li.classList.add('fav-dragging'), 0);
    });
    li.addEventListener('dragend', () => {
      li.classList.remove('fav-dragging');
      clearDropIndicators();
      stopAutoScroll();
      dragFromArrayIdx = -1;
      dragType         = '';
    });

    return li;
  }

  function createFolderHeaderEl(folder, folderIdx, collapsed) {
    const li = document.createElement('li');
    li.className   = 'fav-folder-header';
    li.draggable   = true;
    li.dataset.folderId  = folder.id;
    li.dataset.folderIdx = folderIdx;   // 委譲ハンドラで参照
    li.innerHTML =
      `<button class="fav-folder-toggle" title="${collapsed ? '展開' : '折りたたみ'}">${collapsed ? '▶' : '▼'}</button>` +
      `<span class="fav-folder-icon">📁</span>` +
      `<span class="fav-folder-name">${escapeHtml(folder.name)}</span>` +
      `<button class="fav-folder-rename-btn" title="フォルダ名を変更">✏️</button>` +
      `<button class="fav-folder-del-btn" title="フォルダを削除">×</button>`;

    // 折りたたみトグル
    li.querySelector('.fav-folder-toggle').addEventListener('click', (ev) => {
      ev.stopPropagation();
      folderCollapsed[folder.id] = !folderCollapsed[folder.id];
      persistLocal({ folderCollapsed });
      renderFavoritesPanel();
      refocusSearchInput();
    });

    li.querySelector('.fav-folder-rename-btn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      renameFolder(folder.id, folderIdx);
    });

    li.querySelector('.fav-folder-del-btn').addEventListener('click', (ev) => {
      ev.stopPropagation();
      confirmDeleteFolder(folder.id, folder.name);
      refocusSearchInput();
    });

    // D&D: dragstart/dragend のみ。dragover/drop は委譲ハンドラで処理
    li.addEventListener('dragstart', (e) => {
      if (e.target instanceof Element && e.target.closest('.fav-folder-toggle, .fav-folder-del-btn, .fav-folder-rename-btn')) { e.preventDefault(); return; }
      dragType      = 'folder';
      dragFolderIdx = folderIdx;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', 'folder:' + folderIdx);
      setTimeout(() => li.classList.add('fav-dragging'), 0);
    });
    li.addEventListener('dragend', () => {
      li.classList.remove('fav-dragging');
      clearDropIndicators();
      stopAutoScroll();
      dragType      = '';
      dragFolderIdx = -1;
    });

    return li;
  }

  // 未分類フォルダのヘッダー要素を生成（D&D 不可、削除ボタンなし）
  function createUncatFolderHeaderEl(collapsed) {
    const li = document.createElement('li');
    li.className = 'fav-folder-header fav-uncat-header';
    li.draggable = false;
    li.dataset.folderId = ''; // 空文字 → drop 処理で || null = null（未分類扱い）
    li.innerHTML =
      `<button class="fav-folder-toggle" title="${collapsed ? '展開' : '折りたたみ'}">${collapsed ? '▶' : '▼'}</button>` +
      `<span class="fav-folder-icon">📁</span>` +
      `<span class="fav-folder-name">未分類</span>`;
    li.querySelector('.fav-folder-toggle').addEventListener('click', (ev) => {
      ev.stopPropagation();
      folderCollapsed['__uncat__'] = !folderCollapsed['__uncat__'];
      persistLocal({ folderCollapsed });
      renderFavoritesPanel();
      refocusSearchInput();
    });
    return li;
  }

  // ================================================
  // フォルダ名インライン編集
  // ================================================
  function renameFolder(folderId, folderIdx) {
    const li = histListEl.querySelector(`.fav-folder-header[data-folder-id="${folderId}"]`);
    if (!li) return;
    const currentName = favFolders[folderIdx]?.name || '';

    li.draggable = false;   // リネーム中はD&D無効
    li.innerHTML =
      `<input type="text" class="fav-folder-rename-input" value="${escapeHtml(currentName)}" maxlength="30" placeholder="フォルダ名">` +
      `<button class="fav-folder-rename-ok" title="確定">✓</button>` +
      `<button class="fav-folder-rename-cancel" title="キャンセル">✕</button>`;

    const input = li.querySelector('.fav-folder-rename-input');
    input.select();
    input.focus();

    // 二重実行防止フラグ（Enterキーリピート等への対策）
    let done = false;

    function confirmRename() {
      if (done) return;
      done = true;
      input.removeEventListener('keydown', onKeydown);
      const newName = input.value.trim();
      if (newName && newName !== currentName) {
        favFolders[folderIdx].name = newName;
        persistLocal({ favFolders });
      }
      renderFavoritesPanel();
      refocusSearchInput();
    }
    function cancelRename() {
      if (done) return;
      done = true;
      input.removeEventListener('keydown', onKeydown);
      renderFavoritesPanel();
      refocusSearchInput();
    }
    function onKeydown(ev) {
      ev.stopPropagation();
      if (ev.key === 'Enter')  confirmRename();
      if (ev.key === 'Escape') cancelRename();
    }

    li.querySelector('.fav-folder-rename-ok').addEventListener('click', confirmRename);
    li.querySelector('.fav-folder-rename-cancel').addEventListener('click', cancelRename);
    input.addEventListener('keydown', onKeydown);
  }

  function clearDropIndicators() {
    histListEl.querySelectorAll('.fav-drop-above, .fav-drop-below, .fav-drop-folder')
      .forEach(el => el.classList.remove('fav-drop-above', 'fav-drop-below', 'fav-drop-folder'));
  }

  // ================================================
  // お気に入り D&D イベント委譲ハンドラ（histListEl に一度だけ登録）
  // ================================================
  function setupFavoritesDnD() {
    const TARGETS = '.fav-folder-header, .fav-item, .fav-folder-empty-zone';

    // Y 座標に最も近いフォルダヘッダー要素を返す（フォルダ間の隙間でもドロップを確実にするため）
    function findNearestFolderHeader(clientY) {
      // 未分類フォルダは D&D 並べ替えの対象外なので除く
      const headers = [...histListEl.querySelectorAll('.fav-folder-header:not(.fav-uncat-header)')];
      if (headers.length === 0) return null;
      let best = null, bestDist = Infinity;
      for (const h of headers) {
        const rect = h.getBoundingClientRect();
        const center = rect.top + rect.height / 2;
        const dist = Math.abs(clientY - center);
        if (dist < bestDist) { bestDist = dist; best = h; }
      }
      return best;
    }

    histListEl.addEventListener('dragover', (e) => {
      if (historyMode !== 'favorites') return;
      if (!dragType) return;

      // dragType が設定されている場合は常に preventDefault（フォルダ間の隙間でも drop を発火させる）
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      clearDropIndicators();

      // オートスクロール（端から48px 以内でスクロール）
      const listRect = histListEl.getBoundingClientRect();
      const edge = 48;
      if (e.clientY < listRect.top + edge) {
        startAutoScroll(-4);
      } else if (e.clientY > listRect.bottom - edge) {
        startAutoScroll(+4);
      } else {
        stopAutoScroll();
      }

      if (dragType === 'folder') {
        // セル間の隙間にいる場合も位置ベースで最近傍フォルダを探してインジケーターを表示
        const nearest = findNearestFolderHeader(e.clientY);
        if (!nearest || parseInt(nearest.dataset.folderIdx) === dragFolderIdx) return;
        const rect = nearest.getBoundingClientRect();
        nearest.classList.add(e.clientY < rect.top + rect.height / 2 ? 'fav-drop-above' : 'fav-drop-below');

      } else if (dragType === 'item') {
        const target = e.target instanceof Element ? e.target.closest(TARGETS) : null;
        if (!target) return;
        if (target.classList.contains('fav-item')) {
          const rect = target.getBoundingClientRect();
          target.classList.add(e.clientY < rect.top + rect.height / 2 ? 'fav-drop-above' : 'fav-drop-below');
        } else {
          target.classList.add('fav-drop-folder');
        }
      }
    });

    histListEl.addEventListener('dragleave', (e) => {
      if (!histListEl.contains(e.relatedTarget)) { clearDropIndicators(); stopAutoScroll(); }
    });

    histListEl.addEventListener('drop', (e) => {
      if (historyMode !== 'favorites') return;
      if (!dragType) return;
      e.preventDefault();
      stopAutoScroll();
      clearDropIndicators();

      if (dragType === 'folder') {
        // 位置ベースで最近傍フォルダを特定してリオーダー
        const nearest = findNearestFolderHeader(e.clientY);
        if (!nearest) return;
        const fromIdx = dragFolderIdx;
        const toIdx   = parseInt(nearest.dataset.folderIdx);
        if (isNaN(toIdx) || fromIdx === toIdx || fromIdx < 0) return;

        const rect         = nearest.getBoundingClientRect();
        const insertBefore = e.clientY < rect.top + rect.height / 2;
        const [moved]      = favFolders.splice(fromIdx, 1);
        const adjustedTo   = toIdx > fromIdx ? toIdx - 1 : toIdx;
        favFolders.splice(insertBefore ? adjustedTo : adjustedTo + 1, 0, moved);

        persistLocal({ favFolders });
        renderFavoritesPanel();
        refocusSearchInput();

      } else if (dragType === 'item') {
        const target = e.target instanceof Element ? e.target.closest(TARGETS) : null;
        if (!target) return;
        const fromIdx = parseInt(e.dataTransfer.getData('text/plain'));
        if (isNaN(fromIdx) || fromIdx < 0 || fromIdx >= favorites.length) return;

        const lawId = favorites[fromIdx].lawId;
        const move = { folderId: target.dataset.folderId || null };
        if (target.classList.contains('fav-item')) {
          const toIdx = parseInt(target.dataset.idx);
          if (isNaN(toIdx) || fromIdx === toIdx) return;
          const rect         = target.getBoundingClientRect();
          const insertBefore = e.clientY < rect.top + rect.height / 2;
          move.targetId = favorites[toIdx].lawId;
          move.before = insertBefore;
          const [moved]      = favorites.splice(fromIdx, 1);
          moved.folderId     = target.dataset.folderId || null;
          const adjustedTo   = toIdx > fromIdx ? toIdx - 1 : toIdx;
          favorites.splice(insertBefore ? adjustedTo : adjustedTo + 1, 0, moved);

        } else if (target.classList.contains('fav-folder-header')) {
          // fav-uncat-header は dataset.folderId = '' なので || null で null（未分類）になる
          favorites[fromIdx].folderId = target.dataset.folderId || null;
        } else if (target.classList.contains('fav-folder-empty-zone')) {
          favorites[fromIdx].folderId = target.dataset.folderId || null;
        }

        saveFavoriteChange({ lawId, move });
        renderFavoritesPanel();
        refocusSearchInput();
      }
    });
  }

  // ================================================
  // フォルダ作成
  // ================================================
  favFolderBtn.addEventListener('click', () => {
    showCreateFolderForm();
  });

  function showCreateFolderForm() {
    if (histListEl.querySelector('.fav-create-folder-row')) {
      histListEl.querySelector('.fav-folder-name-input')?.focus();
      return;
    }
    const row = document.createElement('li');
    row.className = 'fav-create-folder-row';
    row.innerHTML =
      `<input type="text" class="fav-folder-name-input" placeholder="フォルダ名を入力" maxlength="30">` +
      `<button class="fav-folder-create-ok">作成</button>` +
      `<button class="fav-folder-create-cancel">✕</button>`;

    const input = row.querySelector('.fav-folder-name-input');
    row.querySelector('.fav-folder-create-ok').addEventListener('click', () => {
      createFolderFromInput(input.value.trim());
    });
    row.querySelector('.fav-folder-create-cancel').addEventListener('click', () => {
      row.remove();
      searchInput.focus();
    });
    input.addEventListener('keydown', (ev) => {
      ev.stopPropagation();
      if (ev.key === 'Enter') createFolderFromInput(input.value.trim());
      if (ev.key === 'Escape') { row.remove(); searchInput.focus(); }
    });

    histListEl.insertBefore(row, histListEl.firstChild);
    input.focus();
  }

  function createFolderFromInput(name) {
    if (!name) return;
    const folder = {
      id:   Date.now().toString(36) + Math.random().toString(36).slice(2),
      name,
    };
    favFolders.push(folder);
    persistLocal({ favFolders });
    renderFavoritesPanel();
    refocusSearchInput();
  }

  // ================================================
  // フォルダ削除確認ダイアログ
  // ================================================
  function confirmDeleteFolder(folderId, folderName) {
    document.getElementById('folderDelConfirm')?.remove();

    const div = document.createElement('div');
    div.id = 'folderDelConfirm';
    div.className = 'folder-del-confirm';
    div.innerHTML =
      `<div class="folder-del-confirm-msg">` +
        `フォルダ「${escapeHtml(folderName)}」を削除します。<br>フォルダ内の法令をどうしますか？` +
      `</div>` +
      `<div class="folder-del-confirm-btns">` +
        `<button class="fdc-root">未分類に移動</button>` +
        `<button class="fdc-del">お気に入りから削除</button>` +
        `<button class="fdc-cancel">キャンセル</button>` +
      `</div>`;

    // historyPanel の先頭（リストの前）に挿入
    histPanelEl.insertBefore(div, histListEl);

    div.querySelector('.fdc-root').addEventListener('click', () => {
      favorites.forEach(f => { if (f.folderId === folderId) f.folderId = null; });
      favFolders = favFolders.filter(f => f.id !== folderId);
      saveFavoriteChange({ removeFolder: folderId });
      div.remove();
      renderFavoritesPanel();
      refocusSearchInput();
    });
    div.querySelector('.fdc-del').addEventListener('click', () => {
      favorites  = favorites.filter(f => f.folderId !== folderId);
      favFolders = favFolders.filter(f => f.id !== folderId);
      saveFavoriteChange({ removeFolder: folderId, removeContents: true });
      div.remove();
      renderFavoritesPanel();
      refocusSearchInput();
    });
    div.querySelector('.fdc-cancel').addEventListener('click', () => {
      div.remove();
      refocusSearchInput();
    });
  }

  // ================================================
  // 履歴ハイライト・フォーカス移動
  // ================================================
  function ensureFavoriteFolderHeaderVisible(itemEl) {
    if (historyMode !== 'favorites' || !itemEl) return;

    const folderId = itemEl.dataset.folderId ?? '';
    const header = [...histListEl.querySelectorAll('.fav-folder-header')]
      .find((el) => (el.dataset.folderId ?? '') === folderId);
    if (!header) return;

    const listTop = histListEl.getBoundingClientRect().top + histListEl.clientTop;
    const headerTop = header.getBoundingClientRect().top;
    if (headerTop >= listTop) return;

    // 選択行が隠れる場合は見出しに戻らず、上の余白も残りの高さに合わせる。
    const spare = histListEl.clientHeight - (itemEl.getBoundingClientRect().bottom - headerTop);
    if (spare < 0) return;
    histListEl.scrollTop -= listTop - headerTop + Math.min(4, spare);
  }

  function highlightHistItem(idx, { keepInputFocus = false, scroll = true } = {}) {
    const items = histListEl.querySelectorAll('.history-item');
    items.forEach((el, i) => el.classList.toggle('history-item-focused', i === idx));
    if (idx >= 0 && items[idx]) {
      if (!keepInputFocus && !isComposing) blurSearchInputForListSelection();
      if (scroll) {
        items[idx].scrollIntoView({ block: 'nearest' });
        ensureFavoriteFolderHeaderVisible(items[idx]);
      }
      // キーボードフォーカス時もツールチップ表示
      const el = items[idx];
      if (el.dataset.tooltipName || el.dataset.tooltipNum) {
        showTooltip(el, el.dataset.tooltipName || '', el.dataset.tooltipNum || '');
      } else {
        hideTooltip();
      }
    }
    setHistoryFocusIndex(idx);
  }

  function moveHistFocus(dir, len) {
    if (len === 0) return;
    hideCursorBriefly();
    if (histFocusedIdx === 0 && dir < 0) {
      focusSearchInputFromList('history');
      return;
    }
    if (histFocusedIdx === len - 1 && dir > 0) {
      focusSearchInputFromList('history');
      return;
    }
    const next = (histFocusedIdx + dir + len) % len;
    highlightHistItem(next);
  }

  function deleteHistItem(arrayIdx) {
    if (arrayIdx < 0) return;
    const hist = getHistArray(historyMode);
    if (arrayIdx >= hist.length) return;
    const [removed] = hist.splice(arrayIdx, 1);
    if (historyMode === 'law') {
      chrome.runtime.sendMessage({ type: 'egov-delete-law-history', law: removed }).then(response => {
        if (!response?.ok) throw new Error();
      }).catch(async () => {
        const stored = await chrome.storage.local.get('openedLawHistory');
        applyLocalChanges({ openedLawHistory: { newValue: stored.openedLawHistory } });
        showToast('履歴を削除できませんでした');
      });
    } else {
      if (historyMode === 'search') persistLocal({ queryHistory: hist });
      else saveFavoriteChange({ lawId: removed.lawId, enabled: false });
    }

    if (historyMode === 'favorites') {
      renderFavoritesPanel();
    } else {
      // DOM から該当アイテムを削除してインデックスを更新
      const items = histListEl.querySelectorAll('.history-item');
      const domIdx = [...items].findIndex(el => parseInt(el.dataset.idx) === arrayIdx);
      if (domIdx >= 0 && items[domIdx]) items[domIdx].remove();

      if (hist.length === 0) {
        const empty = document.createElement('li');
        empty.className   = 'history-empty';
        empty.textContent = '履歴はありません';
        histListEl.appendChild(empty);
        setHistoryFocusIndex(-1);
      } else {
        // dataset.idx を振り直す
        histListEl.querySelectorAll('.history-item').forEach((el, i) => { el.dataset.idx = i; });
        const newVisualIdx = Math.min(domIdx, hist.length - 1);
        setHistoryFocusIndex(-1);
        highlightHistItem(newVisualIdx);
      }
    }
  }

  function selectHistItem(arrayIdx, { alternate = false } = {}) {
    if (arrayIdx < 0) return;
    hideTooltip();
    if (historyMode === 'search') {
      const query = queryHistory[arrayIdx];
      if (!query) return;
      hideHistoryPanel();
      searchInput.value = query;
      doSearch(query);
    } else {
      const law = getHistArray(historyMode)[arrayIdx];
      if (!law) return;
      // お気に入り・法令履歴どちらから開いた場合も「開いた法令履歴」に追加
      if (!openLaw(law, { alternate, fromHistory: historyMode === 'law' })) {
        showToast('法令を開けませんでした');
      }
    }
  }

  // Mode0 の ◀ ▶ ボタンクリック（searchHint 内）
  mode0NavLeft.addEventListener('click', () => {
    if (historyMode === null) showHistoryPanel('law');
    else if (historyMode === 'favorites') hideHistoryPanel();
  });
  mode0NavRight.addEventListener('click', () => {
    if (historyMode === null) showHistoryPanel('favorites');
    else if (historyMode === 'law') hideHistoryPanel();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) hideTooltip();
  });

  // フォーム送信
  searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (isComposing || compositionShortcut) return;
    if (isShortcutQuery(searchInput.value)) {
      launchShortcut();
      return;
    }
    const query = searchInput.value.trim();
    if (query) {
      doSearch(query);
      return;
    }
    if (focusedResultIndex >= 0 && currentResults[focusedResultIndex])
      openResult(currentResults[focusedResultIndex]);
  });

  // ボトムバーの外部リンク
  document.querySelectorAll('.footer-link').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: link.dataset.url });
      window.close();
    });
  });

  // 設定ボタン
  document.getElementById('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
  function openManual() {
    chrome.runtime.sendMessage({ type: 'egov-open-manual-page' }).finally(() => window.close());
  }
  document.getElementById('openManual').addEventListener('click', openManual);
  document.addEventListener('keydown', (e) => {
    if (!e.altKey || e.ctrlKey || e.metaKey || e.isComposing || isComposing || e.key.toLowerCase() !== 'm') return;
    e.preventDefault();
    if (!e.repeat) openManual();
  });

  // ================================================
  // フォーカス移動（↑↓キー・検索結果）
  // ================================================
  function moveFocus(direction) {
    const items = resultsEl.querySelectorAll('.result-item');
    if (items.length === 0) return;
    hideCursorBriefly();
    if (focusedResultIndex === 0 && direction < 0) {
      focusSearchInputFromList('main');
      return;
    }
    if (focusedResultIndex === items.length - 1 && direction > 0) {
      focusSearchInputFromList('main');
      return;
    }
    if (focusedResultIndex >= 0 && items[focusedResultIndex])
      items[focusedResultIndex].classList.remove('result-item-focused');
    let next = focusedResultIndex + direction;
    if (next < 0)             next = items.length - 1;
    if (next >= items.length) next = 0;
    setResultFocusIndex(next);
    items[focusedResultIndex].classList.add('result-item-focused');
    items[focusedResultIndex].scrollIntoView({ block: 'nearest' });
    blurSearchInputForListSelection();
  }

  function openResult(law, options = {}) {
    openLaw(law, options);
  }

  // ================================================
  // API検索
  // ================================================
  async function doSearch(query) {
    clearTimeout(debounceTimer);
    committedCompositionQuery = null;
    // Every search entry point (including history) excludes ASCII-only codes.
    if (isShortcutQuery(query)) {
      lawSearch.cancel();
      showLoading(false);
      updateShortcutStatus();
      return;
    }
    if (historyMode !== null) hideHistoryPanel();
    isEmptyState       = false;
    setResultFocusIndex(-1);
    showLoading(true);
    const status = resultsEl.querySelector('.loading');
    const request = lawSearch.start(query, status);
    const isCurrent = () => request.isCurrent() && request.status === status;
    try {
      const normalize = value => String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
      const normalizedQuery = normalize(query);
      const localLaws = LOCAL_COURT_RULES.filter((rule) =>
        rule.aliases.some(alias => normalize(alias).includes(normalizedQuery) || normalizedQuery.includes(normalize(alias)))
      );
      const remote = request.promise.then(laws => ({ laws }), error => ({ error }));
      await historiesReady;
      if (!isCurrent()) return;
      const matches = new Map();
      for (const law of [...favorites, ...openedLawHistory]) {
        if (!law?.lawId || matches.has(law.lawId)) continue;
        if (normalize(law.lawName).includes(normalizedQuery) || normalize(law.lawNum).includes(normalizedQuery) ||
            savedAliases[law.lawId]?.some(alias => alias.includes(normalizedQuery))) {
          matches.set(law.lawId, law);
        }
      }
      for (const rule of localLaws) matches.set(rule.lawId, rule);
      if (matches.size) {
        showResults([...matches.values()], query);
        pushQueryHistory(query);
      }

      const { laws, error } = await remote;
      if (!isCurrent()) return;
      if (error) {
        if (!matches.size) throw error;
        request.status.className = 'saved-results-notice';
        request.status.textContent = error.name === 'TimeoutError'
          ? 'e-Govの検索がタイムアウトしたため、保存済みの候補のみ表示しています。'
          : 'e-Govの検索に失敗したため、保存済みの候補のみ表示しています。';
        return;
      }
      const hasMore = laws.length > 30;
      const additional = [];
      for (const law of laws.slice(0, 30)) {
        const { lawId } = getLawFields(law);
        if (!lawId || matches.has(lawId)) continue;
        matches.set(lawId, law);
        additional.push(law);
      }
      showLoading(false);
      if (currentResults.length && additional.some(law => {
        const id = getLawFields(law).lawId;
        return isFavorite(id) || openedLawHistory.some(item => item.lawId === id);
      })) {
        // 別名などでAPIから初めて見つかった登録済み法令も所定の位置に入れる。
        const selected = getLawFields(currentResults[focusedResultIndex]).lawId;
        showResults([...currentResults, ...additional], query, hasMore, selected);
      } else if (currentResults.length) {
        const list = resultsEl.querySelector('.results-list');
        const offset = currentResults.length;
        currentResults.push(...additional);
        currentSearchHasMore = hasMore;
        appendResultRows(list, additional, offset);
        updateResultCount();
      } else {
        showResults(additional, query, hasMore);
        if (additional.length) pushQueryHistory(query);
      }
    } catch (err) {
      if (!isCurrent()) return;
      showError(`エラー: ${err.message}`);
    } finally {
      if (isCurrent()) showLoading(false);
    }
  }

  // ================================================
  // 履歴・お気に入り管理
  // ================================================
  function updateShortcutStatus() {
    const code = normalizeShortcutQuery(searchInput.value);
    const isCode = isShortcutQuery(code);
    shortcutStatus.hidden = !isCode;
    if (!isCode) {
      if (shortcutResultQuery && historyMode === 'favorites') {
        renderFavoritesPanel();
        searchInput.focus();
      }
      return false;
    }
    clearTimeout(debounceTimer);
    lawSearch.cancel();
    showLoading(false);
    currentResults = [];
    setResultFocusIndex(-1);
    isEmptyState = false;
    resultsEl.innerHTML = '';
    if (historyMode !== 'favorites') showHistoryPanel('favorites');
    else renderFavoritesPanel();
    searchInput.focus();
    const count = getHistItemCount();
    const favorite = findShortcutFavorite(favorites, code);
    if (isComposing && count) {
      shortcutStatus.textContent = `${code.toUpperCase()}：${count}件の候補 · Enterで確定して開く`;
      return true;
    }
    shortcutStatus.textContent = code.length > 5
      ? '起動コードは半角英数字5文字以内です（法令検索は行いません）。'
      : favorite ? `${code.toUpperCase()}：Enterで「${favorite.lawName}」を開く · ↑↓で選択`
        : count ? `${code.toUpperCase()}：${count}件の候補 · ↑↓で選択、Enterで開く`
          : `${code.toUpperCase()}：登録された起動ショートカットはありません。`;
    favFolderBtn.style.display = 'none';
    return true;
  }

  async function launchShortcut({ alternate = false } = {}) {
    const code = searchInput.value;
    clearTimeout(debounceTimer);
    lawSearch.cancel();
    // Fast typing immediately after opening the popup must wait for saved favorites.
    await historiesReady;
    if (searchInput.value !== code || isComposing) return;
    if (shortcutResultQuery !== code || historyMode !== 'favorites') updateShortcutStatus();
    const arrayIdx = getFocusedArrayIdx();
    const favorite = arrayIdx >= 0 ? favorites[arrayIdx] : findShortcutFavorite(favorites, code);
    if (favorite) openLaw(favorite, { alternate });
  }

  function pushQueryHistory(query) {
    if (!query) return;
    const idx = queryHistory.indexOf(query);
    if (idx !== -1) queryHistory.splice(idx, 1);
    queryHistory.unshift(query);
    if (queryHistory.length > HIST_MAX) queryHistory.length = HIST_MAX;
    persistLocal({ queryHistory });
  }

  function pushOpenedLaw(law) {
    chrome.runtime.sendMessage({ type: 'egov-record-open-law-mode', law, promote: true })
      .catch(() => showToast('履歴を保存できませんでした'));
  }

  function isFavorite(lawId) {
    return favorites.some(f => f.lawId === lawId);
  }

  function saveFavoriteChange(change) {
    shared.saveUserData({ kind: 'favorite', ...change }).catch(async () => {
      showToast('お気に入りを保存できませんでした');
      const stored = await chrome.storage.local.get(['favorites', 'favFolders']);
      applyLocalChanges({ favorites: { newValue: stored.favorites }, favFolders: { newValue: stored.favFolders } });
    });
  }

  function toggleFavorite(lawOrFields) {
    const fields = lawOrFields.lawId !== undefined ? lawOrFields : getLawFields(lawOrFields);
    const { lawId, lawName, lawNum, lawType } = fields;
    if (!lawId) return;
    const result = toggleFavoriteRecord(
      favorites,
      { lawId, lawName, lawNum, lawType, folderId: null },
      FAV_MAX
    );
    showToast(result.isFavorite ? 'お気に入りに追加しました' : 'お気に入りから削除しました');
    saveFavoriteChange({ lawId, enabled: result.isFavorite, record: result.isFavorite ? favorites[0] : null });
  }

  // ================================================
  // 結果表示
  // ================================================
  function showResults(laws, query, hasMore = false, focusedLawId = null) {
    const noticeEl = resultsEl.querySelector('.loading, .saved-results-notice');
    isEmptyState        = false;
    resultsEl.innerHTML = '';
    setResultFocusIndex(-1);
    currentSearchQuery  = query ?? '';
    currentSearchHasMore = hasMore;

    if (laws.length === 0) {
      resultsEl.innerHTML = `
        <div class="no-results">
          「${escapeHtml(query ?? '')}」に一致する法令が見つかりませんでした
          <a href="#" class="fallback-link" data-url="https://laws.e-gov.go.jp/">e-Govで直接検索する →</a>
        </div>`;
      wireFallbackLink();
      searchInput.focus();
      return;
    }

    // 折りたたみ中もフォルダ順・フォルダ内の登録順を維持し、未分類は最後。
    const folderOrder = new Map(favFolders.map((folder, i) => [folder.id, i]));
    const rank = item => folderOrder.get(item.folderId) ?? favFolders.length;
    const orderedFavorites = [...favorites].sort((a, b) => rank(a) - rank(b));
    const remaining = new Map(laws.map(law => [getLawFields(law).lawId, law]));
    const sortedLaws = [];
    for (const { lawId } of [...orderedFavorites, ...openedLawHistory]) {
      if (!remaining.has(lawId)) continue;
      sortedLaws.push(remaining.get(lawId));
      remaining.delete(lawId);
    }
    sortedLaws.push(...remaining.values());

    resultsEl.innerHTML = '<div class="results-label"></div>';
    if (noticeEl) resultsEl.prepend(noticeEl);
    const list = document.createElement('ul');
    list.className = 'results-list';

    // カーソル非表示 + マウス移動でホバー有効化（描画直後の誤検知防止）
    hideCursorBriefly();

    currentResults = sortedLaws;
    appendResultRows(list, sortedLaws, 0);
    resultsEl.appendChild(list);
    updateResultCount();

    const preferredIndex = focusedLawId
      ? sortedLaws.findIndex(law => getLawFields(law).lawId === focusedLawId)
      : 0;
    const index = Math.max(0, preferredIndex);
    setResultFocusIndex(index);
    list.children[index].classList.add('result-item-focused');
    list.children[index].scrollIntoView({ block: 'nearest' });
    blurSearchInputForListSelection();
  }

  function appendResultRows(list, laws, offset) {
    const visitedIds = new Set(openedLawHistory.map(l => l.lawId));
    laws.forEach((law, row) => {
      const i = offset + row;
      const { lawId, lawName, lawNum, lawType } = getLawFields(law);
      const isLocalDocument = Boolean(law.localRule || LOCAL_COURT_RULE_BY_ID.has(lawId));
      const typeTags = isLocalDocument
        ? [
            `<span class="result-type">${escapeHtml(lawType === 'Rule' ? '裁判所規則' : formatType(lawType))}</span>`,
            '<span class="result-type result-type-local">ローカル</span>',
          ].join('')
        : (lawType ? `<span class="result-type">${escapeHtml(formatType(lawType))}</span>` : '');
      const isVisited = visitedIds.has(lawId);
      const fav       = isFavorite(lawId);
      const tags = typeTags
        + (fav ? '<span class="result-type result-type-favorite">お気に入り</span>' : '')
        + (isVisited ? '<span class="result-type result-type-history">履歴</span>' : '');
      const li        = document.createElement('li');
      li.className    = [
        'result-item',
        isVisited ? 'result-item-visited' : '',
        fav ? 'result-item-favorite' : '',
      ].filter(Boolean).join(' ');
      li.innerHTML = `
        <div class="result-main">
          ${tags ? `<div class="result-tags">${tags}</div>` : ''}
          <span class="result-name">${formatLawNameHtml(lawName)}</span>
          ${lawNum ? `<span class="result-num">${escapeHtml(lawNum)}</span>` : ''}
        </div>
        <button class="result-fav-btn${fav ? ' result-fav-active' : ''}"
                title="${fav ? 'お気に入りから削除 (Shift+Enter)' : 'お気に入りに追加 (Shift+Enter)'}">${fav ? '★' : '☆'}</button>
      `;
      li.querySelector('.result-fav-btn').addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleFavorite(law);
        showResults(currentResults, currentSearchQuery, currentSearchHasMore, lawId);
      });
      li.addEventListener('click', (ev) => openResult(law, { alternate: ev.ctrlKey }));
      li.addEventListener('mouseenter', () => {
        if (!mainHoverEnabled) return;
        const items = resultsEl.querySelectorAll('.result-item');
        if (focusedResultIndex >= 0 && items[focusedResultIndex])
          items[focusedResultIndex].classList.remove('result-item-focused');
        setResultFocusIndex(i);
        li.classList.add('result-item-focused');
        blurSearchInputForListSelection();
      });
      list.appendChild(li);
    });
  }

  function updateResultCount() {
    resultsEl.querySelector('.results-label').textContent =
      `${currentResults.length}件${currentSearchHasMore ? '（上限）' : ''} ｜ ↑↓ 移動 ｜ Enter 開く ｜ Shift+Enter ★`;
    if (currentSearchHasMore) {
      const notice = document.createElement('div');
      notice.className  = 'results-overflow-notice';
      notice.textContent = '法令一覧の検索結果は上位30件まで表示しています';
      resultsEl.appendChild(notice);
    }
  }

  function showLoading(on) {
    if (on) { resultsEl.innerHTML = '<div class="loading" role="status">e-Gov検索中…</div>'; currentResults = []; }
    else resultsEl.querySelector('.loading')?.remove();
  }

  function showError(msg) {
    resultsEl.innerHTML = `
      <div class="no-results">
        <span>${escapeHtml(msg)}</span>
        <a href="#" class="fallback-link" data-url="https://laws.e-gov.go.jp/">e-Govで直接検索する →</a>
      </div>`;
    wireFallbackLink();
  }

  // ================================================
  // ユーティリティ
  // ================================================
  function formatType(type) {
    const map = {
      'Constitution': '憲法', 'Act': '法律', 'CabinetOrder': '政令',
      'ImperialOrder': '勅令', 'MinisterialOrdinance': '府省令',
      'Rule': '規則', 'Notice': '告示', 'Misc': 'その他',
    };
    return map[type] || type || '法令';
  }

});
