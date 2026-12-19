const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
let browser;
before(async () => { browser = await chromium.launch({ channel: 'chrome', headless: true }); });
after(async () => { await browser?.close(); });

async function open(t) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.route('**/*', route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><h1 class="appid">試験法</h1><main id="provisionview"></main><footer id="egov-normal-cache-actions"></footer>',
  }));
  await page.goto('https://laws.e-gov.go.jp/law/405AC0000000088');
  await page.evaluate(() => {
    window.requests = 0;
    window.pending = [];
    window.ready = true;
    window.checks = 0;
    const settings = { reverseReferenceScope: 'external', liteDefTooltipEnabled: false };
    window.chrome = {
      storage: { local: { get: async (_, cb) => { cb?.(settings); return settings; } }, onChanged: { addListener() {} } },
      runtime: { getURL: file => location.origin + '/' + file, sendMessage: async message => {
        if (message.type !== 'egov-get-imported-law-references') return {};
        requests++;
        return new Promise(resolve => pending.push(key => resolve({
          ok: true, lawReferences: { [key]: { externalLawSources: [{ sourceLawTitle: '引用元' }] } },
        })));
      } },
    };
    window.EgovNormalLawContext = {
      get: id => { checks++; return ready ? { lawId: id, downloadedAt: 100, view: 'current' } : null; },
      isPreparing: () => false,
    };
    window.swap = view => {
      const body = document.querySelector('#provisionview');
      if (view === 'article') {
        body.innerHTML = '<section class="Article" id="Mp-At_1"><div class="_div_ArticleTitle">第一条</div>' +
          '<p class="sentence">本文（甲<a>乙</a>丙）</p></section>' +
          '<section class="Article" id="Mp-At_2"><div class="_div_ArticleTitle">第二条</div></section>';
      } else {
        body.innerHTML = '<div class="provision' + view + '">別画面</div>';
      }
    };
    swap('article');
  });
  for (const file of ['shared/egov-shared.js', 'shared/egov-app.js', 'content-controller.js']) {
    await page.addScriptTag({ content: read(file) });
  }
  const hooks = `
    window.state = () => ({
      enabled: externalReferencesEnabled, loading: externalReferencesLoading,
      index: referenceTargetElementIndex.size,
      groups: mutedParenGroupElements.size,
      spans: [...mutedParenGroupElements.values()].flat().length,
    });
    initializeLawPageFeatures();
  `;
  await page.addScriptTag({ content: read('content.js').replace('  startWhenDomReady(initializeLawPageFeatures);', () => hooks) });
  await page.waitForFunction(() => !!document.getElementById('egov-ext-external-references-button'));
  return page;
}

const flush = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

test('normal parentheses retain moved fragments, prune removed ones and release whole groups even when off', async t => {
  const page = await open(t);
  await page.keyboard.press('g');
  await page.waitForFunction(() => state().spans === 3);
  await page.evaluate(() => {
    const link = document.querySelector('.sentence a');
    link.parentNode.append(link);
  });
  await flush(page);
  assert.equal(await page.evaluate(() => state().spans), 3);
  await page.locator('.sentence a').evaluate(link => link.remove());
  await page.waitForFunction(() => state().spans === 2);
  await page.locator('.egov-ext-muted-paren').first().dispatchEvent('mouseover');
  assert.equal(await page.locator('.egov-ext-muted-paren-hover').count(), 2);
  await page.keyboard.press('g');
  for (const view of ['cited', 'comparison']) {
    await page.evaluate(view => swap(view), view);
    await page.waitForFunction(() => state().groups === 0);
    await page.evaluate(() => swap('article'));
    await page.waitForFunction(() => state().spans === 3);
  }
});

test('normal references survive a tab round trip, ignore stale responses and stay off when disabled', async t => {
  const page = await open(t);
  await page.keyboard.press('e');
  await page.waitForFunction(() => requests === 1);
  await page.evaluate(() => swap('cited'));
  await page.waitForFunction(() => !state().loading);
  await page.evaluate(() => swap('article'));
  await page.waitForFunction(() => requests === 2);
  await page.evaluate(() => pending[0]('1'));
  await flush(page);
  assert.equal(await page.evaluate(() => state().loading), true);
  await page.evaluate(() => pending[1]('2'));
  await page.waitForFunction(() => !state().loading);
  const marked = page.locator('.egov-ext-reference-clickable');
  assert.deepEqual(await marked.allTextContents(), ['第二条']);
  await page.evaluate(() => swap('comparison'));
  await page.waitForFunction(() => state().index === 0);
  assert.equal(await page.evaluate(() => state().enabled), true);
  await page.evaluate(() => swap('article'));
  await page.waitForFunction(() => requests === 3);
  await page.evaluate(() => pending[2]('1'));
  await page.waitForFunction(() => !state().loading);
  assert.deepEqual(await marked.allTextContents(), ['第一条']);
  await page.keyboard.press('e');
  assert.equal(await page.evaluate(() => state().index), 0);
  assert.equal(await marked.count(), 0);
  await page.evaluate(() => swap('cited'));
  await flush(page);
  await page.evaluate(() => swap('article'));
  await flush(page);
  assert.equal(await page.evaluate(() => requests), 3);
  assert.equal(await page.evaluate(() => state().enabled), false);
});

test('normal references cancel a superseded wait for law metadata', async t => {
  const page = await open(t);
  await page.evaluate(() => { window.ready = false; });
  await page.keyboard.press('e');
  await page.waitForFunction(() => checks > 0);
  await page.evaluate(() => swap('cited'));
  await page.waitForFunction(() => !state().loading);
  await page.evaluate(() => { window.ready = true; swap('article'); });
  await page.waitForFunction(() => requests > 0);
  await page.evaluate(() => pending[0]('1'));
  await page.waitForFunction(() => !state().loading);
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => requests), 1);
});
