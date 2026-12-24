const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('initial catalog refresh indexes aliases across pages and returns aliases for saved laws', async () => {
  let listener;
  const offsets = [];
  const cache = {
    match: async () => undefined,
    put: async (_, response) => { cache.rows = (await response.json()).rows; },
    delete: async () => true,
  };
  const chrome = {
    runtime: {
      getURL: file => 'chrome-extension://test/' + file,
      onMessage: { addListener(callback) { listener = callback; } },
    },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  async function fetch(url) {
    const offset = Number(new URL(url).searchParams.get('offset'));
    offsets.push(offset);
    const laws = [{
      law_info: { law_id: String(offset), law_num: '番号' + offset, law_type: 'Act' },
      current_revision_info: {
        law_title: '法令' + offset, repeal_status: 'None',
        abbrev: offset === 0 ? '特例法, ABC' : '特例',
      },
    }];
    return Response.json({ total_count: 2, count: 1, next_offset: offset + 1, laws });
  }
  const source = fs.readFileSync(path.join(__dirname, '../shared/law-catalog-background.js'), 'utf8');
  vm.runInNewContext(source, {
    chrome, caches: { open: async () => cache }, fetch, Response, AbortSignal, TextDecoder,
  });
  const send = message => new Promise(resolve => listener(message, {}, resolve));
  assert.equal((await send({ type: 'egov-check-law-catalog' })).ok, true);
  assert.deepEqual(offsets, [0, 1]);
  assert.equal(cache.rows.length, 2);
  const hits = await send({ type: 'egov-search-law-catalog', query: '特例' });
  assert.deepEqual(Array.from(hits, law => law.lawId), ['1', '0']);
  const saved = await send({ type: 'egov-saved-law-aliases', ids: ['0'] });
  assert.deepEqual(Object.keys(saved), ['0']);
  assert.deepEqual(Array.from(saved['0']), ['特例法', 'abc']);
});
