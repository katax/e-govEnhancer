// The service worker has no DOMParser. This document lives only during full imports.
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type !== 'egov-parse-law-list' || sender.tab) return;
  const doc = new DOMParser().parseFromString(message.xml, 'application/xml');
  const root = doc.documentElement;
  if (root.localName !== 'DataRoot' || doc.querySelector('parsererror') ||
      root.querySelector(':scope > Result > Code')?.textContent.trim() !== '0') {
    respond(null);
    return;
  }
  const rows = [];
  for (const item of root.querySelectorAll(':scope > ApplData > LawNameListInfo')) {
    const row = ['LawId', 'LawName', 'LawNo'].map(tag => item.querySelector(tag)?.textContent.trim());
    if (row.some(value => !value)) {
      respond(null);
      return;
    }
    rows.push(row);
  }
  respond(rows.length ? rows : null);
});
