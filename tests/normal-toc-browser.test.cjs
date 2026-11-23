const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const root = path.resolve(__dirname, '..');

test('normal TOC merges heading and range links and displays them on one line', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent('<section id="TOC"><div style="margin-left:1em"><div class="TOCChapterTitle"><a href="#chapter8">第八章　被告人の召喚、勾引及び勾留</a><a href="#chapter8"><span>（第五十七条―第九十八条の二十四）</span></a></div></div><div><a href="#chapter9">第九章</a></div></section>');
    await page.addScriptTag({ path: path.join(root, 'shared/egov-shared.js') });
    await page.addStyleTag({ path: path.join(root, 'content.css') });
    const source = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
    const result = await page.evaluate(code => {
      const shared = globalThis.EgovShared;
      const cloneLawTocForDialog = eval(`(${code})`);
      const panel = document.createElement('div');
      panel.className = 'egov-ext-toc-panel';
      panel.style.width = '600px';
      panel.append(cloneLawTocForDialog(document.querySelector('#TOC')));
      document.body.append(panel);
      const links = [...panel.querySelectorAll('a')];
      const anchor = links[0];
      const range = anchor.querySelector('span');
      return {
        links: links.length,
        text: anchor.textContent,
        href: anchor.getAttribute('href'),
        sameLine: Math.abs(anchor.getBoundingClientRect().top - range.getBoundingClientRect().top) < 6,
        whiteSpace: getComputedStyle(anchor).whiteSpace,
      };
    }, source.slice(source.indexOf('  function cloneLawTocForDialog('), source.indexOf('  function getHashTargetElement(')));
    assert.equal(result.links, 2);
    assert.equal(result.text, '第八章　被告人の召喚、勾引及び勾留 （第57条～第98条の24）');
    assert.equal(result.href, '#chapter8');
    assert.equal(result.sameLine, true);
    assert.equal(result.whiteSpace, 'nowrap');
  } finally {
    await browser.close();
  }
});
