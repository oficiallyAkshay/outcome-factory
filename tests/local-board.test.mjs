// The local board: with no tracker set, tickets live in the engine's own database, and a person types a goal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { buildEngine } from '../src/engine.mjs';
import { doctor } from '../src/setup.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { addGoal } from '../src/outcomes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bin = join(root, 'bin/of.mjs');
const tmp = p => mkdtempSync(join(tmpdir(), p));
// The controller reads the events the doors wrote and applies them; paused, it reads nothing but these commands and starts no run.
const tick = async db => { const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true }); await c.tick(); await c.settle(); };
// A command-line run with no engine serving: its own empty home, so a real engine on this Mac never answers it.
const of = (home, ...args) => execFileSync(process.execPath, ['--no-warnings', bin, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, OF_HOME: home } });
const cfgOf = (adapters = {}) => ({ db: ':memory:', adapters, runbooks: {}, workflows: {}, lanes: [] });

test('with no tracker set, the engine uses the local board', async () => {
  const db = open();
  const { adapters } = await buildEngine(cfgOf(), { db });
  assert.equal(adapters.tracker?.name, 'local');
  assert.deepEqual(await adapters.tracker.pull(), []);
});

test('a tracker of kind local is the local board too', async () => {
  const db = open();
  const { adapters } = await buildEngine(cfgOf({ tracker: { kind: 'local' } }), { db });
  assert.equal(adapters.tracker?.name, 'local');
});

test('local create makes parent-n ids under the parent, with the parent repo and the blockers', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', job: 'review', repo: 'app', stage: 'running' });
  const t = local({ db });
  const a = await t.create({ title: 'A', body: 'do a', parent: 'G-1', blockers: [] });
  const b = await t.create({ title: 'B', parent: 'G-1', blockers: [a.id] });
  assert.deepEqual([a.id, b.id], ['G-1-1', 'G-1-2']);
  assert.deepEqual([b.parent, b.blockers, b.job, b.outcome, b.repo], ['G-1', ['G-1-1'], 'build', 'G-1', 'app']);
  assert.equal(db.ticket('G-1-2').blockers[0], 'G-1-1');
  assert.equal(db.ticket('G-1-1').body, 'do a');
});

test('local comment keeps the text on the ticket in the database', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local' });
  await local({ db }).comment('G-1', 'Done: built it');
  assert.equal(db.entries('G-1', 'finding').at(-1).body.text, 'Done: built it');
});

test('a typed goal becomes a ready review ticket; ids count up', () => {
  const db = open();
  const g1 = addGoal(db, { text: 'Make the game load in under 2 seconds\n\nDone when: the load test says 2s.' });
  const g2 = addGoal(db, { text: 'Second goal' });
  assert.deepEqual([g1.id, g2.id], ['G-1', 'G-2']);
  const t = db.ticket('G-1');
  assert.deepEqual([t.job, t.stage, t.parent, t.source, t.title], ['review', 'ready', null, 'local', 'Make the game load in under 2 seconds']);
  assert.match(t.body, /Done when/);
  assert.throws(() => addGoal(db, { text: '  ' }), /text/);
});

test('a goal takes the only repo when none is named, and refuses an unknown repo', () => {
  const db = open();
  assert.equal(addGoal(db, { text: 'x' }, { repos: { app: {} } }).repo, 'app');
  assert.equal(addGoal(db, { text: 'y', repo: 'web' }, { repos: { app: {}, web: {} } }).repo, 'web');
  assert.throws(() => addGoal(db, { text: 'z' }, { repos: { app: {}, web: {} } }), /--repo/);
  assert.throws(() => addGoal(db, { text: 'z', repo: 'nope' }, { repos: { app: {} } }), /nope/);
});

test('POST /api/goals makes a goal; empty text is a 400', async () => {
  const db = open();
  const srv = createApi(db, { token: '', repos: { app: {} } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text: 'Ship the site' }) });
  assert.equal(r.status, 201);
  const made = await r.json();
  assert.equal(made.id, 'G-1');
  assert.equal(db.ticket('G-1'), undefined, 'the controller makes the ticket when it reads the goal event');
  await tick(db);
  assert.equal(db.ticket('G-1').repo, 'app');
  assert.equal((await fetch(`${base}/api/goals`, { method: 'POST', body: '{}' })).status, 400);
  const list = await (await fetch(`${base}/api/tickets`)).json();
  assert.deepEqual(list.map(t => t.id), ['G-1']);
  srv.close();
});

