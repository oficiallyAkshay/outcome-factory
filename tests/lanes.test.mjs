import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { loadConfig, setLaneMode, watchConfig } from '../src/config.mjs';
import { layoutOf } from '../src/lanes.mjs';
const echo = ({ updated, change, ...row }) => row; // a tracker's echo of a ticket carries no derived field

const root = fileURLToPath(new URL('..', import.meta.url));
const clock = () => { let t = 1000; return () => ++t; };
const T = (id, repo, o = {}) => ({ id, source: 'test', job: 'build', outcome: `o-${repo}`, repo, ...o });
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] } };
const code = { ok: async () => ({ ok: true }) };
const lane = (id, mode, o = {}) => ({ id, key: 'repo', values: [id], slots: 5, ...(mode ? { mode } : {}), ...o });
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 25)); } return false; };

test('an off lane takes no slot from a live lane', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('s1', 'sh')); db.upsertTicket(T('l1', 'li'));
  const ctl = createController(db, { lanes: [lane('sh', 'off'), lane('li', 'live', { slots: 1 })], slots: 1, runbooks, code });
  assert.equal(await ctl.tick(), 1);
  await ctl.settle();
  assert.equal(db.ticket('l1').stage, 'done');
  assert.equal(db.ticket('s1').stage, 'ready');
});

test('an off lane starts nothing; going back is one setting', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('o1', 'x'));
  const ctl = createController(db, { lanes: [lane('x', 'off')], slots: 1, runbooks, code });
  assert.equal(await ctl.tick(), 0);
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
  setLaneMode(f, 'x', 'off');
  assert.equal(loadConfig(f).lanes[0].mode, 'off');
  assert.throws(() => setLaneMode(f, 'x', 'maybe'), /mode/);
  assert.throws(() => setLaneMode(f, 'nope', 'live'), /no lane or pool/);
});

test('the config reloads on change; a bad file keeps the old config and says why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'off')] }));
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
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } }); // its own empty home: no engine serves, so no real engine on this Mac answers
  assert.match(cli('lanes'), /main\s+lane live/);
  cli('lane', 'reviews', 'off');
  assert.match(cli('lanes'), /reviews\s+pool off/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'outcome-factory.json'), 'utf8')).pools.find(l => l.id === 'reviews').mode, 'off');
});

test('the CLI lists a work stream that takes tickets only by its stream label', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  cpSync(join(root, 'template'), dir, { recursive: true });
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } });
  const f = join(dir, 'outcome-factory.json'), cfg = JSON.parse(readFileSync(f, 'utf8'));
  cfg.lanes = [...cfg.lanes, { id: 'side-quests', slots: 1 }];
  writeFileSync(f, JSON.stringify(cfg));
  assert.match(cli('lanes'), /side-quests\s+lane live\s+1 slots\s+tickets labelled stream:side-quests/);
  assert.ok(JSON.parse(cli('lanes', '--json')).some(r => r.id === 'side-quests' && r.kind === 'lane' && r.mode === 'live'));
});

test('status lists no next ticket for a lane that is off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  cpSync(join(root, 'template'), dir, { recursive: true });
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8', env: { ...process.env, OF_HOME: join(dir, 'home') } }); // its own empty home: no engine serves, so no real engine on this Mac answers
  mkdirSync(join(dir, 'state'), { recursive: true });
  const db = open(join(dir, 'state/work.db'));
  db.upsertTicket(T('X-1', 'r'));
  db.raw.close();
  const next = () => JSON.parse(cli('status', '--json')).next;
  assert.deepEqual(next(), ['X-1@main']);
  cli('lane', 'main', 'off');
  assert.deepEqual(next(), [], 'an off lane starts nothing, so status lists nothing');
});

