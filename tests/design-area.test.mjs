import { test } from 'node:test';
import assert from 'node:assert/strict';
import { areaOf, areaGaps, touchedBy, sourcesFor, reviewScope, scopeWords, requirementGaps, unmetOf, laterOf } from '../src/design-area.mjs';

const screens = [
  { id: 'home', name: 'Home', states: ['empty'] },
  { id: 'editor', name: 'Editor', states: ['a', 'b'] },
  { id: 'preview', name: 'Preview' },
];
const brief = area => ({ brief: { design: { area } } });
const good = brief({
  product: [{ id: 'home', name: 'Home' }, { id: 'billing', name: 'Billing' }],
  changes: [{ screen: 'editor', parts: ['look section', ' look section '] }],
  affects: [{ screen: 'preview', parts: ['frame'], because: 'editor' }, { screen: 'home', because: 'nope' }, { screen: 'ghost' }],
  requirements: ['Each slider has a number', '', 'Each slider has a number', 'Reset works'],
});

test('areaOf normalizes: drops unknown ids, dedupes, nulls a bad because', () => {
  const a = areaOf(good, screens);
  assert.equal(a.given, true);
  assert.deepEqual(a.product.map(p => p.id), ['home', 'billing']);
  assert.deepEqual(a.changes, [{ screen: 'editor', parts: ['look section'] }]);
  assert.deepEqual(a.affects, [{ screen: 'preview', parts: ['frame'], because: 'editor' }, { screen: 'home', parts: [], because: null }]);
  assert.deepEqual(a.requirements, ['Each slider has a number', 'Reset works']);
});

test('areaOf puts a drawn screen in neither list into changes', () => {
  const a = areaOf(brief({ product: [{ id: 'home' }], changes: [{ screen: 'editor', parts: ['x'] }] }), screens);
  assert.deepEqual(a.changes.map(c => c.screen), ['editor', 'home', 'preview']);
  assert.deepEqual(a.changes[1].parts, []);
});

test('areaOf gives the default area for an older brief', () => {
  for (const o of [{}, null, brief('x'), brief({}), brief({ product: [{ nope: 1 }], changes: [{ screen: 'ghost' }] })]) {
    const a = areaOf(o, screens);
    assert.equal(a.given, false);
    assert.deepEqual(a.product, [{ id: 'home', name: 'Home' }, { id: 'editor', name: 'Editor' }, { id: 'preview', name: 'Preview' }]);
    assert.deepEqual(a.changes.map(c => c.screen), ['home', 'editor', 'preview']);
    assert.deepEqual([a.affects, a.requirements], [[], []]);
  }
  assert.doesNotThrow(() => areaOf(undefined, undefined));
});

test('areaGaps names what is missing', () => {
  assert.deepEqual(areaGaps({}, screens), ['The brief has no design area.']);
  const g = areaGaps(good, screens).join('\n');
  assert.match(g, /"ghost" is not drawn/);
  assert.match(g, /"home" names no changed screen/);
  assert.doesNotMatch(g, /no requirements|no product/);
  const g2 = areaGaps(brief({ changes: [{ screen: 'zzz' }] }), screens).join('\n');
  assert.match(g2, /no product screens/);
  assert.match(g2, /"zzz" is not drawn/);
  assert.match(g2, /"preview" is in neither/);
  assert.match(g2, /no requirements/);
  assert.deepEqual(areaGaps(brief({ product: [{ id: 'home' }], changes: [{ screen: 'editor' }, { screen: 'home' }], affects: [{ screen: 'preview', because: 'editor' }], requirements: ['r'] }), screens), []);
});

const chain = { changes: [{ screen: 'a', parts: [] }], affects: [{ screen: 'b', parts: [], because: 'a' }, { screen: 'c', parts: [], because: 'b' }, { screen: 'd', parts: [], because: null }, { screen: 'e', parts: [], because: 'x' }] };

test('touchedBy follows chains, no repeats, ids first', () => {
  assert.deepEqual(touchedBy(chain, ['a']), ['a', 'b', 'c', 'd']);
  assert.deepEqual(touchedBy(chain, ['b', 'b']), ['b', 'c']);
  assert.deepEqual(touchedBy(chain, ['e']), ['e']);
  assert.deepEqual(touchedBy(chain, []), []);
  assert.deepEqual(touchedBy(null, ['a']), ['a']);
});

test('sourcesFor lists the changed screens a screen is affected by', () => {
  const area = areaOf(good, screens);
  const s = sourcesFor(screens, area);
  assert.deepEqual(s.find(x => x.id === 'preview'), { id: 'preview', states: undefined, from: ['editor'] });
  assert.deepEqual(s.find(x => x.id === 'home').from, ['editor']); // because null: any changed screen
  assert.deepEqual(s.find(x => x.id === 'editor'), { id: 'editor', states: ['a', 'b'] });
  assert.ok(!('from' in s.find(x => x.id === 'editor')));
});

