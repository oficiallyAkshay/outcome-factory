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

test('every demo toolbar switch carries its label as its name, so it has one before the demo starts', () => {
  assert.match(read('appui.js'), /var sw = function \(label, on\) \{[^}]*b\.setAttribute\('aria-label', label\)/);
});

test('the asking and work-graph scenes read as pictures with their labels', () => {
  const html = read('index.html');
  for (const k of ['asking', 'workgraph']) assert.match(html, new RegExp(`<div class="${k}" role="img" aria-label="`), k);
});

test('the alpha pill is 12px or more and the button badge 11px or more', () => {
  const css = read('scenes/polish3.css'), px = (sel) => +css.match(new RegExp(`:root ${sel} \\{[^}]*font-size: (\\d+)px`))[1];
  assert.ok(px('\\.alpha') >= 12, 'alpha');
  assert.ok(px('\\.btn \\.abadge') >= 11, 'abadge');
});

test('the footer column headings are h2 after the page headings, styled as before', () => {
  for (const f of ['index.html', 'whats-new.html']) {
    assert.doesNotMatch(read(f), /<h4/, f);
    assert.match(read(f), /<div class="fcol"><h2>Product<\/h2>/, f);
  }
  assert.match(read('scenes/polish3.css'), /:root \.foot \.fcol h2 \{[^}]*font-size: var\(--fs-eyebrow\)/);
  assert.match(read('scenes/foot3.css'), /\.foot \.fcol h2 \{ margin: 0 0 4px;/);
});

test('the demo window title uses no long dash', () => {
  for (const f of ['story3.js']) assert.doesNotMatch(read(f), /Outcome Factory (—|\\u2014)/, f);
});

test('the page holds one Footfall credit, in the closing footer, at 4.5:1 or more', () => {
  const html = read('index.html'), wraps = html.match(/data-footfall/g) || [];
  assert.equal(wraps.length, 1);
  assert.match(html, /<section class="scene dark closer" id="download">[\s\S]*data-footfall[\s\S]*<\/section>/);
  const css = read('scenes/polish3.css'), tokens = read('tokens.css');
  const tok = (n) => { const v = css.match(new RegExp(`--${n}: (#[0-9a-f]{6}|var\\(--[\\w-]+\\))`))[1];
    return v[0] === '#' ? v : tokens.match(new RegExp(`${v.slice(4, -1)}: (#[0-9a-f]{6})`))[1]; };
  const mute = css.match(/:root \.ffwrap \.footfall-footer \.k-pow \{ --k-mute: var\(--(tx-\d)\); \}/)[1];
  const rgb = (s) => [1, 3, 5].map((i) => parseInt(s.slice(i, i + 2), 16));
  const lum = (c) => c.map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const bg = rgb(tok('bg-1')), fg = rgb(tok(mute)).map((v, i) => v * 0.75 + bg[i] * 0.25);
  assert.ok((lum(fg) + 0.05) / (lum(bg) + 0.05) >= 4.5);
});