test('a catch-all lane that is off does not take tickets of another lane', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('l1', 'li'));
  const all = { id: 'all', catchAll: true, slots: 5, mode: 'off' };
  const ctl = createController(db, { lanes: [all, lane('li', 'off')], slots: 1, runbooks, code });
  assert.equal(await ctl.tick(), 0);
});

test('a running build whose lane goes off stops at once and is ready again when the lane is live', async () => {
  // Live 2026-12-08: an outcome moved to an off lane kept six builds running and held every slot from the outcome moved ahead of it.
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('w1', 'x'));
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
  db.upsertTicket(T('w3', 'x'));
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
  db.addEvent({ key: 'e-echo', source: 'linear', type: 'ticket.upsert', ticket: 'w3', payload: { ...echo(db.ticket('w3')), stage: 'running' } });
  await ctl.tick();
  assert.equal(db.ticket('w3').stage, 'ready', 'the tracker echo does not mark it running');
  ctl.configure({ lanes: [lane('x', 'live')] });
  release = null;
  assert.equal(await ctl.tick(), 1, 'it starts again once its lane is live');
  release && release();
  await ctl.settle();
  assert.equal(db.ticket('w3').stage, 'done');
});

test('a running build whose ticket the tracker stops ends at once and stays stopped', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('w2', 'x'));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  db.setIntent('w2', 'cancelled');
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'cancelling');
  release();
  await ctl.settle();
  assert.equal(await ctl.tick(), 0, 'a ticket the tracker stopped is not started again');
  assert.equal(db.ticket('w2').stage, 'stopped');
});

test('work placed ahead takes the slot of a build that has begun, which runs again later; equal work never swaps', async () => {
  // The owner's order applies at once: the build that work placed ahead outranks stops and is ready again.
  const db = open(':memory:', { now: clock() });
  // Ported to lanes as rows: work moves ahead when its outcome is placed ahead in the same lane (it was a higher-ranked lane).
  db.upsertTicket(T('low', 'x', { outcome: 'b' }));
  const rel = {};
  const slow = { ok: (ctx) => new Promise(ok => { rel[ctx?.ticket?.id ?? Object.keys(rel).length] = () => ok({ ok: true }); }) };
  const lanes = [lane('x', 'live', { slots: 1 })];
  const ctl = createController(db, { lanes, slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.equal(db.runs()[0].ticket, 'low');
  db.upsertTicket(T('peer', 'x', { outcome: 'b' }));
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'running', 'equal work arriving never stops a running build');
  db.upsertTicket(T('high', 'x', { outcome: 'a', priority: 1 }));
  db.placeOutcome('a', { order: 0 });
  await ctl.tick();
  assert.equal(db.run(db.runs().find(r => r.ticket === 'low').id).state, 'cancelling', 'Urgent work placed ahead stops a build that has begun');
  for (const f of Object.values(rel)) f();
  await ctl.settle();
  for (let i = 0; i < 20 && ['high', 'low'].some(t => db.ticket(t).stage !== 'done'); i++) { await ctl.tick(); await new Promise(r => setTimeout(r, 10)); for (const f of Object.values(rel)) f(); await ctl.settle(); }
  assert.equal(db.ticket('high').stage, 'done');
  assert.equal(db.ticket('low').stage, 'done', 'the stopped build runs again by itself');
});

test('a claim that has begun no step is released when other work ranks ahead of it', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('low', 'x', { outcome: 'b' }));
  db.upsertTicket(T('high', 'x', { outcome: 'a', priority: 1 }));
  db.placeOutcome('a', { order: 0 });
  db.startRun({ id: 'low#1', ticket: 'low', job: 'build', lane: 'x', ttl: 60_000, owner: 'other' }); // claimed, no step written yet
  const ctl = createController(db, { lanes: [lane('x', 'live', { slots: 1 })], slots: 1, runbooks, code });
  await ctl.tick();
  assert.equal(db.run('low#1').state, 'cancelling');
});