test('with no engine serving, the goal command appends a goal event that the next start applies', async () => {
  const dir = tmp('of-goal-');
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ db: 'state/work.db' }));
  const out = of(join(dir, 'home'), 'goal', 'Add a dark mode', '--config', join(dir, 'outcome-factory.json'));
  assert.match(out, /G-1/);
  const db = open(join(dir, 'state/work.db'));
  assert.equal(db.ticket('G-1'), undefined, 'the command wrote no ticket');
  assert.deepEqual(db.pendingEvents().map(e => [e.type, e.source, e.ticket]), [['goal', 'cli', 'G-1']]);
  await tick(db);
  assert.deepEqual([db.ticket('G-1').title, db.ticket('G-1').job], ['Add a dark mode', 'review']);
  db.close();
});

test('init with a repo path writes a local-board config for that repo', () => {
  const repo = tmp('of-repo-');
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/someone/game.git']);
  const dir = join(tmp('of-init-'), 'cfg');
  const env = { ...process.env };
  delete env.LINEAR_API_KEY;
  execFileSync(process.execPath, ['--no-warnings', bin, 'init', dir, '--repo', repo], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  const cfg = JSON.parse(readFileSync(join(dir, 'outcome-factory.json'), 'utf8'));
  assert.equal(cfg.adapters.tracker.kind, 'local');
  const name = Object.keys(cfg.adapters.repos)[0];
  assert.deepEqual(cfg.adapters.repos[name], { path: repo, github: 'someone/game' });
  assert.equal(cfg.adapters.github.repo, 'someone/game');
});

test('init picks Linear only when LINEAR_API_KEY is set and a team is given', () => {
  const dir = join(tmp('of-init-'), 'cfg');
  execFileSync(process.execPath, ['--no-warnings', bin, 'init', dir, '--team', 'ENG'], { encoding: 'utf8', env: { ...process.env, LINEAR_API_KEY: 'k' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const cfg = JSON.parse(readFileSync(join(dir, 'outcome-factory.json'), 'utf8'));
  assert.deepEqual(cfg.adapters.tracker, { kind: 'linear', team: 'ENG', parentJob: 'review' });
});

test('doctor passes the tracker line for the local board without any key', async () => {
  const dir = tmp('of-doc-');
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ adapters: { tracker: { kind: 'local' } } }));
  const d = await doctor(join(dir, 'outcome-factory.json'), { run: async () => 'ok', env: {}, node: '22.12.0' });
  const line = d.lines.find(l => l.name === 'tracker key');
  assert.equal(line.ok, true);
  assert.match(line.detail, /local board/);
});

// End to end with a fake agent: a typed goal is reviewed into two tickets, they build, and the review closes the goal.
test('end to end: goal typed, review makes 2 children, children build, review closes the goal', async () => {
  const db = open();
  const runbooks = {
    review: { id: 'review', steps: [
      { id: 'children', kind: 'code', run: 'outcome.children' },
      { id: 'review', kind: 'agent', index: '/review.md' },
      { id: 'apply', kind: 'code', run: 'outcome.apply' }] },
    build: { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }, { id: 'report', kind: 'code', run: 'tracker.comment' }] },
  };
  const cfg = { ...cfgOf({ repos: { app: { path: '/nowhere', github: 'someone/app' } } }), runbooks };
  const { adapters, code, waits } = await buildEngine(cfg, { db });
  const built = [];
  let reviews = 0;
  adapters.agent = { run: async ({ ticket, step }) => {
    if (step.id === 'make') { built.push(ticket.id); return { status: 'done', result: `built ${ticket.id}` }; }
    reviews++;
    return reviews === 1
      ? { status: 'done', result: 'two pieces', verdict: 'more', tickets: [{ title: 'Write the page' }, { title: 'Link it', blockedBy: ['#1'] }] }
      : { status: 'done', result: 'every line met', verdict: 'met' };
  } };
  const lanes = [{ id: 'main', catchAll: true, slots: 2 }];
  const c = createController(db, { lanes, slots: 2, runbooks, code, waits, adapters });
  const goal = addGoal(db, { text: 'Ship the help page' }, { repos: cfg.adapters.repos });
  for (let i = 0; i < 12 && db.ticket(goal.id).stage !== 'done'; i++) { await c.tick(); await c.settle(); }
  assert.equal(db.ticket(goal.id).stage, 'done');
  assert.equal(reviews, 2);
  assert.deepEqual(built, ['G-1-1', 'G-1-2']);
  for (const id of built) {
    const t = db.ticket(id);
    assert.deepEqual([t.stage, t.parent, t.repo, t.source], ['done', 'G-1', 'app', 'local']);
  }
  assert.deepEqual(db.ticket('G-1-2').blockers, ['G-1-1']);
  assert.equal(db.entries('G-1-1', 'finding').at(-1).body.text.split('\n')[0], 'Done: built G-1-1');
});

