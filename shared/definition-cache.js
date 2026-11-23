// Cache DOM-independent definitions and text offsets, never live nodes or HTML.
(() => {
  const VERSION = '1'; // Bump when extraction/marking semantics change.
  const digest = text => globalThis.EgovShared.lawCacheDigest(text);
  function locate(root, path) {
    if (!Array.isArray(path)) return null;
    let node = path[0] ? root.ownerDocument.getElementById(path[0]) : root;
    if (!node || !root.contains(node)) return null;
    for (const index of path.slice(1)) {
      if (!Number.isInteger(index) || index < 0) return null;
      node = node.childNodes[index];
      if (!node) return null;
    }
    return node;
  }
  function pathTo(root, node) {
    const indices = [];
    while (node && node !== root && !(node instanceof Element && node.id)) {
      indices.push(Array.prototype.indexOf.call(node.parentNode.childNodes, node));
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
  function replay(root, plan, definitions, className, skip) {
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
      node.parentNode.replaceChild(fragment, node);
    }
    return count;
  }
  async function open(root, rawContext, isCurrent = () => true) {
    const markup = root.innerHTML;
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
    if (root.innerHTML !== markup) { signature = await digest(root.innerHTML); record = null; }
    record ||= {signature, definitions:null, parts:{}};
    let timer;
    const save = () => {
      if (!context || !isCurrent()) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (isCurrent()) {
          try { chrome.runtime.sendMessage({type:'egov-definition-cache', action:'put', context, record}).catch(() => {}); } catch (_) {}
        }
      }, 150);
    };
    return {
      definitions() { try { return restore(root, record.definitions); } catch (_) { return null; } },
      setDefinitions(definitions) { record.definitions = serialize(root, definitions); save(); },
      async apply(part, key, definitions, className, skip) {
        const partSignature = part === root ? signature : await digest(part.innerHTML);
        if (!isCurrent()) return {count:null, signature:partSignature};
        const saved = Object.hasOwn(record.parts || {}, key) ? record.parts[key] : null;
        let count = null;
        try { if (saved?.signature === partSignature) count = replay(part, saved.plan, definitions, className, skip); } catch (_) {}
        return {count, signature:partSignature};
      },
      setPart(key, partSignature, plan) {
        if (!record.parts || typeof record.parts !== 'object') record.parts = {};
        record.parts[key] = {signature:partSignature, plan}; save();
      },
    };
  }
  globalThis.EgovDefinitionCache = Object.freeze({open, positions});
})();
