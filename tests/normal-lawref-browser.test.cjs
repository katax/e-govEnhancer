const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('normal law links intercept before document capture and preserve native wheel and hover', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: `
    <!doctype html><main id="provisionview">
    <section class="Article" id="Mp-At_1"><div class="_div_ArticleTitle">第一条</div>
    <p class="sentence">（甲<a id="same" href="#Mp-At_2"><span>第二条</span><br>参照</a>）</p>
    <a id="other" href="/law/129AC0000000089#Mp-At_1">民法</a></section>
    <div style="height:1500px"></div>
    <section class="Article" id="Mp-At_2"><div class="_div_ArticleTitle">第二条</div></section>
    <div style="height:1500px"></div></main>` }));
  await page.goto('https://laws.e-gov.go.jp/law/417AC0000000086');
  await page.evaluate(() => {
    window.calls = [];
    window.chrome = {
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
      runtime: { getURL: f => location.origin + '/' + f, sendMessage: async m => calls.push(m.type) },
    };
    // Simulate e-Gov registering its capture listener before the extension.
    document.addEventListener('click', e => {
      if (!e.target.closest('a')) return;
      e.preventDefault();
      calls.push('popup');
    }, true);
  });
  for (const f of ['shared/egov-shared.js', 'shared/egov-app.js', 'content-controller.js']) {
    await page.addScriptTag({ content: read(f) });
  }
  await page.addScriptTag({ content: read('content.js').replace('startWhenDomReady(initializeLawPageFeatures);', `
    window.mode = (scroll, other = false, hover = false) => {
      lawRefPageScrollOverride = scroll;
      lawRefOtherLawPopupEnabled = other;
      lawRefHoverPopupEnabled = hover;
    };
    setupTextHighlightInteractions();
    setupBodyParenthesesMuting();
    setupLawReferenceInteractions();
  `) });
  const same = page.locator('#same span').first();
  const other = page.locator('#other');
  const take = () => page.evaluate(() => calls.splice(0));
  const mode = (...args) => page.evaluate(args => mode(...args), args);
  const ctrl = { modifiers: ['Control'] };
  await mode(true);
  await page.locator('#same .egov-ext-muted-paren').first().waitFor({ timeout: 2500 });
  await same.hover();
  assert.ok(await page.locator('#same .egov-ext-muted-paren-hover').count());
  assert.equal(await page.locator('#egov-ext-lawref-shield').count(), 0);
  await page.mouse.wheel(0, 300);
  await page.waitForFunction(() => scrollY > 0);
  await other.click();
  assert.deepEqual(await take(), ['egov-open-law-reference-tab']);
  await mode(true, true);
  await other.click();
  await same.click(ctrl);
  await mode(false);
  await same.click();
  assert.deepEqual(await take(), ['popup', 'popup', 'popup']);
  await same.click(ctrl);
  await page.waitForFunction(() => location.hash === '#Mp-At_2' && scrollY > 800);
  assert.deepEqual(await take(), []);
  await page.evaluate(() => { history.replaceState(null, '', location.pathname); scrollTo(0, 0); });
  await mode(true);
  await same.click();
  await page.waitForFunction(() => location.hash === '#Mp-At_2' && scrollY > 800);
  assert.deepEqual(await take(), []);
  await page.waitForTimeout(1600);
  await page.evaluate(() => scrollTo(0, 0));
  await page.mouse.move(600, 300);
  await mode(true, false, true);
  await same.hover();
  await page.waitForFunction(() => calls.length, null, { timeout: 2500 });
  await page.mouse.move(600, 300);
  await same.hover();
  await page.mouse.wheel(0, 350);
  await page.waitForTimeout(1100);
  assert.deepEqual(await take(), ['popup']);
  assert.deepEqual(errors, []);
});
