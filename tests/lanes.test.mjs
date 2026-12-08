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

test('a running build whose lane goes off stops at once and is ready again when the lane is live', async () => {
  // Live 2026-12-08: an outcome moved to an off lane kept six builds running and held every slot from the outcome moved ahead of it.
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('w1', { outcome: 'x' }));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  ctl.configure({ lanes: [lane('x', 'off')] });
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'cancelling', 'the build of an off lane is told to stop on the next tick');
  release();
  await ctl.settle();
  assert.equal(db.runs()[0].state, 'cancelled');
  ctl.configure({ lanes: [lane('x', 'live')] });
  release = null;
  assert.equal(await ctl.tick(), 1, 'the withdrawn ticket starts again once its lane is live');
  release && release();
  await ctl.settle();
  assert.equal(db.ticket('w1').stage, 'done');
});

test('a withdrawn build stays ready when the tracker still says it is in progress, and starts again', async () => {
  // Live 2026-12-08: after a reorder withdrew a build, the tracker's "In Progress" read back as running;
  // 81 tickets sat at running with no build, and a blocker held five tickets behind it.
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('w3', { outcome: 'x' }));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  ctl.configure({ lanes: [lane('x', 'off')] });
  await ctl.tick();
  release();
  await ctl.settle();
  await ctl.tick();
  assert.equal(db.ticket('w3').stage, 'ready');
  db.addEvent({ key: 'e-echo', source: 'linear', type: 'ticket.upsert', ticket: 'w3', payload: { ...db.ticket('w3'), stage: 'running' } });
  await ctl.tick();
  assert.equal(db.ticket('w3').stage, 'ready', 'the tracker echo does not mark it running');
  db.setStage('w3', 'running'); // a stage an older engine left behind heals on the next tick
  await ctl.tick();
  assert.equal(db.ticket('w3').stage, 'ready');
  ctl.configure({ lanes: [lane('x', 'live')] });
  release = null;
  assert.equal(await ctl.tick(), 1, 'it starts again once its lane is live');
  release && release();
  await ctl.settle();
  assert.equal(db.ticket('w3').stage, 'done');
});

test('a running build whose ticket the tracker stops ends at once and stays stopped', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('w2', { outcome: 'x' }));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  db.setStage('w2', 'stopped');
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'cancelling');
  release();
  await ctl.settle();
  assert.equal(await ctl.tick(), 0, 'a ticket the tracker stopped is not started again');
  assert.equal(db.ticket('w2').stage, 'stopped');
});

test('work that moves ahead takes the slot at once: the build behind it stops and is ready again; equal work never swaps', async () => {
  // Owner, 2026-12-08: any ticket or ordering change at once leaves running only what should run.
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', { outcome: 'b' }));
  const rel = {};
  const slow = { ok: (ctx) => new Promise(ok => { rel[ctx?.ticket?.id ?? Object.keys(rel).length] = () => ok({ ok: true }); }) };
  const lanes = [lane('a', 'live', { rank: 9 }), lane('b', 'live', { rank: 1 })];
  const ctl = createController(db, { lanes, slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.equal(db.runs()[0].ticket, 'low');
  db.upsertTicket(T('peer', { outcome: 'b' }));
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'running', 'equal work arriving never stops a running build');
  db.upsertTicket(T('high', { outcome: 'a' }));
  await ctl.tick();
  assert.equal(db.run(db.runs().find(r => r.ticket === 'low').id).state, 'cancelling', 'the build behind the new work stops on the same tick');
  for (const f of Object.values(rel)) f();
  await ctl.settle();
  for (let i = 0; i < 20 && db.ticket('high').stage !== 'done'; i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 10)); for (const f of Object.values(rel)) f(); await ctl.settle(); }
  assert.equal(db.ticket('high').stage, 'done');
  await ctl.tick(); // the next tick puts the stopped build back in line
  assert.ok(['ready', 'running', 'done'].includes(db.ticket('low').stage), `the stopped build is not left stopped: ${db.ticket('low').stage}`);
});