test('a waiting run does not resume while its lane is off, or its ticket is held', async () => {
  for (const [name, change] of [['lane off', c => c.configure({ lanes: [lane('x', 'off')] })], ['held', (c, db) => db.setIntent('w', 'held')]]) {
    const db = open(':memory:', { now: clock() });
    db.upsertTicket(T('w', 'x'));
    db.startRun({ id: 'w#1', ticket: 'w', job: 'build', lane: 'x', ttl: 60_000, owner: 'o' });
    db.setStep('w#1', 's', 'waiting', { retryAt: db.now() - 1, until: { kind: 'time', at: db.now() - 1 } }); // its wait is due
    assert.ok(db.moveRun('w#1', ['running'], 'waiting'));
    const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code });
    change(ctl, db);
    await ctl.tick(); await ctl.settle();
    assert.equal(db.run('w#1').state, 'waiting', `${name}: it stays waiting`);
    assert.equal(ctl.nextDue(), null, `${name}: no timer is armed for it`);
    ctl.configure({ lanes: [lane('x', 'live')] });
    db.setIntent('w', 'open');
    await ctl.tick(); await ctl.settle();
    assert.notEqual(db.run('w#1').state, 'waiting', `${name}: it resumes once the ticket may move`);
  }
});

// The lanes block of a live install, written before lanes were rows: lanes by outcomes, all off, sharing 6 slots.
// Its tracker ids are kept one to one with each team key swapped for a neutral one.
const LIVE = {"slots": 6, "lanes": [{"id": "column-1", "outcomes": ["TA-2036", "TA-2004", "TB-1046"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 99, "mode": "off"}, {"id": "column-3", "outcomes": ["TB-1710"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 97, "mode": "off"}, {"id": "column-4", "outcomes": ["TB-1577", "TB-1782", "TB-1754", "TB-1749", "TC-2932", "TB-1745", "TB-1742", "TB-1738", "TB-1735", "TB-1731", "TB-1728", "TB-1725", "TB-1722", "TA-1920", "TC-2911", "TB-1378", "TC-2833", "TB-356", "TB-1648", "TB-1625", "TC-2878", "TC-2857", "TC-2074", "TC-2073", "TC-2098"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 96, "mode": "off"}, {"id": "column-5", "outcomes": ["TB-678", "TB-522", "TB-519", "TB-518", "TB-405", "TB-126", "TB-56"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 95, "mode": "off"}, {"id": "column-6", "outcomes": ["TB-1698", "TB-464", "TB-57"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 94, "mode": "off"}, {"id": "column-7", "outcomes": ["TB-876", "TC-2279", "TB-406", "TC-2067", "TC-2063"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 93, "mode": "off"}, {"id": "column-8", "outcomes": ["TC-2068"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 92, "mode": "off"}, {"id": "column-9", "outcomes": ["TB-1396", "TB-1388"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 91, "mode": "off"}, {"id": "column-10", "outcomes": ["TD-200", "TD-199", "TD-198", "TD-147"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 90, "mode": "off"}, {"id": "column-11", "outcomes": ["TA-290"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 89, "mode": "off"}, {"id": "unplaced", "outcomes": ["TF-440", "TD-362", "TE-39", "TB-768", "TA-725", "TC-2485"], "jobs": ["build"], "min": 0, "slots": 6, "rank": 1, "mode": "off"}]};

test('a live install with lanes by outcomes still loads and keeps each lane and its mode; its lists are handed on to become labels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'outcome-factory.json');
  writeFileSync(f, JSON.stringify(LIVE, null, 2));
  const cfg = loadConfig(f);
  assert.equal(cfg.slots, 6, 'the lanes share the machine total of 6');
  assert.deepEqual(cfg.lanes.map(l => [l.id, l.mode]), LIVE.lanes.map(l => [l.id, 'off']));
  assert.deepEqual(cfg.streamLists, Object.fromEntries(LIVE.lanes.map(l => [l.id, l.outcomes])));
  assert.ok(cfg.lanes.every(l => !l.catchAll), 'no lane takes outcomes it does not list');
  const db = open(':memory:', { now: clock() });
  const at = Object.fromEntries(LIVE.lanes.flatMap(l => l.outcomes.map(o => [o, l.id])));
  const O = (id, outcome) => db.upsertTicket({ id, source: 'test', job: 'build', outcome, ...(at[outcome] ? { labels: [`stream:${at[outcome]}`] } : {}) });
  for (let i = 0; i < 7; i++) O(`c4-${i}`, 'TB-1577');
  O('c1-0', 'TA-2036'); O('c5-0', 'TB-678'); O('x-0', 'XYZ-1');
  const ctl = () => createController(db, { ...loadConfig(f), runbooks, code });
  assert.equal(await ctl().tick(), 0, 'every lane is off: nothing starts');
  // Going live is one lane at a time.
  setLaneMode(f, 'column-4', 'live');
  setLaneMode(f, 'column-1', 'live');
  const picks = [];
  const c = ctl();
  assert.equal(await c.tick(), 6, 'the live lanes share the 6 slots');
  for (const r of db.runs()) picks.push([r.ticket, r.lane]);
  assert.deepEqual(picks[0], ['c1-0', 'column-1'], 'the higher-ranked lane goes first');
  assert.ok(picks.slice(1).every(([t, l]) => t.startsWith('c4-') && l === 'column-4'), JSON.stringify(picks));
  assert.equal(db.ticket('c5-0').stage, 'ready', 'a lane that stays off starts nothing');
  assert.equal(db.ticket('x-0').stage, 'ready', 'an outcome no lane lists gets no lane');
  await c.settle();
});

test('a reload logs "restart needed" for a changed key that is not live, and not for a live one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'off')], guard: { maxLoad: 4 } }));
  const logs = [];
  const w = watchConfig(f, () => {}, m => logs.push(m), { interval: 30, debounce: 20 });
  try {
    await new Promise(r => setTimeout(r, 100));
    writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'live')], guard: { maxLoad: 4 }, port: 7500 }));
    assert.ok(await until(() => logs.some(m => /restart needed: port/.test(m))), 'port is named');
    assert.ok(!logs.some(m => /restart needed: (lanes|guard)/.test(m)), 'live keys are not named');
  } finally { w.close(); }
});

test('a limits edit logs "restart needed: limits", and a runbook file edit does not log runbooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  mkdirSync(join(dir, 'runbooks'));
  const rb = n => writeFileSync(join(dir, 'runbooks', 'a.json'), JSON.stringify({ id: 'a', steps: [{ id: 's', kind: 'code', run: 'x', with: { n } }] }));
  rb(1);
  writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'off')], limits: { resumes: 3 } }));
  const logs = [];
  const w = watchConfig(f, () => {}, m => logs.push(m), { interval: 30, debounce: 20 });
  try {
    await new Promise(r => setTimeout(r, 100));
    rb(2);
    writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'off')], limits: { resumes: 9 } }));
    assert.ok(await until(() => logs.some(m => /restart needed: limits/.test(m))), 'limits is named');
    assert.ok(!logs.some(m => /restart needed: runbooks/.test(m)), 'a runbook file edit is live');
  } finally { w.close(); }
});

