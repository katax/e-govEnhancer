const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup() {
  const data = {};
  let handler;
  const local = {
    async get() { return structuredClone(data); },
    async set(items) { Object.assign(data, structuredClone(items)); },
    async remove(key) { delete data[key]; },
  };
  const runtime = {
    onMessage: { addListener(fn) { handler = fn; } },
    sendMessage(message) { return new Promise(resolve => handler(message, {}, resolve)); },
  };
  const context = vm.createContext({ chrome: { storage: { local }, runtime }, setTimeout });
  for (const file of ['egov-shared', 'egov-app', 'transfer-data', 'user-data-background']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../shared', file + '.js'), 'utf8'), context);
  }
  return { data, local, save: context.EgovShared.saveUserData, app: context.EgovApp };
}

const storageKey = 'textHighlights:v1:129AC0000000089';
const change = id => ({ kind: 'highlights', storageKey, changes: [{ id, t: 1 }], deleted: [] });

test('failed reads never overwrite or remove notes, subsequent requests still work', async () => {
  const { data, local, save } = setup();
  data[storageKey] = [{ id: 'original' }];
  const get = local.get;
  local.get = async () => { throw Error('unavailable'); };
  await assert.rejects(save(change('new')), /unavailable/);
  assert.deepEqual(data[storageKey], [{ id: 'original' }]);
  local.get = get;
  await Promise.all([save(change('one')), save(change('two'))]);
  assert.deepEqual(data[storageKey].map(item => item.id), ['original', 'one', 'two']);
});

test('favorite changes preserve concurrent positions and never resurrect removed laws', async () => {
  const { data, save } = setup();
  data.favorites = [{lawId:'A'}, {lawId:'B'}];
  const position = lawId => save({kind:'favorite', lawId, position:{lastArticleKey:'1'}});
  await Promise.all([position('A'), position('B'), save({kind:'shortcut', lawId:'A', value:'abc'})]);
  assert.deepEqual(data.favorites, [{lawId:'A',lastArticleKey:'1',shortcut:'ABC'}, {lawId:'B',lastArticleKey:'1'}]);
  await Promise.all([save({kind:'favorite', lawId:'B', enabled:false}), position('B')]);
  assert.equal(data.favorites.length, 1);
});

test('selection moves without re-filtering rows and refreshes after shortcut changes', () => {
  const { app } = setup();
  let writes = 0;
  const rows = Array.from({length:1000}, () => ({
    set hidden(value) { writes++; }, classList: { add(){}, remove(){} },
    setAttribute(){ this.selected = true; }, removeAttribute(){ this.selected = false; },
  }));
  const list = app.createListSelection(rows, {});
  const codes = rows.map((_, i) => String(i));
  list.filter('', codes);
  list.select(0, 'keyboard');
  list.filter('', codes);
  list.select(1, 'pointer');
  assert.equal(writes, 1000);
  assert.equal(rows[0].selected, false);
  list.filter('9', codes);
  assert.equal(list.indexOf(9), 0);
  list.filter('9', ['9']);
  assert.equal(list.indexOf(9), -1);
});

for (const lite of [true, false]) {
  test((lite ? 'Lite' : 'e-Gov') + ' excludes overflow notes from deletion', () => {
    const file = lite ? 'shared/text-highlights.js' : 'content.js';
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const functions = (start, end) => source.slice(source.indexOf('function ' + start), source.indexOf('function ' + end));
    const records = new Map(Array.from({length:1002}, (_, i) => [String(i), {id:String(i), t:i}]));
    const deleted = new Set();
    const confirm = () => true;
    const noop = () => {};
    const context = vm.createContext({
      global:{confirm}, window:{confirm}, records, textHighlightRecords:records,
      DISPLAY_LIMIT:1000, TEXT_HIGHLIGHT_DISPLAY_LIMIT:1000,
      rangesByColor:{}, textHighlightRanges:{}, dirtyRecordIds:new Set(), textHighlightDirtyRecordIds:new Set(),
      deletedRecordIds:deleted, textHighlightDeletedRecordIds:deleted, persistSoon:noop, persistTextHighlightRecordsSoon:noop,
      clearRestoreNotice:noop, clearTextHighlightRestoreNotice:noop, restore:async()=>{}, restoreTextHighlights:async()=>{},
    });
    vm.runInContext(lite
      ? functions('getUnrestoredRecords', 'getDisplayLimitExceededCount') +
        functions('deleteUnrestoredHighlights', 'ignoreRestoreNotice') + 'deleteUnrestoredHighlights()'
      : functions('getUnrestoredTextHighlightRecords', 'getTextHighlightDisplayLimitExceededCount') +
        functions('deleteUnrestoredTextHighlights', 'ignoreTextHighlightRestoreNotice') + 'deleteUnrestoredTextHighlights()', context);
    assert.equal(deleted.size, 1000);
    assert.deepEqual([...records.keys()], ['0','1']);
  });
}

test('conflict review leaves storage untouched until all choices are confirmed', async () => {
  const law = storageKey.split(':').at(-1);
  const note = (id, x, q) => ({id,x,q,y:x+q.length,c:'yellow',m:id,t:1,u:'1.1',v:'1.1',f:2,
    a:'a',s:x,e:x+q.length,l:q.length,h:'',k:'',z:'',p:'',n:''});
  for (const choice of ['current','incoming','union','stale']) {
    const {save,data} = setup();
    const original = note('A',0,'abc');
    data[storageKey] = [original];
    const request = {kind:'importHighlights',merge:true,incoming:{
      type:'egov-extension-text-highlights', version:1,laws:{[law]:[note('B',2,'cde')]},
    }};
    const {conflicts} = await save(request);
    assert.equal(conflicts.length,1);
    assert.equal(conflicts[0].memo,'A\n\nB');
    assert.deepEqual(data[storageKey],[original]);
    const choices = [{current:conflicts[0].current,choice}];
    if (choice === 'stale') {
      original.m = 'edited';
      await assert.rejects(save({...request,choices}),/確認中/);
      assert.equal(data[storageKey][0].m,'edited');
      continue;
    }
    await save({...request,choices});
    assert.equal(data[storageKey].length,1);
    const saved = data[storageKey][0];
    assert.equal(saved.q, {current:'abc',incoming:'cde',union:'abcde'}[choice]);
    assert.equal(saved.m, {current:'A',incoming:'B',union:'A\n\nB'}[choice]);
  }
});
