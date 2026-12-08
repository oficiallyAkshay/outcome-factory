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
import { local, addGoal } from '../adapters/tracker/local.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const bin = join(root, 'bin/of.mjs');
const tmp = p => mkdtempSync(join(tmpdir(), p));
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
  assert.equal(db.ticket('G-1').repo, 'app');
  assert.equal((await fetch(`${base}/api/goals`, { method: 'POST', body: '{}' })).status, 400);
  const list = await (await fetch(`${base}/api/tickets`)).json();
  assert.deepEqual(list.map(t => t.id), ['G-1']);
  srv.close();
});

test('the goal command writes the goal into the config database', () => {
  const dir = tmp('of-goal-');
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ db: 'state/work.db' }));
  const out = execFileSync(process.execPath, ['--no-warnings', bin, 'goal', 'Add a dark mode', '--config', join(dir, 'outcome-factory.json')], { encoding: 'utf8' });
  assert.match(out, /G-1/);
  const db = open(join(dir, 'state/work.db'));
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
  const d = await doctor(join(dir, 'outcome-factory.json'), { run: async () => 'ok', env: {}, node: '22.12.0', secret: async () => null });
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
  const lanes = [{ id: 'main', outcomes: [], min: 1, max: 2, rank: 1 }];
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

test('the serve loop prunes handled events older than the retention window', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { spawn } = await import('node:child_process');
  const dir = tmp('of-prune-');
  const file = join(dir, 'state/work.db');
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ db: 'state/work.db', port: 17000 + Math.floor(Math.random() * 2000), adapters: { tracker: { kind: 'local' } } }));
  const seed = open(file);
  seed.addEvent({ key: 'old', source: 'test', type: 'note', ticket: 'T-1', payload: {} });
  seed.addEvent({ key: 'new', source: 'test', type: 'note', ticket: 'T-1', payload: {} });
  seed.markHandled('old'); seed.markHandled('new');
  seed.close();
  const raw = new DatabaseSync(file);
  raw.prepare("UPDATE events SET at=1 WHERE key='old'").run();
  raw.close();
  const child = spawn(process.execPath, ['--no-warnings', bin, 'serve', '--config', join(dir, 'outcome-factory.json'), '--every', '3600'], { stdio: 'ignore' });
  try {
    let keys = [];
    for (let i = 0; i < 100 && keys.length !== 1; i++) {
      await new Promise(r => setTimeout(r, 100));
      const r = new DatabaseSync(file, { readOnly: true });
      keys = r.prepare('SELECT key FROM events').all().map(x => x.key);
      r.close();
    }
    assert.deepEqual(keys, ['new']);
  } finally { child.kill('SIGKILL'); }
});

test('the restart command makes a stopped ticket ready and refuses one that is not stopped', () => {
  const dir = tmp('of-restart-');
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'state/work.db' }));
  let db = open(join(dir, 'state/work.db'));
  db.upsertTicket({ id: 'T-1', source: 'local', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  db.endRun('T-1#1', 'failed'); db.refreshStage('T-1');
  db.close();
  const of = () => execFileSync(process.execPath, ['--no-warnings', bin, 'restart', 'T-1', '--config', config], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(of(), /T-1 is ready/);
  db = open(join(dir, 'state/work.db'));
  assert.equal(db.ticket('T-1').stage, 'ready');
  db.close();
  assert.throws(of, /not stopped/);
});
