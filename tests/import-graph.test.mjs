// The shape of the engine's imports, from its import statements only: no cycle, a kernel that loads nothing above
// the leaves, adapters that reach the engine only through leaves. A leaf is a file that imports no engine file except other leaves (src/time.mjs, the shared sleep and time constants, is one).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const files = d => readdirSync(join(root, d), { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(d, e.name)) : /\.mjs$/.test(e.name) ? [join(d, e.name)] : []));
// The guard of an agent's git and gh is one file for the engine and for a cell, which holds no engine code, and so is the rule of
// which vault item is a key and what its value is (cell/receiver/keys.mjs, which imports nothing). A step's helpers are started by one file too (cell/receiver/fan.mjs, with the picture taker capture.mjs and lib.mjs beside it). The path of Chrome for Testing is one file of scripts/, used by the worker's browser and by the tools.
const all = [...['src', 'adapters', 'bin'].flatMap(files), 'cell/receiver/outgoing.mjs', 'cell/receiver/keys.mjs', 'cell/receiver/fan.mjs', 'cell/receiver/capture.mjs', 'cell/receiver/lib.mjs', 'scripts/chrome.mjs'];
const IMPORT = /(?:\bimport\s+(?:[^'"]*?\sfrom\s+)?|\bexport\s+[^'"]*?\sfrom\s+|\bimport\s*\(\s*)['"](\.[^'"]+)['"]/g;
const graph = new Map(all.map(f => [f, [...readFileSync(join(root, f), 'utf8').matchAll(IMPORT)].map(m => relative(root, resolve(root, dirname(f), m[1])))]));
const leaf = f => graph.get(f)?.every(leaf) ?? false;

test('the import graph has no cycle', () => {
  const state = new Map(), path = [], cycles = [];
  const visit = f => {
    if (state.get(f) === 'done') return;
    if (state.get(f) === 'open') { cycles.push([...path.slice(path.indexOf(f)), f].join(' > ')); return; }
    state.set(f, 'open'); path.push(f);
    for (const t of graph.get(f) ?? []) visit(t);
    path.pop(); state.set(f, 'done');
  };
  for (const f of graph.keys()) visit(f);
  assert.deepEqual(cycles, []);
});

test('the kernel imports only leaves', () => {
  const bad = graph.get('src/db.mjs').filter(t => !leaf(t));
  assert.deepEqual(bad, []);
});

test('an adapter reaches outside the adapters only through leaves', () => {
  const bad = [...graph].filter(([f]) => f.startsWith('adapters/')).flatMap(([f, ts]) => ts.filter(t => !t.startsWith('adapters/') && !leaf(t)).map(t => `${f} > ${t}`));
  assert.deepEqual(bad, []);
});