test('periodic settings are live: update, learn, strays and the pull backoff need no restart', async () => {
  const { restartKeys } = await import('../src/config.mjs');
  const keys = restartKeys({}, { update: { everyHours: 1 }, learn: { everyHours: 1 }, strays: { everyHours: 1 }, pullBackoffSeconds: 5, pullBackoffMaxMinutes: 2 });
  assert.deepEqual(keys, []);
});

test('the stray sweep interval and the pull backoff cap load from the config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-per-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, JSON.stringify({ strays: { everyHours: 0.1 }, pullBackoffMaxMinutes: 2 }));
  const cfg = loadConfig(f);
  assert.equal(cfg.strays.everyHours, 0.1);
  assert.equal(cfg.pullBackoffMaxMinutes, 2);
});

test('snapshots.copyTo loads against the config folder, is a boot key, and has no default', async () => {
  const { restartKeys } = await import('../src/config.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'of-snap-'));
  const f = join(dir, 'c.json');
  writeFileSync(f, '{}');
  assert.equal(loadConfig(f).snapshotCopyTo, null);
  writeFileSync(f, JSON.stringify({ snapshots: { copyTo: '../away' } }));
  assert.equal(loadConfig(f).snapshotCopyTo, join(dir, '..', 'away').replace(/\/$/, ''));
  assert.deepEqual(restartKeys({}, { snapshots: { copyTo: 'x' } }), ['snapshots']);
});

test('an edit to a runbook file alone reloads the config', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'c.json');
  mkdirSync(join(dir, 'runbooks'));
  const rb = n => writeFileSync(join(dir, 'runbooks', 'a.json'), JSON.stringify({ id: 'a', steps: [{ id: 's', kind: 'code', run: 'x', with: { n } }] }));
  rb(1);
  writeFileSync(f, JSON.stringify({ lanes: [lane('x', 'off')] }));
  const seen = [];
  const w = watchConfig(f, cfg => seen.push(cfg), () => {}, { interval: 30, debounce: 20 });
  try {
    await new Promise(r => setTimeout(r, 100));
    rb(2);
    assert.ok(await until(() => seen.at(-1)?.runbooks.a.steps[0].with.n === 2), 'the new runbook is handed over');
    writeFileSync(join(dir, 'runbooks', 'b.json'), JSON.stringify({ id: 'b', steps: [{ id: 's', kind: 'code', run: 'x' }] }));
    assert.ok(await until(() => seen.at(-1)?.runbooks.b), 'a new runbook file is seen');
  } finally { w.close(); }
});

