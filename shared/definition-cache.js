// Cache DOM-independent definitions and text offsets, never live nodes or HTML.
(() => {
  const VERSION = '2'; // Paths omit extension-owned bookmark buttons.
  const digest = text => globalThis.EgovShared.lawCacheDigest(text);
  function markupOf(root) {
    // Keep the native serializer for large laws. Ignore only our empty buttons
    // and the corresponding decoration, never the article number itself.
    return root.innerHTML
      .replace(/<button type="button" class="(?:egov-ext|lite)-bookmark-gutter(?: is-bookmarked)?" data-bookmark-target-key="[^"]*"(?: [\w-]+="[^"]*")*><\/button>/g, '')
      .replace(/ class="([^"]*?)(?: )?(?:egov-ext|lite)-bookmark-number-host"/g, (_, names) => names ? ' class="' + names + '"' : '')
      .replace(/<span class="egov-ext-reference-number">([^<]*)<\/span>/g, '$1');
  }
  function isGutter(node) {
    return node.localName === 'button' && node.hasAttribute('data-bookmark-target-key') &&
      (node.classList.contains('egov-ext-bookmark-gutter') || node.classList.contains('lite-bookmark-gutter'));
  }
  function locate(root, path) {
    if (!Array.isArray(path)) return null;
    let node = path[0] ? root.ownerDocument.getElementById(path[0]) : root;
    if (!node || !root.contains(node)) return null;
    for (const index of path.slice(1)) {
      if (!Number.isInteger(index) || index < 0) return null;
      let child = node.firstChild;
      let offset = 0;
      while (child && (isGutter(child) || offset++ < index)) child = child.nextSibling;
      if (!child) return null;
      node = child;
    }
    return node;
  }
  function pathTo(root, node) {
    const indices = [];
    while (node && node !== root && !(node instanceof Element && node.id)) {
      let index = 0;
      for (let prev = node.previousSibling; prev; prev = prev.previousSibling) {
        if (!isGutter(prev)) index++;
      }
      indices.push(index);
      node = node.parentNode;
    }
    return [node === root ? '' : node?.id, ...indices.reverse()];
  }
  function positions(root, nodes) {
    return new Map(nodes.map(node => [node, pathTo(root, node)]));
  }
  function serialize(root, definitions) {
    return [...definitions.values()].map(definition => {
      const record = {};
      for (const [key, value] of Object.entries(definition)) {
        record[key] = value instanceof Element ? {node:pathTo(root, value)} : value;
      }
      return record;
    });
  }
  function restore(root, rows) {
    if (!Array.isArray(rows)) return null;
    const result = new Map();
    for (const row of rows) {
      if (!row || typeof row.term !== 'string' || typeof row.definition !== 'string') return null;
      const definition = {};
      for (const [key, value] of Object.entries(row)) {
        definition[key] = value && typeof value === 'object' ? locate(root, value.node) : value;
        if (value && typeof value === 'object' && !(definition[key] instanceof Element)) return null;
      }
      result.set(definition.term, definition);
    }
    return result;
  }
  function replay(root, plan, definitions, className, skip, replaceText) {
    if (!Array.isArray(plan)) return null;
    const resolved = [];
    const seen = new Set();
    let count = 0;
    // Validate the whole block before touching it. A mismatch uses the normal
    // parser, so highlights, number conversion and other markup remain safe.
    for (const row of plan) {
      const node = locate(root, row.path);
      if (node?.nodeType !== Node.TEXT_NODE || node.nodeValue !== row.text || !Array.isArray(row.matches)) return null;
      if (seen.has(node)) return null;
      seen.add(node);
      let end = 0;
      for (const match of row.matches) {
        const definition = definitions.get(match.term);
        if (!definition || !Number.isInteger(match.start) || !Number.isInteger(match.end)
            || match.start < end || match.end <= match.start || match.end > row.text.length || row.text.slice(match.start, match.end) !== match.term
            || skip(node, definition)) return null;
        end = match.end;
        count++;
      }
      resolved.push([node, row]);
    }
    for (const [node, row] of resolved) {
      const fragment = document.createDocumentFragment();
      let end = 0;
      for (const match of row.matches) {
        if (match.start > end) fragment.append(document.createTextNode(row.text.slice(end, match.start)));
        const span = document.createElement('span');
        span.className = className; span.dataset.term = match.term; span.tabIndex = 0; span.textContent = match.term;
        fragment.append(span); end = match.end;
      }
      if (end < row.text.length) fragment.append(document.createTextNode(row.text.slice(end)));
      if (replaceText) replaceText(node, fragment);
      else node.parentNode.replaceChild(fragment, node);
    }
    return count;
  }
  async function open(root, rawContext, isCurrent = () => true) {
    if (!rawContext) return null;
    if (rawContext.mode !== 'local') {
      const shared = globalThis.EgovShared;
      const key = shared.NORMAL_RESPONSE_CACHE_FREQUENCY_KEY;
      const settings = await chrome.storage.local.get(key);
      if (!shared.canCacheLawReferences(settings[key], rawContext.downloadedAt) || !isCurrent()) return null;
    }
    const markup = markupOf(root);
    let signature = await digest(markup);
    const context = rawContext ? Object.fromEntries(['mode', 'lawId', 'view', 'downloadedAt', 'normalRevision', 'revisionId']
      .map(key => [key, rawContext[key]])) : null;
    if (context) context.version = VERSION + ':' + (chrome.runtime.getManifest?.().version || 'development');
    let record;
    if (context) {
      try {
        const reply = await chrome.runtime.sendMessage({type:'egov-definition-cache', action:'get', context});
        if (reply?.ok && reply.value?.signature === signature) record = reply.value;
      } catch (_) {}
    }
    const current = markupOf(root);
    if (current !== markup) { signature = await digest(current); record = null; }
    record ||= {signature, definitions:null, parts:{}};
    let timer, full = false, pending = Object.create(null);
    const save = () => {
      if (!context || !isCurrent()) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (isCurrent()) {
          const payload = full ? record : {signature, parts:pending};
          pending = Object.create(null);
          full = false;
          try {
            chrome.runtime.sendMessage({type:'egov-definition-cache', action:'put', context, record:payload})
              .then(reply => { if (!reply?.value) full = true; }, () => { full = true; });
          } catch (_) { full = true; }
        }
      }, 150);
    };
    return {
      definitions() { try { return restore(root, record.definitions); } catch (_) { return null; } },
      setDefinitions(definitions) { record.definitions = serialize(root, definitions); full = true; save(); },
      async apply(part, key, definitions, className, skip, replaceText) {
        const partSignature = part === root ? signature : await digest(markupOf(part));
        if (!isCurrent()) return {count:null, signature:partSignature};
        const saved = Object.hasOwn(record.parts || {}, key) ? record.parts[key] : null;
        let count = null;
        try { if (saved?.signature === partSignature) count = replay(part, saved.plan, definitions, className, skip, replaceText); } catch (_) {}
        return {count, signature:partSignature};
      },
      setPart(key, partSignature, plan) {
        if (!record.parts || typeof record.parts !== 'object') record.parts = {};
        record.parts[key] = pending[key] = {signature:partSignature, plan}; save();
      },
    };
  }
  globalThis.EgovDefinitionCache = Object.freeze({open, positions});
})();
