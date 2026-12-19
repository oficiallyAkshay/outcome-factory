// Docs that restate a fact of the code stay true to their source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { engineSize } from '../site/facts.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(`${root}/${f}`, 'utf8');

test('the README size line is within 5 percent of what site/facts.mjs counts', () => {
  const m = /About ([\d,]+) lines in (\d+) files/.exec(read('README.md'));
  assert.ok(m, 'README has no "About N lines in N files" line');
  const said = { lines: Number(m[1].replace(/,/g, '')), files: Number(m[2]) };
  const real = engineSize(root);
  for (const k of ['lines', 'files']) {
    assert.ok(Math.abs(said[k] - real[k]) <= real[k] * 0.05, `README says ${said[k]} ${k}, node site/facts.mjs counts ${real[k]}`);
  }
});

test('docs/reference/serve.md lists every x-reload key of the config schema under its mark', () => {
  const serve = read('docs/reference/serve.md');
  const keys = (re) => { const m = re.exec(serve); assert.ok(m, `serve.md has no list for ${re}`); return [...m[1].matchAll(/`(\w+)`/g)].map((x) => x[1]).sort(); };
  const listed = {
    live: keys(/marks `x-reload: live` \(([^)]*)\)/),
    job: keys(/A `job` key \(([^)]*)\)/),
    boot: keys(/A `boot` key \(([^)]*)\)/),
  };
  const schema = JSON.parse(read('schemas/config.json')).properties;
  const want = { live: [], job: [], boot: [] };
  for (const [k, v] of Object.entries(schema)) if (v['x-reload']) want[v['x-reload']].push(k);
  for (const mark of Object.keys(want)) assert.deepEqual(listed[mark], want[mark].sort(), `x-reload: ${mark}`);
});
