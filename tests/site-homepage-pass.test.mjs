// The homepage design pass: the demo's app parts come from the app kit, one accent meaning, one tile tint, no glow, tool names
// kept, Footfall themed only by its variables, the closing caption's widow fix, the demo sized by layout, captions that hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../site/${p}`, import.meta.url), 'utf8');

test('the demo takes its goal input, add-work card, coach and window strip from the app kit, with no copied markup', () => {
  const s = read('story3.js');
  for (const b of ['U.goalInput(', 'U.addWork(', 'U.coach(', 'U.windowStrip(']) assert.ok(s.includes(b), b);
  for (const copy of [/'cstart'/, /'cfield'/, /'cbar'/, /'clbl'/, /'titlebar'/, /'lights'/, /'wtitle'/, /'ctail'/, /'qbody'/, /'ilbl2'/, /'qsubmit'/])
    assert.doesNotMatch(s, copy, `story3.js builds ${copy} itself`);
  const k = read('appui.js');
  for (const b of ['windowStrip: windowStrip', 'goalInput: goalInput', 'addWork: addWork', 'coach: coach']) assert.ok(k.includes(b), b);
  assert.doesNotMatch(read('scenes/story3.css'), /qadd-card \.(nh|field|idea|qadd)\b/);
});

test('heading accents carry no green or blue class; amber stays only on "needs you"', () => {
  const h = read('index.html');
  assert.doesNotMatch(h, /class="hl k\d"/);
  assert.equal((h.match(/hl amber/g) || []).length, 1);
  assert.doesNotMatch(read('scenes/story3.css'), /\.pcard[^{]*\{[^}]*#E0A458/i);
  assert.match(read('story3.js'), /el\('span', 'btn ghost pgo', 'Start'\)/);
});

test('the kinds tiles share one neutral tint and the glow rule is gone at its source', () => {
  assert.doesNotMatch(read('scenes/kinds3.js'), /--tint|#[0-9a-f]{6}/i);
  assert.doesNotMatch(read('scenes/kinds3.css'), /::before|radial-gradient/);
  assert.doesNotMatch(read('scenes/polish3.css'), /\.kt::before|\.kt\[style/);
});

test('tool chips keep their names on narrow screens', () => {
  assert.doesNotMatch(read('scenes/tools3.css'), /\.tm-name \{ display: none/);
});

test('the Footfall footer is themed only through the variables it reads', () => {
  for (const f of ['scenes/polish3.css', 'scenes/v3.css']) {
    for (const rule of read(f).match(/[^{}]*footfall-footer[^{}]*\{[^}]*\}/g) || []) {
      const body = rule.slice(rule.indexOf('{') + 1, -1).split(';').map((d) => d.trim()).filter(Boolean);
      for (const d of body) assert.match(d, /^--k-/, `${f}: ${rule.trim()}`);
    }
  }
});

test('the closing caption keeps its widow fix whenever the scene writes it', () => {
  assert.match(read('scenes/nochat.js'), /function setCap\(t, instant\) \{\n\s+t = t\.replace\(\/ \(\\S\+\)\$\/, '\\u00a0\$1'\)/);
});

test('the demo window fits the column by layout, with no scaling script', () => {
  assert.equal(existsSync(new URL('../site/scenes/v3.js', import.meta.url)), false);
  assert.doesNotMatch(read('index.html'), /scenes\/v3\.js/);
  assert.doesNotMatch(read('scenes/v3.css'), /\.v3demo \{[^}]*transform/);
});

test('every beat caption holds at least 3 seconds', () => {
  const streams = read('scenes/streams.js'), caps = streams.match(/var CAPS = \[(.*)\];/)[1];
  for (const [, a, b] of caps.matchAll(/\[([\d.]+), ([\d.]+|PERIOD), '/g)) assert.ok((b === 'PERIOD' ? 15.2 : +b) - a >= 3, `streams caption ${a}-${b}`);
  assert.match(read('scenes/workgraph.js'), /setCap\('Each card is one outcome and its done-when lines\.', true\);\n\s+var r1 = domNode\(0, now\);\n\s+await wait\(3000\)/);
  assert.match(read('scenes/asking.js'), /await tick\(3000, ok\);\n\s+\/\/ b\. it needs you/);
});
