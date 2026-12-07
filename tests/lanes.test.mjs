import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { loadConfig } from '../src/config.mjs';
import { planDecisions, setLaneMode, watchConfig } from '../src/lanes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const clock = () => { let t = 1000; return () => ++t; };
const T = (id, o = {}) => ({ id, source: 'test', job: 'build', outcome: 'a', ...o });
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const code = { ok: async () => ({ ok: true }) };
const lane = (id, mode, o = {}) => ({ id, outcomes: [id], min: 0, max: 5, rank: 1, mode, ...o });
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };

test('a plan-only lane records what it would start and starts nothing', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('s1', { outcome: 'sh' })); db.upsertTicket(T('s2', { outcome: 'sh' }));
  const ctl = createController(db, { lanes: [lane('sh', 'plan-only')], slots: 2, runbooks, code });
  assert.equal(await ctl.tick(), 0);
  assert.equal(db.runs().length, 0);
  assert.equal(db.ticket('s1').stage, 'new');
  assert.deepEqual(planDecisions(db).map(d => [d.ticket, d.lane]), [['s1', 'sh'], ['s2', 'sh']]);
  await ctl.tick(); // a second tick records the same decision once
  assert.equal(planDecisions(db).length, 2);
});

test('a plan-only lane takes no slot from a live lane', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('s1', { outcome: 'sh' })); db.upsertTicket(T('l1', { outcome: 'li' }));
  const ctl = createController(db, { lanes: [lane('sh', 'plan-only', { rank: 10 }), lane('li', 'live')], slots: 1, runbooks, code });
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
  assert.equal(db.ticket('l1').stage, 'done');
  assert.equal(db.ticket('s1').stage, 'new');
});

test('an off lane neither starts nor records work; going back is one setting', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('o1', { outcome: 'x' }));
  const ctl = createController(db, { lanes: [lane('x', 'off')], slots: 1, runbooks, code });
  assert.equal(await ctl.tick(), 0);
  assert.equal(planDecisions(db).length, 0);
  ctl.configure({ lanes: [lane('x', 'live')] });
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
  assert.equal(db.ticket('o1').stage, 'done');
});

test('a lane with an unknown mode is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  writeFileSync(join(dir, 'c.json'), JSON.stringify({ lanes: [lane('x', 'maybe')] }));
  assert.throws(() => loadConfig(join(dir, 'c.json')), /mode/);
});

test('setting a lane mode writes the config file and refuses a bad mode or lane', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ lanes: [lane('x')] }, null, 2));
  setLaneMode(f, 'x', 'plan-only');
  assert.equal(loadConfig(f).lanes[0].mode, 'plan-only');
  assert.throws(() => setLaneMode(f, 'x', 'maybe'), /mode/);
  assert.throws(() => setLaneMode(f, 'nope', 'live'), /no lane/);
});

test('the config reloads on change; a bad file keeps the old config and says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'plan-only')] }));
  const seen = [], logs = [];
  const w = watchConfig(f, cfg => seen.push(cfg), m => logs.push(m), { interval: 30, debounce: 20 });
  try {
    await new Promise(r => setTimeout(r, 100));
    const before = seen.length;
    writeFileSync(f, '{ not json');
    assert.ok(await until(() => logs.some(m => /kept/.test(m))), 'bad file is logged');
    assert.equal(seen.length, before);
    writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'live')] }));
    assert.ok(await until(() => seen.at(-1)?.lanes[0].mode === 'live'), 'good file is loaded');
  } finally { w.close(); }
});

test('the CLI lists lanes with their mode and sets one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  cpSync(join(root, 'template'), dir, { recursive: true });
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8' });
  assert.match(cli('lanes'), /main\s+live/);
  cli('lane', 'audits', 'plan-only');
  assert.match(cli('lanes'), /audits\s+plan-only/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'outcome-factory.json'), 'utf8')).lanes.find(l => l.id === 'audits').mode, 'plan-only');
});

test('a catch-all plan-only lane does not take tickets of another lane', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('l1', { outcome: 'li' }));
  const all = { id: 'all', min: 0, max: 5, rank: 1, mode: 'plan-only' };
  const ctl = createController(db, { lanes: [all, lane('li', 'off')], slots: 1, runbooks, code });
  await ctl.tick();
  assert.equal(planDecisions(db).length, 0);
});
