const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const lawId = '129AC0000000089';

test('normal history ignores the site heading and records the asynchronously loaded law title', () => {
  const headings = { h1: { textContent: '法令検索' } };
  const messages = [];
  let mutationCallback;
  let disconnected = false;
  const context = vm.createContext({
    document: { title: 'e-Gov 法令検索', querySelector: selector => headings[selector], documentElement: {} },
    getCurrentLawIdFromUrl: () => lawId,
    chrome: { runtime: { sendMessage: async message => { messages.push(message); } } },
    MutationObserver: class {
      constructor(callback) { mutationCallback = callback; }
      observe() {}
      disconnect() { disconnected = true; }
    },
    setTimeout() {},
  });
  vm.runInContext(read('shared/egov-shared.js'), context);
  const content = read('content.js');
  vm.runInContext('const shared = EgovShared;\n' +
    content.slice(content.indexOf('  function getCurrentLawName()'), content.indexOf('  async function showLawSearchDialog()')) +
    content.slice(content.indexOf('  function recordCurrentLawHistory('), content.indexOf('  async function initializeLawPageFeatures()')), context);
  vm.runInContext(`recordCurrentLawHistory('${lawId}')`, context);
  assert.equal(messages[0].law.lawName, '');
  headings['#titlebar .titlegroup h1'] = { textContent: '民法' };
  mutationCallback();
  assert.equal(messages[1].law.lawName, '民法');
  assert.equal(disconnected, true);
  vm.runInContext(`recordCurrentLawHistory('${lawId}')`, context);
  assert.equal(messages[2].law.lawName, '民法');
});

test('history repairs saved names from favorites and protects valid names from generic or ID-only records', async () => {
  const data = {
    openedLawHistory: [
      { lawId: 'A', lawName: '法令検索', mode: 'normal', lawNum: '番号' },
      { lawId: 'B', lawName: '会社法', mode: 'lite' },
      { lawId: 'C', lawName: 'e-Gov 法令検索', mode: 'normal' },
    ],
    favorites: [{ lawId: 'A', lawName: '民法' }],
  };
  const context = vm.createContext({ chrome: { storage: { local: {
    get: async () => data,
    set: async values => Object.assign(data, values),
  } } } });
  vm.runInContext(read('shared/egov-shared.js'), context);
  const background = read('background.js');
  vm.runInContext(background.slice(background.indexOf('let historyQueue ='), background.indexOf('async function actOnLawTab(')), context);
  await vm.runInContext('repairLawHistoryNames()', context);
  assert.deepEqual(Array.from(data.openedLawHistory, entry => entry.lawName), ['民法', '会社法', 'C']);
  assert.equal(data.openedLawHistory[0].lawNum, '番号');
  await vm.runInContext("updateLawHistory({lawId:'A',lawName:'法令検索',mode:'normal'},'record')", context);
  await vm.runInContext("updateLawHistory({lawId:'B',lawName:'B',mode:'normal'},'record')", context);
  await vm.runInContext("updateLawHistory({lawId:'C',lawName:'刑法',mode:'normal'},'record')", context);
  assert.deepEqual(Array.from(data.openedLawHistory, entry => entry.lawName), ['民法', '会社法', '刑法']);
  assert.equal(data.openedLawHistory[1].mode, 'normal');
});
