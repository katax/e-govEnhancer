(function (global) {
  'use strict';

  const STORAGE_KEYS = Object.freeze({
    favorites: 'favorites',
    favoriteFolders: 'favFolders',
    folderCollapsed: 'folderCollapsed',
    queryHistory: 'queryHistory',
    openedLawHistory: 'openedLawHistory',
    scrollBehavior: 'scrollBehavior',
    liteModeDefault: 'liteModeDefault',
  });
  const FAVORITES_MAX = 50;
  const ARTICLE_SCROLL_RATIO = 0.3;

  function normalizeArticleJumpInput(value) {
    return value.replace(/[Ａ-Ｚａ-ｚ０-９．－]/g, character =>
      String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
      .replace(/。/g, '.')
      .replace(/ー/g, '-');
  }

  function getArticleJumpShortcutDigit(event) {
    const key = normalizeArticleJumpInput(event.key);
    if (/^[0-9]$/.test(key)) return key;
    // While the IME handles a key, Chrome may expose only its physical key code.
    if (event.shiftKey || !(event.isComposing || event.key === 'Process' || event.keyCode === 229)) return '';
    return /^(?:Digit|Numpad)([0-9])$/.exec(event.code)?.[1] ?? '';
  }

  function bindArticleJumpInput(input, { invalidCharacters, onInput = () => {}, onConfirm }) {
    let composing = false;
    let pendingConfirmation = null;

    function cleanInput() {
      const value = normalizeArticleJumpInput(input.value).replace(invalidCharacters, '');
      if (input.value === value) return;
      const cursor = normalizeArticleJumpInput(input.value.slice(0, input.selectionStart))
        .replace(invalidCharacters, '').length;
      input.value = value;
      input.setSelectionRange(cursor, cursor);
    }

    input.addEventListener('compositionstart', () => {
      composing = true;
      pendingConfirmation = null;
    });
    input.addEventListener('compositionend', () => {
      composing = false;
      const confirmation = pendingConfirmation;
      if (confirmation === null) {
        cleanInput();
        return;
      }
      // Let Chrome finish committing the IME text before moving away from the field.
      setTimeout(() => {
        if (pendingConfirmation !== confirmation) return;
        pendingConfirmation = null;
        const committed = normalizeArticleJumpInput(input.value);
        cleanInput();
        if (input.isConnected && committed === confirmation.value) onConfirm(committed);
      }, 0);
    });
    input.addEventListener('input', (event) => {
      if (!composing && !event.isComposing && pendingConfirmation === null) cleanInput();
      onInput();
    });
    function isEnter(event) {
      return event.key === 'Enter' || event.code === 'Enter' || event.code === 'NumpadEnter';
    }
    input.addEventListener('keydown', (event) => {
      if (composing || event.isComposing || event.keyCode === 229) {
        const value = normalizeArticleJumpInput(input.value);
        pendingConfirmation = isEnter(event) && /[0-9]/.test(value) && value === value.replace(invalidCharacters, '')
          ? { value } : null;
        event.stopImmediatePropagation();
      } else if (pendingConfirmation !== null && isEnter(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    });
    input.addEventListener('keyup', (event) => {
      if (composing && isEnter(event)) pendingConfirmation = null;
    });
    input.addEventListener('blur', () => { pendingConfirmation = null; });
  }

  function normalizeShortcutQuery(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/[Ａ-Ｚａ-ｚ０-９]/g, character =>
      String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
      .replace(/[a-z]/g, character => character.toUpperCase());
  }

  function isShortcutQuery(value) {
    return /^[A-Z0-9]+$/.test(normalizeShortcutQuery(value));
  }

  function normalizeLawShortcut(value) {
    if (value === '') return '';
    if (typeof value !== 'string' || !/^[A-Za-z0-9]{1,5}$/.test(value)) {
      throw new Error('ショートカットは半角英数字1〜5文字で入力してください。');
    }
    return value.toUpperCase();
  }

  function findShortcutFavorite(favorites, value) {
    if (!isShortcutQuery(value) || value.length > 5) return null;
    const code = normalizeShortcutQuery(value);
    const matches = favorites.filter(favorite => typeof favorite.shortcut === 'string' && favorite.shortcut.toUpperCase() === code);
    // Do not open an arbitrary law if corrupt or older imported data contains duplicates.
    return matches.length === 1 ? matches[0] : null;
  }

  async function saveLawShortcut(lawId, value, storage = global.chrome.storage.local, { overwriteLawIds = [] } = {}) {
    const shortcut = normalizeLawShortcut(value);
    const { favorites = [] } = await storage.get(['favorites']);
    const favorite = favorites.find(item => item.lawId === lawId);
    if (!favorite) throw new Error('先にこの法令をお気に入りに追加してください。');
    const conflicts = shortcut ? favorites.filter(item => item.lawId !== lawId && typeof item.shortcut === 'string' && item.shortcut.toUpperCase() === shortcut) : [];
    if (conflicts.some(item => !overwriteLawIds.includes(item.lawId))) {
      const error = new Error(`「${shortcut}」は${conflicts.map(item => `「${item.lawName}」`).join('、')}で使用されています。上書きすると、元の法令の起動コードを解除して「${favorite.lawName}」に割り当てます。`);
      error.code = 'SHORTCUT_CONFLICT';
      error.conflicts = conflicts.map(item => ({ lawId: item.lawId, lawName: item.lawName }));
      throw error;
    }
    const updated = favorites.map(item => {
      if (conflicts.includes(item)) {
        const record = { ...item };
        delete record.shortcut;
        return record;
      }
      if (item.lawId !== lawId) return item;
      const record = { ...item };
      if (shortcut) record.shortcut = shortcut;
      else delete record.shortcut;
      return record;
    });
    await storage.set({ favorites: updated });
    return updated;
  }

  async function editLawShortcut(lawId, { onSaved } = {}) {
    if (document.getElementById('egov-law-shortcut-dialog')) return;
    const { favorites = [] } = await global.chrome.storage.local.get(['favorites']);
    const favorite = favorites.find(item => item.lawId === lawId);
    if (!favorite) throw new Error('先にこの法令をお気に入りに追加してください。');
    if (document.getElementById('egov-law-shortcut-dialog')) return;
    const previousFocus = document.activeElement;
    const dialog = document.createElement('dialog');
    dialog.id = 'egov-law-shortcut-dialog';
    dialog.className = 'shortcut-editor';
    dialog.setAttribute('aria-label', '法令起動ショートカットの設定');
    dialog.style.cssText = 'width:320px;max-width:85vw;padding:20px;border:1px solid #b6c6da;border-radius:10px;background:white;color:#172b45;font:14px/1.6 sans-serif;';
    const form = document.createElement('form');
    const header = document.createElement('div');
    header.className = 'shortcut-editor-header';
    const eyebrow = document.createElement('span');
    eyebrow.className = 'shortcut-editor-eyebrow';
    eyebrow.textContent = 'お気に入り';
    const title = document.createElement('strong');
    title.className = 'shortcut-editor-title';
    title.textContent = '起動ショートカット';
    const lawName = document.createElement('p');
    lawName.className = 'shortcut-editor-law';
    lawName.textContent = favorite.lawName;
    header.append(eyebrow, title, lawName);
    const label = document.createElement('label');
    label.className = 'shortcut-editor-label';
    label.textContent = '起動ショートカット（半角英数字・最大5文字）';
    label.style.display = 'block';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = favorite.shortcut || '';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-describedby', 'shortcut-editor-help shortcut-editor-error');
    input.style.cssText = 'box-sizing:border-box;width:100%;padding:8px;font:18px monospace;text-transform:uppercase;';
    const field = document.createElement('span');
    field.className = 'shortcut-editor-field';
    const count = document.createElement('span');
    count.className = 'shortcut-editor-count';
    count.textContent = `${input.value.length} / 5`;
    field.append(input, count);
    label.appendChild(field);
    const help = document.createElement('p');
    help.id = 'shortcut-editor-help';
    help.className = 'shortcut-editor-help';
    help.textContent = '大文字・小文字は区別しません。空欄で保存すると解除します。';
    const error = document.createElement('p');
    error.id = 'shortcut-editor-error';
    error.className = 'shortcut-editor-error';
    error.hidden = true;
    error.setAttribute('role', 'alert');
    error.style.color = '#b42318';
    const overwrite = document.createElement('button');
    overwrite.type = 'button';
    overwrite.className = 'shortcut-editor-overwrite';
    overwrite.textContent = '上書きして保存';
    overwrite.hidden = true;
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'shortcut-editor-save';
    save.textContent = '保存';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'shortcut-editor-cancel';
    cancel.textContent = 'キャンセル';
    for (const button of [save, cancel]) button.style.cssText = 'padding:6px 12px;margin-right:8px;cursor:pointer;';
    const body = document.createElement('div');
    body.className = 'shortcut-editor-body';
    body.append(label, help, error, overwrite);
    const actions = document.createElement('div');
    actions.className = 'shortcut-editor-actions';
    actions.append(cancel, save);
    form.append(header, body, actions);
    dialog.appendChild(form);
    // Keep page-level keyboard shortcuts away from this editor.
    let composing = false;
    let conflictCode = '';
    let conflictIds = [];
    input.addEventListener('input', () => {
      count.textContent = `${input.value.length} / 5`;
      error.hidden = true;
      overwrite.hidden = true;
      conflictCode = '';
      conflictIds = [];
      input.removeAttribute('aria-invalid');
    });
    input.addEventListener('compositionstart', () => { composing = true; });
    input.addEventListener('compositionend', () => { composing = false; });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter' && (composing || event.isComposing || event.keyCode === 229)) event.preventDefault();
    });
    dialog.addEventListener('click', event => event.stopPropagation());
    cancel.addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (previousFocus?.isConnected) previousFocus.focus();
    });
    async function submitShortcut(replaceConflicts = false) {
      if (composing || save.disabled) return;
      save.disabled = true;
      overwrite.disabled = true;
      try {
        const overwriteLawIds = replaceConflicts && input.value === conflictCode ? conflictIds : [];
        const updated = await global.EgovShared.saveUserData({ kind: 'shortcut', lawId, value: input.value, overwriteLawIds });
        onSaved?.(updated);
        dialog.close();
      } catch (failure) {
        error.textContent = failure.message;
        error.hidden = false;
        input.setAttribute('aria-invalid', 'true');
        if (failure.code === 'SHORTCUT_CONFLICT') {
          conflictCode = input.value;
          conflictIds = failure.conflicts.map(item => item.lawId);
          overwrite.hidden = false;
        }
        save.disabled = false;
        overwrite.disabled = false;
      }
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      submitShortcut();
    });
    overwrite.addEventListener('click', () => submitShortcut(true));
    document.body.appendChild(dialog);
    dialog.showModal();
    input.focus();
    input.select();
  }

  function runWhenIdle(callback, timeout = 1500) {
    if (typeof global.requestIdleCallback === 'function') {
      global.requestIdleCallback(callback, { timeout });
      return;
    }
    global.setTimeout(callback, Math.min(timeout, 250));
  }

  function pushHistory(history, value, maxLength) {
    if (!value || !Array.isArray(history)) return;
    const index = history.indexOf(value);
    if (index !== -1) history.splice(index, 1);
    history.unshift(value);
    if (Number.isInteger(maxLength) && maxLength >= 0 && history.length > maxLength) {
      history.length = maxLength;
    }
  }

  function persistLocal(items, {
    storage = global.chrome?.storage?.local,
    errorLabel = '保存',
  } = {}) {
    if (!storage?.set) return Promise.resolve(false);
    return storage.set(items)
      .then(() => true)
      .catch((error) => {
        console.warn(`[e-Gov Enhancer] ${errorLabel}に失敗しました`, error);
        return false;
      });
  }

  async function readFavorites(storage = global.chrome?.storage?.local) {
    if (!storage?.get) return [];
    try {
      const data = await storage.get([STORAGE_KEYS.favorites]);
      return Array.isArray(data?.[STORAGE_KEYS.favorites]) ? data[STORAGE_KEYS.favorites] : [];
    } catch (_) {
      return [];
    }
  }

  function toggleFavoriteRecord(favorites, record, maxLength = FAVORITES_MAX) {
    const list = Array.isArray(favorites) ? favorites : [];
    const lawId = record?.lawId || '';
    if (!lawId) return { favorites: list, isFavorite: false, changed: false };
    const index = list.findIndex((favorite) => favorite?.lawId === lawId);
    if (index !== -1) {
      list.splice(index, 1);
      return { favorites: list, isFavorite: false, changed: true };
    }
    list.unshift(record);
    if (list.length > maxLength) list.length = maxLength;
    return { favorites: list, isFavorite: true, changed: true };
  }

  function createFavoritesStore({ storage = global.chrome?.storage?.local } = {}) {
    let cache = null;
    let pendingRead = null;
    return Object.freeze({
      replace(favorites) {
        cache = Array.isArray(favorites) ? favorites : [];
        return cache;
      },
      async get() {
        if (Array.isArray(cache)) return cache;
        if (!pendingRead) {
          pendingRead = readFavorites(storage)
            .then((favorites) => {
              cache = favorites;
              pendingRead = null;
              return cache;
            })
            .catch(() => {
              cache = [];
              pendingRead = null;
              return cache;
            });
        }
        return pendingRead;
      },
      async save() {
        if (!Array.isArray(cache)) return false;
        return persistLocal(
          { [STORAGE_KEYS.favorites]: cache },
          { storage, errorLabel: 'お気に入りの保存' }
        );
      },
    });
  }

  function formatReferenceBranchLabel(value, unit) {
    const [number, ...branches] = String(value || '').split(/[-_]/).filter(Boolean);
    if (!number) return '';
    return `第${number}${unit}${branches.map((branch) => `の${branch}`).join('')}`;
  }

  function getReferenceTargetLabel(targetKey) {
    const raw = String(targetKey || '');
    const scopeSeparator = raw.indexOf('::');
    const scope = scopeSeparator >= 0 ? raw.slice(0, scopeSeparator) : '';
    const provision = scopeSeparator >= 0 ? raw.slice(scopeSeparator + 2) : raw;
    const [article = '', paragraph = '', item = ''] = provision.split('.');
    if (!article) return String(targetKey || '');
    let label = scope ? '附則' : '';
    label += formatReferenceBranchLabel(article, '条');
    if (paragraph) label += formatReferenceBranchLabel(paragraph, '項');
    if (item) label += formatReferenceBranchLabel(item, '号');
    return label;
  }

  function positionFixedPopup(popup, point, { offset = 10, margin = 10 } = {}) {
    const rect = popup.getBoundingClientRect();
    const x = Math.min(
      Math.max(margin, (point?.x ?? global.innerWidth / 2) + offset),
      Math.max(margin, global.innerWidth - rect.width - margin)
    );
    const y = Math.min(
      Math.max(margin, (point?.y ?? global.innerHeight / 2) + offset),
      Math.max(margin, global.innerHeight - rect.height - margin)
    );
    popup.style.left = `${x}px`;
    popup.style.top = `${y}px`;
  }

  function isLocalReferenceSource(source) {
    const url = source?.sourceUrl || '';
    return url.startsWith('viewer.html?localRule=') || (!!global.chrome?.runtime?.getURL
      && url.startsWith(global.chrome.runtime.getURL('viewer.html') + '?localRule='));
  }

  function showLocalReferencePopup(source, point = null) {
    if (!isLocalReferenceSource(source)) return null;
    global.document.querySelector('.egov-local-reference-viewer')?.remove();
    const popup = global.document.createElement('section');
    popup.className = 'egov-local-reference-viewer';
    popup.setAttribute('role', 'dialog');
    popup.setAttribute('aria-label', source.sourceLawTitle || '同梱法令');
    Object.assign(popup.style, { position: 'fixed', zIndex: '2147483647', width: 'min(900px, calc(100vw - 24px))',
      height: 'min(740px, calc(100vh - 24px))', display: 'flex', flexDirection: 'column',
      background: '#fff', border: '1px solid #afc7e3', borderRadius: '10px', overflow: 'hidden',
      boxShadow: '0 8px 32px #0004' });
    const header = global.document.createElement('div');
    Object.assign(header.style, { display: 'flex', alignItems: 'center', gap: '12px', padding: '8px 12px', background: '#edf5ff', color: '#194b80' });
    const title = global.document.createElement('strong');
    title.textContent = `${source.sourceLawTitle || '同梱法令'}（ローカル）`;
    title.style.flex = '1';
    const close = global.document.createElement('button');
    close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', '閉じる');
    close.addEventListener('click', () => popup.remove());
    header.append(title, close);
    const frame = global.document.createElement('iframe');
    frame.title = source.sourceLawTitle || '同梱法令の全文';
    const frameUrl = new URL(source.sourceUrl.startsWith('viewer.html?') ? global.chrome.runtime.getURL(source.sourceUrl) : source.sourceUrl);
    frameUrl.searchParams.set('embedded', '1');
    frameUrl.searchParams.set('referenceBody', '1');
    frame.src = frameUrl.href;
    Object.assign(frame.style, { width: '100%', flex: '1', minHeight: '0', border: '0', background: '#fff' });
    popup.append(header, frame);
    popup.addEventListener('click', event => event.stopPropagation());
    global.document.body.append(popup);
    positionFixedPopup(popup, point);
    return popup;
  }

  function createReferencePopup({
    targetKey,
    sources,
    currentLawTitle,
    classPrefix,
    point,
    sortSources,
    escapeHtml,
    getSourceLabel,
    getLinkModeText,
    initialCtrlKey = false,
    onOpen,
    onClose,
  }) {
    const list = Array.isArray(sources) ? sources : [];
    if (!list.length) return null;
    const rows = sortSources(list, currentLawTitle, targetKey);
    const popup = global.document.createElement('div');
    popup.className = `${classPrefix}-reference-popup`;
    popup.setAttribute('role', 'dialog');
    popup.innerHTML = `
      <div class="${classPrefix}-reference-popup-head">
        <div class="${classPrefix}-reference-target">
          <span class="${classPrefix}-reference-mode"></span>
          <span class="${classPrefix}-reference-mode-note"></span>
        </div>
        <button type="button" class="${classPrefix}-reference-close" aria-label="閉じる">×</button>
      </div>
      <div class="${classPrefix}-reference-list">
        ${rows.map((row, index) => `
          <button type="button" class="${classPrefix}-reference-link${row.isInternal ? ` ${classPrefix}-reference-link-internal` : row.isRelated ? ` ${classPrefix}-reference-link-related` : ''}" data-index="${index}">
            <span class="${classPrefix}-reference-related-badge">${row.isInternal ? '同一法令' : row.isRelated ? '関連' : ''}</span>
            ${row.isSameArticle ? `<span class="${classPrefix}-reference-related-badge ${classPrefix}-reference-same-article-badge">同一条文</span>` : ''}
              ${isLocalReferenceSource(row.source) ? `<span class="${classPrefix}-reference-related-badge ${classPrefix}-reference-local-badge">ローカル</span>` : ''}
            ${row.isInternal ? `
              <span class="${classPrefix}-reference-link-title">
                <span class="${classPrefix}-reference-link-provision">${escapeHtml(row.source?.sourceProvisionLabel || '')}</span>
                <span class="${classPrefix}-reference-link-body">${escapeHtml(row.source?.sourceProvisionText || '')}</span>
              </span>
            ` : `<span class="${classPrefix}-reference-link-title">${escapeHtml(getSourceLabel(row.source))}</span>`}
          </button>
        `).join('')}
      </div>
    `;
    global.document.body.appendChild(popup);
    const mode = popup.querySelector(`.${classPrefix}-reference-mode`);
    const modeNote = popup.querySelector(`.${classPrefix}-reference-mode-note`);
    let ctrlPressed = initialCtrlKey === true;
    const updateMode = () => {
      if (!mode || typeof getLinkModeText !== 'function') return;
      mode.textContent = getLinkModeText(ctrlPressed);
      if (modeNote) {
        modeNote.textContent = ctrlPressed
          ? '（一時的にモード切り替え中）'
          : '（Ctrlで一時切り替え）';
        modeNote.classList.toggle(`${classPrefix}-reference-mode-note-active`, ctrlPressed);
      }
    };
    const onKeyDown = (event) => {
      if (event.key !== 'Control' || ctrlPressed) return;
      ctrlPressed = true;
      updateMode();
    };
    const onKeyUp = (event) => {
      if (event.key !== 'Control' || !ctrlPressed) return;
      ctrlPressed = false;
      updateMode();
    };
    const onWindowBlur = () => {
      if (!ctrlPressed) return;
      ctrlPressed = false;
      updateMode();
    };
    updateMode();
    if (mode) {
      global.addEventListener('keydown', onKeyDown);
      global.addEventListener('keyup', onKeyUp);
      global.addEventListener('blur', onWindowBlur);
      popup.cleanupReferencePopup = () => {
        global.removeEventListener('keydown', onKeyDown);
        global.removeEventListener('keyup', onKeyUp);
        global.removeEventListener('blur', onWindowBlur);
      };
    }
    positionFixedPopup(popup, point);
    popup.addEventListener('click', (event) => event.stopPropagation());
    popup.querySelector(`.${classPrefix}-reference-close`)?.addEventListener('click', onClose);
    popup.querySelectorAll(`.${classPrefix}-reference-link`).forEach((button) => {
      button.addEventListener('click', (event) => {
        onOpen(rows[Number(button.dataset.index)]?.source, event);
      });
    });
    return popup;
  }

  // A jump can land at a different height from N/P, or be clamped at either end.
  // Remember the element only while the reader is still at that destination.
  let articlePosition = null;

  function interruptArticleScroll() {
    if (articlePosition?.moving) articlePosition = null;
  }

  function scrollArticleTo(element, container, top, behavior, index = -1) {
    const article = element.closest('.law-article, section[id*="-At_"], article[id*="-At_"]');
    const scroller = container || document.scrollingElement;
    const destination = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    const moving = behavior === 'smooth' && Math.abs(scroller.scrollTop - destination) > 1;
    articlePosition = article && { article, scroller, index, destination, moving };
    (container || window).scrollTo({ top: destination, behavior });
    if (!moving || !article) return;
    const position = articlePosition;
    const eventTarget = container || document;
    const finish = () => {
      position.moving = false;
      eventTarget.removeEventListener('scrollend', finish);
      clearTimeout(timer);
    };
    const timer = setTimeout(finish, 1500);
    eventTarget.addEventListener('scrollend', finish);
  }

  function stepArticle(articles, direction, container, behavior, scrollTarget = scrollArticleTo) {
    if (!articles.length) return null;
    const scroller = container || document.scrollingElement;
    const height = container ? container.clientHeight : window.innerHeight;
    const anchor = (container ? container.getBoundingClientRect().top + container.clientTop : 0) + height * ARTICLE_SCROLL_RATIO;
    const position = articlePosition;
    let current = -1;
    if (position?.scroller === scroller &&
        (position.moving || Math.abs(scroller.scrollTop - position.destination) <= 1)) {
      current = articles[position.index] === position.article
        ? position.index : articles.indexOf(position.article);
    }
    if (current < 0) {
      let low = 0;
      let high = articles.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (articles[mid].getBoundingClientRect().top <= anchor + 1) low = mid + 1;
        else high = mid;
      }
      current = low - 1;
      if (scroller.scrollTop <= 1 && current > 0) current = 0;
    }
    const index = current + direction;
    const target = articles[index];
    if (!target) return null;
    const top = scroller.scrollTop + target.getBoundingClientRect().top - anchor;
    scrollTarget(target, container, top, behavior, index);
    return target;
  }

  function syncReadingModeMenuItem(group) {
    let item = group.querySelector('.egov-reading-mode-item');
    if (!item) {
      item = document.createElement('button');
      item.type = 'button';
      item.className = 'egov-reading-mode-item';
      item.addEventListener('click', toggleReadingMode);
      group.prepend(item);
    }
    const label = document.documentElement.classList.contains('egov-reading-mode')
      ? '通常表示に戻す（F）' : '全画面表示に切り替える（F）';
    if (item.textContent !== label) item.textContent = label;
  }

  const READING_CONTROLS_VISIBLE_KEY = 'readingControlsVisible';
  let readingControlsVisible;
  const RESTORE_VISIBLE_KEY = 'readingRestoreVisible';
  let restoreVisible;

  function initializeReadingControls(host = document.querySelector('.viewer-header .viewer-actions')) {
    if (!host) return null;
    let group = host.querySelector(':scope > .egov-reading-actions');
    if (!group) {
      group = document.createElement('span');
      group.className = 'egov-reading-actions';
      const actions = host.querySelectorAll(':scope > .viewer-toggle-button, :scope > .egov-ext-header-toggle-button');
      if (actions.length) actions[0].before(group);
      else host.append(group);
      group.append(...actions);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'egov-reading-controls-toggle';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        const visible = document.documentElement.classList.contains('egov-reading-controls-hidden');
        readingControlsVisible = visible;
        setReadingControlsVisible(visible, true);
      });
      group.before(button);
      observeSlideDistance(host, button);
      syncReadingControlsToggle(button);
    }
    return group;
  }

  function observeSlideDistance(host, button) {
    const resize = new ResizeObserver(() => {
      const distance = host.clientWidth - button.offsetWidth;
      host.style.setProperty('--slide-distance', Math.max(0, distance) + 'px');
    });
    resize.observe(host);
    resize.observe(button);
  }

  function syncReadingControlsToggle(button, visible = !document.documentElement.classList.contains('egov-reading-controls-hidden'), label = '上部ボタン') {
    button.setAttribute('aria-expanded', String(visible));
    button.textContent = visible ? '>' : '<';
    button.title = label + (visible ? 'を隠す' : 'を表示する');
    button.setAttribute('aria-label', button.title);
  }

  function setReadingControlsVisible(visible, persist = false) {
    const root = document.documentElement;
    root.classList.toggle('egov-reading-controls-hidden', !visible);
    const button = document.querySelector('.egov-reading-controls-toggle');
    if (button) {
      syncReadingControlsToggle(button);
      button.parentElement.classList.toggle('egov-controls-animate', persist);
    }
    const frameDocument = document.querySelector('.compare-frame')?.contentDocument;
    if (frameDocument) frameDocument.documentElement.classList.toggle('egov-reading-controls-hidden', !visible);
    if (persist && global.chrome?.storage?.local) {
      chrome.storage.local.set({ [READING_CONTROLS_VISIBLE_KEY]: visible }).catch(() => {});
    }
  }

  function updateReadingPreference(changes, area) {
    if (area === 'local' && changes[RESTORE_VISIBLE_KEY]) {
      restoreVisible = changes[RESTORE_VISIBLE_KEY].newValue !== false;
    }
    if (area === 'local' && changes[READING_CONTROLS_VISIBLE_KEY]) {
      readingControlsVisible = changes[READING_CONTROLS_VISIBLE_KEY].newValue !== false;
    }
  }

  function applyReadingDefaults(settings) {
    restoreVisible ??= settings[RESTORE_VISIBLE_KEY] !== false;
    readingControlsVisible ??= settings[READING_CONTROLS_VISIBLE_KEY] !== false;
    if (document.documentElement.classList.contains('egov-reading-mode')) {
      setReadingControlsVisible(readingControlsVisible);
      syncRestoreControls();
    } else if (settings.readingModeDefault === true) {
      toggleReadingMode();
    }
  }

  function syncRestoreControls(animate = false) {
    const host = document.getElementById('egov-restore-controls');
    if (!host) return;
    host.classList.toggle('is-collapsed', restoreVisible === false);
    host.classList.toggle('egov-controls-animate', animate);
    syncReadingControlsToggle(host.firstElementChild, restoreVisible !== false, '「通常表示に戻す」ボタン');
  }

  function toggleReadingMode() {
    const root = document.documentElement;
    const enabled = !root.classList.contains('egov-reading-mode');
    document.querySelector('.egov-footer-menu-toggle[aria-expanded="true"], .viewer-footer-menu-toggle[aria-expanded="true"]')?.click();
    if (enabled) {
      const button = document.createElement('button');
      button.id = 'egov-restore-view';
      button.type = 'button';
      button.textContent = '通常表示に戻す';
      button.title = '通常表示に戻す（F）';
      button.addEventListener('click', toggleReadingMode);
      const host = document.createElement('div');
      host.id = 'egov-restore-controls';
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'egov-restore-toggle';
      toggle.setAttribute('aria-controls', button.id);
      toggle.addEventListener('click', (event) => {
        event.stopPropagation();
        restoreVisible = host.classList.contains('is-collapsed');
        syncRestoreControls(true);
        global.chrome?.storage?.local?.set({ [RESTORE_VISIBLE_KEY]: restoreVisible }).catch(() => {});
      });
      host.append(toggle, button);
      document.body.append(host);
      syncRestoreControls();
      observeSlideDistance(host, toggle);
    } else {
      document.getElementById('egov-restore-controls')?.remove();
    }
    // Keep the same text in view when the metadata above it disappears.
    const revision = document.getElementById('revision');
    const text = revision?.querySelector('#provisionview') || document.querySelector('.viewer-shell');
    const scroller = revision || document.scrollingElement;
    const top = text?.getBoundingClientRect().top;
    const wasScrolled = scroller?.scrollTop > 0;
    const handled = !document.dispatchEvent(new Event('egov-reading-mode-before-change', { cancelable: true }));
    document.querySelector('.egov-controls-animate')?.classList.remove('egov-controls-animate');
    root.classList.toggle('egov-reading-mode', enabled);
    if (enabled) setReadingControlsVisible(readingControlsVisible !== false);
    if (!handled && text && wasScrolled) {
      scroller.scrollBy({ top: text.getBoundingClientRect().top - top, behavior: 'instant' });
    }
    document.dispatchEvent(new Event('egov-reading-mode-after-change'));
    const frameDocument = document.querySelector('.compare-frame')?.contentDocument;
    if (frameDocument) {
      frameDocument.dispatchEvent(new Event('egov-reading-mode-before-change', { cancelable: true }));
      frameDocument.documentElement.classList.toggle('egov-reading-mode', enabled);
      frameDocument.dispatchEvent(new Event('egov-reading-mode-after-change'));
    }
  }

  function handleFooterMenuKey(event, menuSelector, shortcutsEnabled = true) {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return false;
    const key = event.key === 'ArrowDown' ? 'n' : event.key === 'ArrowUp' ? 'p' : event.key.toLowerCase();
    if (key !== 'i' && key !== 'n' && key !== 'p') return false;
    const menu = document.querySelector(menuSelector);
    const toggle = menu?.querySelector(menuSelector + '-toggle');
    const panel = menu?.querySelector(menuSelector + '-panel');
    if (!toggle || !panel) return false;
    if (!document.documentElement.classList.contains('egov-reading-mode') && !toggle.getClientRects().length) return false;
    if (panel.hidden && (key !== 'i' || !shortcutsEnabled)) return false;

    event.preventDefault();
    if (key === 'i') {
      if (event.repeat) return true;
      toggle.click();
      if (panel.hidden) {
        toggle.focus({ preventScroll: true });
      } else {
        panel.tabIndex = -1;
        panel.scrollTop = 0;
        panel.focus({ preventScroll: true });
      }
      return true;
    }
    const items = [...panel.querySelectorAll('button:enabled')].filter(item => item.getClientRects().length);
    if (!items.length) return true;
    const current = items.indexOf(document.activeElement);
    const start = key === 'p' ? items.length - 1 : 0;
    const next = current < 0 ? start
      : (current + (key === 'p' ? -1 : 1) + items.length) % items.length;
    const item = items[next];
    item.focus({ preventScroll: true });
    const bounds = panel.getBoundingClientRect();
    const rect = item.getBoundingClientRect();
    if (rect.top < bounds.top) panel.scrollTop += rect.top - bounds.top - 4;
    else if (rect.bottom > bounds.bottom) panel.scrollTop += rect.bottom - bounds.bottom + 4;
    return true;
  }

  function buildOpenLawShortcutCodes(count, shortcutKeys) {
    if (!count) return [];
    const base = shortcutKeys.length;
    if (count <= base) return shortcutKeys.slice(0, count);
    // Keep the first row on FF when multiple strokes are needed.
    let strokeCount = 2;
    let reserved = 1;
    while (count - 1 > (base * base - 1) * reserved) {
      strokeCount += 1;
      reserved *= base;
    }
    return Array.from({ length: count }, (_, index) => {
      if (index === 0) return shortcutKeys[0].repeat(2);
      let value = reserved + index - 1;
      const chars = Array(strokeCount).fill(shortcutKeys[0]);
      for (let position = strokeCount - 1; position >= 0; position -= 1) {
        chars[position] = shortcutKeys[value % base];
        value = Math.floor(value / base);
      }
      return chars.join('');
    });
  }

  function createListSelection(rows, status) {
    let lastPrefix, lastCodes, previous;
    const indexes = [];
    const positions = new Map();
    return {
      filter(prefix, codes) {
        if (prefix === lastPrefix && codes === lastCodes) return indexes;
        lastPrefix = prefix;
        lastCodes = codes;
        indexes.length = 0;
        positions.clear();
        rows.forEach((row, index) => {
          const visible = !!codes[index] && codes[index].startsWith(prefix);
          row.hidden = !visible;
          if (visible) {
            positions.set(index, indexes.length);
            indexes.push(index);
          }
        });
        status.hidden = !prefix;
        status.textContent = prefix ? '入力: ' + prefix.toUpperCase() + '（' + indexes.length + '件）' : '';
        return indexes;
      },
      indexOf(index) { return positions.get(index) ?? -1; },
      select(index, mode) {
        previous?.classList.remove('is-selected', 'is-pointer-selected');
        previous?.removeAttribute('aria-selected');
        previous = rows[index];
        if (mode === 'keyboard') {
          previous?.classList.add('is-selected');
          previous?.setAttribute('aria-selected', 'true');
        } else if (mode === 'pointer') previous?.classList.add('is-pointer-selected');
        return previous;
      },
    };
  }

  function bindOpenLawList({ dialog, list, status, rowElements, rows, historyExpanded = false,
    shortcutKeys, notify, closeDialog, reload }) {
    let prefix = '';
    let selectedVisibleIndex = -1;
    let selectionMode = 'none';
    let visibleIndexes = [];
    let shortcutCodes = [];
    const historyToggle = list.querySelector('[data-open-law-history-toggle]');
    const historyEmpty = list.querySelector('[data-open-law-history-empty]');
    const openCount = rows.filter(row => row.rowKind === 'open').length;

    function updateShortcuts() {
      shortcutCodes = buildOpenLawShortcutCodes(historyExpanded ? rows.length : openCount, shortcutKeys);
      rowElements.forEach((rowEl, index) => {
        const code = shortcutCodes[index] || '';
        const shortcut = rowEl.querySelector('[data-open-law-shortcut]');
        rowEl.dataset.shortcut = code;
        shortcut.innerHTML = [...code].map(key => `<kbd>${key.toUpperCase()}</kbd>`).join('');
        shortcut.setAttribute('aria-label', `ショートカット ${code.toUpperCase()}`);
      });
      historyToggle.setAttribute('aria-expanded', String(historyExpanded));
      historyToggle.querySelector('[data-open-law-history-action]').textContent = historyExpanded ? '非表示にする' : '表示する';
      if (historyEmpty) historyEmpty.hidden = !historyExpanded;
    }

    function toggleHistory() {
      historyExpanded = !historyExpanded;
      prefix = '';
      selectedVisibleIndex = -1;
      selectionMode = 'none';
      updateShortcuts();
      updateRows();
      list.focus({ preventScroll: true });
    }

    const renderSelection = createListSelection(rowElements, status);
    function updateRows({ scroll = false } = {}) {
      visibleIndexes = renderSelection.filter(prefix, shortcutCodes);
      if (selectedVisibleIndex >= visibleIndexes.length) {
        selectedVisibleIndex = -1;
        selectionMode = 'none';
      }
      const selected = renderSelection.select(visibleIndexes[selectedVisibleIndex], selectionMode);
      if (scroll) (selected || rowElements[visibleIndexes[0]])?.scrollIntoView({ block: 'nearest' });
    }

    function moveSelection(delta) {
      if (!visibleIndexes.length) return;
      selectedVisibleIndex = selectedVisibleIndex < 0
        ? (delta > 0 ? 0 : visibleIndexes.length - 1)
        : (selectedVisibleIndex + delta + visibleIndexes.length) % visibleIndexes.length;
      selectionMode = 'keyboard';
      updateRows({ scroll: true });
    }

    let busy = false;
    async function runAction(message, refresh = false) {
      if (busy) return;
      busy = true;
      try {
        const response = await chrome.runtime.sendMessage(message).catch(() => null);
        if (!dialog.isConnected) return;
        if (!response?.ok) {
          notify('操作できませんでした。法令一覧を開き直してください');
          return;
        }
        if (refresh) await reload(historyExpanded);
        else closeDialog();
      } finally {
        busy = false;
      }
    }

    function focusTab(row) {
      return runAction({ type: 'egov-focus-open-law-tab', tabId: row.id, expectedUrl: row.url });
    }

    function openHistoryLaw(row) {
      return runAction({ type: 'egov-open-law-history-item', law: row });
    }

    function closeTab(row, confirmClose) {
      if (busy || (confirmClose && !window.confirm('「' + row.title + '」のタブを閉じますか？'))) return;
      return runAction({ type: 'egov-close-open-law-tab', tabId: row.id, expectedUrl: row.url }, true);
    }

    list.addEventListener('click', (event) => {
      if (event.target.closest('[data-open-law-history-toggle]')) {
        toggleHistory();
        return;
      }
      const closeButton = event.target.closest('button[data-index]');
      if (closeButton) {
        event.preventDefault();
        event.stopPropagation();
        const row = rows[Number(closeButton.dataset.index)];
        if (row?.rowKind === 'open') closeTab(row, false);
        return;
      }
      const rowEl = event.target.closest('[data-row-kind]');
      const row = rowEl ? rows[Number(rowEl.dataset.index)] : null;
      if (row?.rowKind === 'open') focusTab(row);
      else if (row?.rowKind === 'history') openHistoryLaw(row);
    });
    list.addEventListener('pointermove', (event) => {
      const rowEl = event.target.closest('[data-row-kind]');
      const rowIndex = rowEl ? Number(rowEl.dataset.index) : -1;
      const visibleIndex = renderSelection.indexOf(rowIndex);
      if (visibleIndex < 0) {
        if (selectionMode === 'pointer') {
          selectedVisibleIndex = -1;
          selectionMode = 'none';
          updateRows();
        }
        return;
      }
      if (selectionMode === 'pointer' && selectedVisibleIndex === visibleIndex) return;
      selectedVisibleIndex = visibleIndex;
      selectionMode = 'pointer';
      updateRows();
    });
    list.addEventListener('pointerleave', () => {
      if (selectionMode !== 'pointer') return;
      selectedVisibleIndex = -1;
      selectionMode = 'none';
      updateRows();
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      const lower = event.key.toLowerCase();
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeDialog();
        return;
      }
      if (event.target === historyToggle && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault();
        if (!event.repeat) toggleHistory();
        return;
      }
      if (lower === 'n' || event.key === 'ArrowDown') { event.preventDefault(); moveSelection(1); return; }
      if (lower === 'p' || event.key === 'ArrowUp') { event.preventDefault(); moveSelection(-1); return; }
      if (event.key === 'Enter') {
        event.preventDefault();
        const rowIndex = visibleIndexes[selectedVisibleIndex];
        if (Number.isInteger(rowIndex)) {
          const row = rows[rowIndex];
          if (row.rowKind === 'open') focusTab(row);
          else openHistoryLaw(row);
        }
        return;
      }
      if (event.key === ' ' || event.code === 'Space') {
        event.preventDefault();
        const rowIndex = visibleIndexes[selectedVisibleIndex];
        if (!event.repeat && Number.isInteger(rowIndex) && rows[rowIndex].rowKind === 'open') closeTab(rows[rowIndex], true);
        return;
      }
      if (event.key === ';' || event.key === '；' || event.code === 'Semicolon') {
        event.preventDefault();
        if (!event.repeat) toggleHistory();
        return;
      }
      if (event.key === 'Backspace') {
        event.preventDefault();
        if (!prefix) return;
        prefix = prefix.slice(0, -1);
        selectedVisibleIndex = -1;
        selectionMode = 'none';
        updateRows();
        return;
      }
      if (!shortcutKeys.includes(lower) || !shortcutCodes.length) return;
      event.preventDefault();
      if (event.repeat) return;
      const nextPrefix = `${prefix}${lower}`;
      if (!shortcutCodes.some((code) => code.startsWith(nextPrefix))) return;
      prefix = nextPrefix;
      selectedVisibleIndex = -1;
      selectionMode = 'none';
      updateRows({ scroll: true });
      if (visibleIndexes.length === 1 && shortcutCodes[visibleIndexes[0]] === prefix) {
        const row = rows[visibleIndexes[0]];
        if (row.rowKind === 'open') focusTab(row);
        else openHistoryLaw(row);
      }
    });
    updateShortcuts();
    updateRows();
    list.focus();
  }

  global.EgovApp = Object.freeze({
    interruptArticleScroll,
    scrollArticleTo,
    ARTICLE_SCROLL_RATIO,
    stepArticle,
    syncReadingModeMenuItem,
    initializeReadingControls,
    applyReadingDefaults,
    updateReadingPreference,
    toggleReadingMode,
    handleFooterMenuKey,
    createListSelection,
    bindOpenLawList,
    bindArticleJumpInput,
    getArticleJumpShortcutDigit,
    normalizeArticleJumpInput,
    normalizeShortcutQuery,
    isShortcutQuery,
    normalizeLawShortcut,
    findShortcutFavorite,
    saveLawShortcut,
    editLawShortcut,
    FAVORITES_MAX,
    STORAGE_KEYS,
    createFavoritesStore,
    createReferencePopup,
    isLocalReferenceSource,
    showLocalReferencePopup,
    formatReferenceBranchLabel,
    getReferenceTargetLabel,
    persistLocal,
    positionFixedPopup,
    pushHistory,
    readFavorites,
    runWhenIdle,
    toggleFavoriteRecord,
  });
})(globalThis);
