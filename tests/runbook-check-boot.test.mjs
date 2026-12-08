import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { checkConfig } from '../src/workflows.mjs';
import { watchConfig } from '../src/lanes.mjs';
import { doctor } from '../src/setup.mjs';

const world = (runbooks, workflows = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'of-rcb-'));
  mkdirSync(join(dir, 'runbooks'));
  mkdirSync(join(dir, 'workflows'));
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ lanes: [{ id: 'main', mode: 'live' }] }));
  for (const [f, rb] of Object.entries(runbooks)) writeFileSync(join(dir, 'runbooks', f), JSON.stringify(rb));
  for (const [f, wf] of Object.entries(workflows)) writeFileSync(join(dir, 'workflows', f), JSON.stringify(wf));
  return join(dir, 'outcome-factory.json');
};
const code = id => ({ id, kind: 'code', run: 'shell' });
const until = async (f, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };

test('an onFail or onConflict that names no step in its runbook is a problem', () => {
  const cfg = { runbooks: { a: { id: 'a', steps: [{ ...code('push'), onFail: 'tpyo' }, { ...code('merge'), onConflict: 'push' }] } }, workflows: {} };
  const p = checkConfig(cfg, { code: { shell: 1 } });
  assert.equal(p.length, 1);
  assert.match(p[0], /a\/push: onFail names no step in this runbook: tpyo/);
});

test('two steps with one id in a runbook are a problem', () => {
  const cfg = { runbooks: { a: { id: 'a', steps: [code('x'), code('x')] } }, workflows: {} };
  assert.ok(checkConfig(cfg, { code: { shell: 1 } }).some(m => /duplicate step id/.test(m)));
});

test('two runbook files with one id refuse the config', () => {
  const f = world({ 'a.json': { id: 'a', steps: [code('x')] }, 'b.json': { id: 'a', steps: [code('y')] } });
  assert.throws(() => loadConfig(f), /duplicate runbook id a/);
});

test('a workflow whose id is a runbook id refuses the config', () => {
  const f = world({ 'a.json': { id: 'a', steps: [code('x')] } }, { 'w.json': { id: 'a', runbooks: ['a'] } });
  assert.throws(() => loadConfig(f), /also a runbook id/);
});

test('a reload that fails the runbook check keeps the old config and says why', async () => {
  const f = world({ 'a.json': { id: 'a', steps: [code('x')] } });
  const seen = [], logs = [];
  const w = watchConfig(f, c => seen.push(c), m => logs.push(m), { interval: 30, debounce: 20, validate: c => checkConfig(c, { code: { shell: 1 } }) });
  try {
    await new Promise(r => setTimeout(r, 100));
    const before = seen.length;
    writeFileSync(join(f, '..', 'runbooks', 'a.json'), JSON.stringify({ id: 'a', steps: [{ id: 'x', kind: 'code', run: 'nope' }] }));
    assert.ok(await until(() => logs.some(m => /old config kept.*no code step: nope/.test(m))));
    assert.equal(seen.length, before);
  } finally { w.close(); }
});

test('doctor fails the config line for a runbook that names a missing wait check', async () => {
  const f = world({ 'a.json': { id: 'a', steps: [{ id: 'w', kind: 'wait', until: 'never-defined' }] } });
  const d = await doctor(f, { run: async () => '', env: {}, node: '22.13.0' });
  const l = d.lines.find(x => x.name === 'config');
  assert.equal(l.ok, false);
  assert.match(l.detail, /no wait check: never-defined/);
});