const sc2 = [{ id: 'front' }, { id: 'front-page' }, { id: 'edit' }];
const area2 = { changes: [{ screen: 'front', parts: [] }, { screen: 'front-page', parts: [] }, { screen: 'edit', parts: [] }], affects: [], requirements: [] };
const P = { front: '/x/shots/front-aaaaaaaaaaaa/1.png', page: '/x/shots/front-page-bbbbbbbbbbbb/1.png', edit: '.report/design/edit/1.png', odd: '/x/other.png' };

test('reviewScope: first review opens everything', () => {
  const r = reviewScope({ area: area2, screens: sc2, drawn: { [P.front]: 'h1', [P.odd]: 'h2' } });
  assert.deepEqual(r, { whole: true, open: [P.front, P.odd], standing: [], screens: ['front', 'front-page', 'edit'] });
});

test('reviewScope: later round opens faulted screens, changed pictures, unknown paths', () => {
  const drawn = { [P.front]: 'h1', [P.page]: 'h2', [P.edit]: 'h3', [P.odd]: 'h4' };
  const r = reviewScope({ area: area2, screens: sc2, drawn, before: { old: 'h1', old2: 'h2', old3: 'h3', old4: 'h4' }, faulted: ['front'] });
  assert.equal(r.whole, false);
  assert.deepEqual(r.screens, ['front']);
  assert.deepEqual(r.open, [P.front, P.odd]); // front-page is not front
  assert.deepEqual(r.standing, [P.page, P.edit]);
  const r2 = reviewScope({ area: area2, screens: sc2, drawn: { ...drawn, [P.edit]: 'new' }, before: { old: 'h1', old2: 'h2', old3: 'h3', old4: 'h4' }, faulted: ['front'] });
  assert.deepEqual(r2.open, [P.front, P.edit, P.odd]);
  const r3 = reviewScope({ area: area2, screens: sc2, drawn, before: { a: 'h1', b: 'h2', c: 'h3', d: 'h4' }, faulted: null });
  assert.deepEqual(r3.screens, ['front', 'front-page', 'edit']);
  assert.deepEqual(r3.standing, []);
});

test('reviewScope: a fault on a changed screen opens the screens it affects', () => {
  const area = { changes: [{ screen: 'edit', parts: [] }], affects: [{ screen: 'front', parts: [], because: 'edit' }] };
  const r = reviewScope({ area, screens: sc2, drawn: { [P.front]: 'h1', [P.page]: 'h2' }, before: { a: 'h1', b: 'h2' }, faulted: ['edit'] });
  assert.deepEqual(r.open, [P.front]);
  assert.deepEqual(r.standing, [P.page]);
});

test('scopeWords: whole lists the area and requirements', () => {
  const area = areaOf(good, screens);
  const w = scopeWords({ area, scope: { whole: true } });
  assert.match(w, /editor \(look section\)/);
  assert.match(w, /preview \(frame\), because editor changed/);
  assert.match(w, /1\. Each slider has a number\n2\. Reset works/);
  assert.match(w, /design\.checked/);
  assert.doesNotMatch(w, /last look/);
  assert.match(scopeWords({ area, scope: { whole: false }, last: true }), /last look before the owner is asked/);
});

test('scopeWords: a narrow round lists open pictures and omits empty lists', () => {
  const w = scopeWords({ area: area2, scope: { whole: false, screens: ['front'], open: ['p1.png'], standing: ['p2.png', 'p3.png'] } });
  assert.match(w, /only that the named faults are fixed/);
  assert.match(w, /p1\.png/);
  assert.match(w, /2 pictures did not change/);
  assert.match(w, /`reviewed`/);
  const w2 = scopeWords({ area: area2, scope: { whole: false, screens: [], open: [], standing: [] } });
  assert.doesNotMatch(w2, /Open these|did not change|Screens in scope/);
});

test('requirementGaps and unmetOf read design.checked', () => {
  const area = { requirements: ['one', 'two', 'three'] };
  const checked = [{ requirement: 1, result: 'met' }, { requirement: 2, result: 'yes' }, { requirement: 3, result: 'not met' }];
  assert.deepEqual(requirementGaps(area, checked), [2]);
  assert.deepEqual(unmetOf(area, checked), [{ n: 3, text: 'three' }]);
  assert.deepEqual(requirementGaps(area, null), [1, 2, 3]);
  assert.deepEqual(unmetOf(area, undefined), []);
  assert.deepEqual(requirementGaps(null, checked), []);
});

test('a requirement left for later is answered, is not unmet and is listed', () => {
  const area = { requirements: ['one', 'the owner says yes'] }, checked = [{ requirement: 1, result: 'met' }, { requirement: 2, result: 'later' }];
  assert.deepEqual([requirementGaps(area, checked), unmetOf(area, checked), laterOf(area, checked)], [[], [], [{ n: 2, text: 'the owner says yes' }]]);
  const w = scopeWords({ area, scope: { whole: true } });
  assert.match(w, /Give "later" to a requirement that no drawing can meet at this step/);
  assert.match(w, /Never give it to what the pictures can show/);
});