test('changing the workflows folder key is live, not a restart', async () => {
  const { restartKeys } = await import('../src/config.mjs');
  assert.deepEqual(restartKeys({ workflows: 'a' }, { workflows: 'b' }), []);
});

test('restartKeys can list only the boot keys', async () => {
  const { restartKeys } = await import('../src/config.mjs');
  const a = { limits: { resumes: 1 }, companions: { agent: 'x' } }, b = { limits: { resumes: 2 }, companions: { agent: 'y' } };
  assert.deepEqual(restartKeys(a, b, ['boot']), ['limits']);
});

test('a reload keeps the boot-key fields at their boot values and takes the live ones', async () => {
  const { bootView } = await import('../src/config.mjs');
  const pinned = { adapters: { agent: { branchPrefix: 'of/' }, github: { strays: 'close' } }, webhooks: { fallbackMinutes: 10 }, paused: false, slots: 2 };
  const next = { adapters: { agent: { branchPrefix: 'bot/' }, github: { strays: 'adopt' } }, webhooks: { fallbackMinutes: 1 }, paused: true, slots: 4 };
  const v = bootView(pinned, next);
  assert.equal(v.adapters.agent.branchPrefix, 'of/');
  assert.equal(v.adapters.github.strays, 'close');
  assert.equal(v.webhooks.fallbackMinutes, 10);
  assert.equal(v.paused, true);
  assert.equal(v.slots, 4);
});