test('with no engine serving, the restart command appends a restart event, and refuses a ticket that is not stopped', async () => {
  const dir = tmp('of-restart-');
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'state/work.db' }));
  let db = open(join(dir, 'state/work.db'));
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running','waiting'], 'failed'); db.refreshStage('T-1');
  db.close();
  const restart = () => of(join(dir, 'home'), 'restart', 'T-1', '--config', config);
  assert.match(restart(), /T-1 is ready/);
  db = open(join(dir, 'state/work.db'));
  assert.equal(db.ticket('T-1').stage, 'stopped', 'the command wrote no state');
  await tick(db);
  assert.equal(db.ticket('T-1').stage, 'ready');
  db.close();
  assert.throws(restart, /not stopped/);
});

test('a restart and a goal each apply once, from their own event', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.moveRun('T-1#1', ['running'], 'failed'); db.refreshStage('T-1');
  db.addEvent({ key: 'restart:T-1:1', source: 'cli', type: 'restart', ticket: 'T-1' });
  db.addEvent({ key: 'goal:G-1', source: 'ui', type: 'goal', ticket: 'G-1', payload: { text: 'A goal', repo: null } });
  await tick(db);
  assert.equal(db.ticket('T-1').stage, 'ready');
  assert.deepEqual([db.ticket('G-1').title, db.ticket('G-1').job], ['A goal', 'review']);
  assert.deepEqual(db.pendingEvents(), [], 'both events are handled');
  await tick(db);
  assert.equal(db.tickets().filter(t => t.id.startsWith('G-')).length, 1, 'a second tick makes no second goal');
});

test('attachment links use the public address when one is set, else the local one', async () => {
  const db = open();
  assert.equal((await buildEngine({ ...cfgOf(), webhooks: { publicUrl: 'https://engine.example/' } }, { db })).rules.base, 'https://engine.example');
  assert.equal((await buildEngine({ ...cfgOf(), port: 7999 }, { db })).rules.base, 'http://127.0.0.1:7999');
});

test('a retried child filing with the same key makes one child and one made record', async () => {
  const { fileChild } = await import('../src/child.mjs');
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'goal', stage: 'ready' });
  const adapters = { tracker: local({ db }) };
  const a = await fileChild(db, adapters, 'G-1', { title: 'piece', key: 'made:r1:0' });
  const b = await fileChild(db, adapters, 'G-1', { title: 'piece', key: 'made:r1:0' });
  assert.equal(b, a);
  assert.equal(db.entries('G-1', 'made').length, 1);
  assert.equal(db.raw.prepare(`SELECT count(*) n FROM tickets WHERE parent='G-1'`).get().n, 1);
});

test('two processes adding a goal at once never overwrite each other', () => {
  const file = join(tmp('of-goal-'), 'work.db');
  const a = open(file), b = open(file);
  b.raw.exec('PRAGMA busy_timeout=0');
  let rivalFailed = false, fired = false, looks = 0;
  const ticket = a.ticket.bind(a);
  a.ticket = id => { // after the free id is chosen, before it is written: the other process adds a goal now
    if (++looks === 2 && !fired) { fired = true; try { addGoal(b, { text: 'rival goal' }); } catch { rivalFailed = true; } }
    return ticket(id);
  };
  addGoal(a, { text: 'first goal' });
  const titles = a.raw.prepare(`SELECT title FROM tickets WHERE id GLOB 'G-*' ORDER BY id`).all().map(r => r.title);
  assert.ok(rivalFailed ? titles.length === 1 && titles[0] === 'first goal' : titles.length === 2, `goals: ${titles}`);
});
