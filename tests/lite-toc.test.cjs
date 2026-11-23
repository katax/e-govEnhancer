const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const sharedContext = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'shared', 'egov-shared.js'), 'utf8'), sharedContext);

const element = (tagName, children = [], textContent = '') => ({ tagName, children, textContent });
const group = (tag, title, children = [], range = '') => element(tag, [
  element(`${tag}Title`, [], title),
  ...(range ? [element('ArticleRange', [], range)] : []),
  ...children,
]);

function build(root) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'viewer.js'), 'utf8');
  const context = vm.createContext({
    tocItems: [],
    EgovShared: sharedContext.EgovShared,
    childElements: node => node.children,
    getNodeText: node => node?.textContent || '',
    firstChildOfTag: (node, tag) => node.children.find(child => child.tagName === tag),
    kanjiToNumber: value => value,
  });
  vm.runInContext(source.slice(source.indexOf('  function buildTocItems('),
    source.indexOf('  function rebuildArticleIndex(')), context);
  context.buildTocItems(root);
  return JSON.parse(JSON.stringify(context.tocItems));
}

test('TOC containers inherit the first descendant article without losing hierarchy', () => {
  const items = build(element('TOC', [group('TOCPart', 'Part', [
    group('TOCChapter', 'Chapter', [group('TOCSection', 'Section', [
      group('TOCSubsection', 'Subsection', [], '第10条―第20条'),
      group('TOCSubsection', 'Next subsection', [], '第21条―第30条'),
    ])]),
  ])]));
  assert.deepEqual(items.map(item => item.articleNum), ['10', '10', '10', '10', '21']);
  assert.deepEqual(items.map(item => item.level), [0, 1, 2, 3, 3]);
  assert.equal(items[2].text, 'Section');
});

test('TOC article ranges use Arabic numbers while headings keep their original numbers', () => {
  assert.equal(sharedContext.EgovShared.formatTocArticleNumbers('第一章（第一千二条の二―第一千二十条）'),
    '第一章（第1002条の2～第1020条）');
});

test('LITE natural focus selects the deepest preceding target at the current position', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'viewer.js'), 'utf8');
  const at = top => ({ getBoundingClientRect: () => ({ top }) });
  const context = vm.createContext({
    tocItems: [{ articleNum: '1' }, { articleNum: '10' }, { articleNum: '10' }, { articleNum: '20' }],
    articleIndex: new Map([['1', at(-1000)], ['10', at(-200)], ['20', at(600)]]),
    getArticleAtViewportRatio: () => at(0),
  });
  vm.runInContext(source.slice(source.indexOf('  function getNaturalLiteTocFocusIndex('),
    source.indexOf('  function showTocDialog(')), context);
  assert.equal(context.getNaturalLiteTocFocusIndex(), 2);
});

test('normal natural focus resolves targets without an undefined position helper', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');
  class Element { constructor(top) { this.top = top; } getBoundingClientRect() { return { top: this.top }; } }
  const targets = { '#a': new Element(-500), '#b': new Element(-100), '#c': new Element(600) };
  const context = vm.createContext({
    Element, URL, location: new URL('https://laws.e-gov.go.jp/law/test'),
    getArticleAtViewport25pct: () => new Element(0),
    getHashTargetElement: hash => targets[hash],
  });
  vm.runInContext(source.slice(source.indexOf('  function getNaturalTocFocusIndex('),
    source.indexOf('  function showLawTocDialog(')), context);
  assert.equal(context.getNaturalTocFocusIndex(['a', 'b', 'c'].map(id => ({ href: `https://laws.e-gov.go.jp/law/test#${id}` }))), 1);
});

test('TOC keeps an explicit range and does not borrow a following sibling target', () => {
  const items = build(element('TOC', [
    group('TOCSection', 'Explicit', [group('TOCSubsection', 'Child', [], '第11条')], '第10条'),
    group('TOCSection', 'Empty'),
    group('TOCSection', 'Following', [], '第30条'),
  ]));
  assert.deepEqual(items.map(item => item.articleNum), ['10', '11', '', '30']);
});