test('a waiting run with no step left to wait on resumes only when the planner would pick its ticket', async () => {
  // Round 5: a run that redid after failed checks resumed into agent work over the lane cap, then withdraw() cancelled it.
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('a1', 'x'));
  db.upsertTicket(T('b1', 'x', { priority: 1 }));
  assert.ok(db.startRun({ id: 'a1#1', ticket: 'a1', job: 'build', lane: 'x', owner: 'o' }));
  db.setStep('a1#1', 'build/s', 'redo'); // the checks failed: the agent step is reset, nothing is left to wait on
  db.moveRun('a1#1', ['running'], 'waiting', { keepStage: true });
  assert.ok(db.startRun({ id: 'b1#1', ticket: 'b1', job: 'build', lane: 'x', ttl: 3_600_000, owner: 'o' }));
  const ctl = createController(db, { lanes: [lane('x', 'live', { slots: 1 })], slots: 1, runbooks, code: { ok: () => new Promise(() => {}) } });
  await ctl.tick();
  assert.equal(db.run('a1#1').state, 'waiting', 'the lane is full with a higher-ranked build: the redo run stays waiting');
  db.moveRun('b1#1', ['running'], 'done');
  await ctl.tick();
  assert.notEqual(db.run('a1#1').state, 'waiting', 'it resumes once the lane has room');
});

test('a row lane with no slots is refused, not folded into one catch-all lane', () => {
  const lanes = [{ id: 'web', key: 'repo', values: ['web'] }, { id: 'api', key: 'repo', values: ['api'] }];
  assert.throws(() => layoutOf(lanes, 2), /slots must be a whole number/);
  const ok = layoutOf(lanes.map(l => ({ ...l, slots: 1 })), 2);
  assert.deepEqual(ok.lanes.map(l => l.id), ['web', 'api']);
});

test('a build whose ticket the tracker closed before any pull request opened is cancelled', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('c1', 'x'));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  db.setIntent('c1', 'closed');
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'cancelling', 'a closed ticket with no pull request stops its build like a cancelled one');
  release();
  await ctl.settle();
});

test('a build whose ticket the tracker closed keeps running once it has a pull request', async () => {
  const db = open(':memory:', { now: clock() });
  db.upsertTicket(T('c2', 'x'));
  let release;
  const slow = { ok: () => new Promise(ok => { release = () => ok({ ok: true }); }) };
  const ctl = createController(db, { lanes: [lane('x', 'live')], slots: 1, runbooks, code: slow });
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => release));
  db.setStep(db.runs()[0].id, 'pr', 'done', 'https://example.invalid/o/r/pull/5');
  db.setPr(db.runs()[0].id, 5);
  db.setIntent('c2', 'closed');
  await ctl.tick();
  assert.equal(db.runs()[0].state, 'running', 'a closed ticket whose build has a pull request finishes');
  release();
  await ctl.settle();
});

test('a config with no workstreams loads with one catch-all workstream, and an outcome filed into it runs', async () => {
  for (const cfgText of [{}, { lanes: [] }]) {
    const dir = mkdtempSync(join(tmpdir(), 'of-'));
    const f = join(dir, 'outcome-factory.json');
    writeFileSync(f, JSON.stringify(cfgText));
    const cfg = loadConfig(f);
    assert.deepEqual(cfg.lanes.map(l => [l.id, l.catchAll, l.slots]), [['main', true, 2]], JSON.stringify(cfgText));
    const db = open(':memory:', { now: clock() });
    db.upsertTicket(T('n-1', 'r'));
    const c = createController(db, { ...cfg, runbooks, code });
    assert.equal(await c.tick(), 1, 'the outcome runs in the default workstream');
    assert.equal(db.runs()[0].lane, 'main');
    await c.settle();
    // The app's workstream switch and slot field reach the default too: it is written to the file then.
    setLaneMode(f, 'main', 'off');
    assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).lanes, [{ id: 'main', catchAll: true, slots: 2, mode: 'off' }]);
  }
});

test('a config with a workstream gets no default one beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-'));
  const f = join(dir, 'outcome-factory.json');
  writeFileSync(f, JSON.stringify({ lanes: [lane('x')] }));
  assert.deepEqual(loadConfig(f).lanes.map(l => l.id), ['x']);
  setLaneMode(f, 'x', 'off');
  assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')).lanes.map(l => l.id), ['x']);
});
