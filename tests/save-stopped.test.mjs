// A run that stops short of done is saved whole (adapters/agent/save-work.mjs): its edits in a commit on the ticket branch, everything a
// commit may not hold in the folder kept for the ticket, and one `saved:<run>:<n>` entry on the ticket that names where each file is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { filed } from './fixtures/filed.mjs';
import { exec } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { keepFolder } from '../adapters/agent/save-work.mjs';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };

function repoWith(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-stop-')), repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), 'local.env\ndist/\n');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  g(repo, 'add', '.');
  g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'start');
  return { root, repo, wt: worktrees({ repo, dir: join(root, 'wt'), base: 'HEAD', ...extra }) };
}
const savedEntries = db => db.raw.prepare("SELECT key, body FROM entries WHERE kind='saved' ORDER BY key").all().map(r => ({ key: r.key, ...JSON.parse(r.body) }));
const tracked = (repo, branch) => g(repo, 'ls-tree', '-r', '--name-only', branch).trim().split('\n');

function rig(wt, { now } = {}) {
  const db = open(':memory:', { ...(now && { now }) });
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks: { review: REVIEW }, adapters: { agent: {
    finish: ctx => wt.close(ctx.run, { done: ctx.done, ticket: ctx.ticket?.id }), save: ctx => wt.save(ctx.run, ctx.ticket?.id) } } });
  return { db, ctl };
}

const ENDS = [['order', 'cancelled', { reason: 'withdrawn', by: 'order' }], ['heat', 'cancelled', { reason: 'withdrawn', by: 'heat' }], ['pause', 'cancelled', { reason: 'withdrawn', by: 'pause' }],
  ['stop sign', 'cancelled', { reason: 'withdrawn', by: 'sign' }], ['blocker', 'cancelled', { reason: 'withdrawn', by: 'blocker' }], ['waits', 'cancelled', { reason: 'withdrawn', by: 'waits' }],
  ['owner cancel', 'cancelled', {}], ['step time limit', 'failed', {}]];
for (const [cause, state, how] of ENDS) {
  test(`a run stopped by ${cause} keeps its uncommitted file in a commit and writes a whole saved entry`, async () => {
    const { repo, wt } = repoWith();
    const { db, ctl } = rig(wt);
    const path = await wt.open('R-1', 'T-1');
    writeFileSync(join(path, 'work.txt'), 'edit\n');
    writeFileSync(join(path, 'a.txt'), 'two\n');
    db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
    assert.ok(db.moveRun('R-1', ['running'], state, how));
    await ctl.tick(); await ctl.settle();
    assert.deepEqual(tracked(repo, 'of/b-cd4a8a25abc2').sort(), ['.gitignore', 'a.txt', 'work.txt']);
    assert.equal(g(repo, 'show', 'of/b-cd4a8a25abc2:a.txt'), 'two\n');
    const [e, ...more] = savedEntries(db);
    assert.equal(more.length, 0);
    assert.equal(e.key, 'saved:R-1:1');
    assert.equal(e.whole, true);
    assert.equal(e.head, g(repo, 'rev-parse', 'of/b-cd4a8a25abc2').trim());
    assert.deepEqual(e.files.map(f => [f.path, f.where]).sort(), [['a.txt', 'commit'], ['work.txt', 'commit']]);
    assert.ok(e.cause && e.machine && typeof e.minutes === 'number' && typeof e.tokens === 'number');
    assert.equal(existsSync(path), false, 'the worktree goes once everything is saved');
    await ctl.tick(); await ctl.settle(); // the same stop again: no second entry, no second commit
    assert.equal(savedEntries(db).length, 1);
    assert.equal(g(repo, 'rev-list', '--count', 'of/b-cd4a8a25abc2').trim(), '2');
  });
}

test('a run that changed nothing gets an entry with no files, whole', async () => {
  const { wt } = repoWith();
  const { db, ctl } = rig(wt);
  await wt.open('R-1', 'T-1');
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'order' });
  await ctl.tick(); await ctl.settle();
  const [e] = savedEntries(db);
  assert.deepEqual([e.files, e.whole], [[], true]);
});

test('an interrupted run gets the commit and the entry before anything else touches its folder (shutdown and a killed engine)', async () => {
  for (const state of ['interrupted', 'running']) {
    const { repo, wt } = repoWith();
    const { db, ctl } = rig(wt);
    const path = await wt.open('R-1', 'T-1');
    writeFileSync(join(path, 'work.txt'), 'edit\n');
    db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x', ttl: 1 });
    if (state === 'interrupted') db.moveRun('R-1', ['running'], 'interrupted');
    else db.moveRun('R-1', ['running'], 'running', { claimUntil: 1 });
    await ctl.tick(); await ctl.settle();
    assert.ok(tracked(repo, 'of/b-cd4a8a25abc2').includes('work.txt'), state);
    const e = savedEntries(db)[0]; // the plan may also withdraw the run on this tick: the one save is whole either way
    assert.ok(e?.whole, state);
  }
});

test('.proof, .report and ignored files go to the kept folder, never into a commit; an ignored folder is left out', async () => {
  const { repo, root, wt } = repoWith();
  const path = await wt.open('R-1', 'T-1');
  for (const [f, text] of [['.proof/progress.md', 'p\n'], ['.report/plan.md', 'r\n'], ['local.env', 'X=1\n'], ['dist/out.js', 'built\n'], ['a.txt', 'two\n']]) { mkdirSync(join(path, f, '..'), { recursive: true }); writeFileSync(join(path, f), text); }
  const saved = await wt.save('R-1', 'T-1');
  assert.equal(saved.whole, true);
  assert.equal(existsSync(path), true, 'a save alone removes no worktree');
  assert.deepEqual(tracked(repo, 'of/b-cd4a8a25abc2').sort(), ['.gitignore', 'a.txt']);
  const kept = join(root, 'kept', 'T-1', 'R-1');
  assert.equal(saved.kept, kept);
  for (const f of ['.proof/progress.md', '.report/plan.md', 'local.env']) assert.ok(saved.files.some(x => x.path === f && x.where === 'kept'), f);
  assert.equal(readFileSync(join(kept, 'local.env'), 'utf8'), 'X=1\n');
  assert.deepEqual(saved.leftOut, ['dist/']);
  assert.equal(g(repo, 'log', '--all', '--name-only', '--format=').includes('.proof'), false);
  wt.dropKept('T-1');
  assert.equal(existsSync(kept), false);
});

test('a run with no repository keeps its whole folder in the kept folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-norepo-')), own = join(root, 'run'), kept = join(root, 'kept');
  mkdirSync(join(own, 'sub'), { recursive: true });
  writeFileSync(join(own, 'plan.md'), 'plan\n'); writeFileSync(join(own, 'sub', 'x.txt'), 'x\n');
  const r = keepFolder(own, kept);
  assert.equal(r.whole, true);
  assert.deepEqual(r.files.map(f => f.path).sort(), ['plan.md', 'sub/x.txt']);
  assert.equal(readFileSync(join(kept, 'sub', 'x.txt'), 'utf8'), 'x\n');
});

test('a file with a private word or a credential goes to the kept folder only; a list that cannot be read keeps everything out of the commit', async () => {
  const key = ['sk', 'a'.repeat(24)].join('-');
  for (const words of [async () => [/zebra/i], async () => { throw new Error('the word list cannot be read'); }]) {
    const { repo, wt } = repoWith({ words });
    const path = await wt.open('R-1', 'T-1');
    writeFileSync(join(path, 'note.txt'), 'a zebra here\n'); writeFileSync(join(path, 'keys.txt'), `k=${key}\n`); writeFileSync(join(path, 'ok.txt'), 'fine\n');
    const saved = await wt.save('R-1', 'T-1');
    assert.equal(saved.whole, true);
    const wordsRead = (await words().catch(() => null)) !== null;
    assert.deepEqual(tracked(repo, 'of/b-cd4a8a25abc2').filter(p => p !== '.gitignore' && p !== 'a.txt').sort(), wordsRead ? ['ok.txt'] : []);
    for (const f of wordsRead ? ['note.txt', 'keys.txt'] : ['note.txt', 'keys.txt', 'ok.txt']) assert.equal(saved.files.find(x => x.path === f)?.where, 'kept', f);
    assert.equal(g(repo, 'log', '--all', '-p').includes('zebra'), false);
  }
});

test('a failed copy and a failed commit keep the worktree and write no entry; the sweep saves it later', async () => {
  let failCopy = true, failCommit = true;
  const run = (cmd, args, o) => (failCommit && args.includes('commit') ? Promise.reject(new Error('commit refused')) : exec(cmd, args, o));
  const copy = (from, to) => { if (failCopy) throw new Error('disk full'); mkdirSync(join(to, '..'), { recursive: true }); writeFileSync(to, readFileSync(from)); };
  const { repo, wt } = repoWith({ run, copy });
  let later = 0;
  const { db, ctl } = rig(wt, { now: () => Date.now() + later });
  const path = await wt.open('R-1', 'T-1');
  writeFileSync(join(path, 'work.txt'), 'edit\n'); writeFileSync(join(path, 'local.env'), 'X=1\n');
  db.startRun({ id: 'R-1', ticket: 'T-1', job: 'review', lane: 'x' });
  db.moveRun('R-1', ['running'], 'cancelled', { reason: 'withdrawn', by: 'order' });
  await ctl.tick(); await ctl.settle(); // the commit fails
  assert.equal(existsSync(path), true); assert.equal(savedEntries(db).length, 0); assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false, 'a first failure raises no alarm');
  failCommit = false; later += 60_000; // the wait after the first failed try
  await ctl.tick(); await ctl.settle(); // the copy fails
  assert.equal(existsSync(path), true); assert.equal(savedEntries(db).length, 0);
  failCopy = false; later += 120_000; // the wait after the second
  await ctl.tick(); await ctl.settle();
  assert.equal(existsSync(path), false);
  const [e] = savedEntries(db);
  assert.equal(e.whole, true);
  assert.ok(tracked(repo, 'of/b-cd4a8a25abc2').includes('work.txt'));
  assert.equal(db.alarms().some(a => a.key === 'saved:R-1'), false);
});

test('a save of a folder with most tracked files gone commits no deletion and says it is not whole', async () => {
  const { repo, wt } = repoWith();
  for (let i = 0; i < 12; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
  g(repo, 'add', '.'); g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'more');
  const path = await wt.open('R-9', 'T-9');
  for (let i = 0; i < 12; i++) rmSync(join(path, `f${i}.txt`));
  writeFileSync(join(path, 'work.txt'), 'edit\n');
  const saved = await wt.save('R-9', 'T-9').catch(e => e.saved);
  assert.equal(saved.whole, false);
  assert.ok(saved.files.some(f => /^not whole: 12 of 14 tracked files are gone/.test(f.path) && f.where === 'failed'));
  const head = g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n');
  assert.ok(head.includes('f0.txt') && head.includes('work.txt'));
});

test('a save after a run deleted a few files on purpose still commits those deletions', async () => {
  const { repo, wt } = repoWith();
  for (let i = 0; i < 12; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
  g(repo, 'add', '.'); g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'more');
  const path = await wt.open('R-8', 'T-8');
  rmSync(join(path, 'f0.txt')); rmSync(join(path, 'f1.txt'));
  const saved = await wt.save('R-8', 'T-8');
  assert.equal(saved.whole, true);
  const head = g(path, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n');
  assert.ok(!head.includes('f0.txt') && !head.includes('f1.txt') && head.includes('f2.txt'));
});

test('a next run that finds a commit on its branch that only deletes most of the files drops it and says so', async () => {
  const { repo, wt } = repoWith();
  for (let i = 0; i < 12; i++) writeFileSync(join(repo, `f${i}.txt`), `${i}\n`);
  g(repo, 'add', '.'); g(repo, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'more');
  const path = await wt.open('R-7', 'T-7');
  writeFileSync(join(path, 'work.txt'), 'edit\n');
  g(path, 'add', 'work.txt'); g(path, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'real work');
  for (let i = 0; i < 12; i++) rmSync(join(path, `f${i}.txt`));
  g(path, 'add', '-A'); g(path, '-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '-m', 'bad save');
  const branch = wt.branch('R-7', 'T-7');
  await wt.close('R-7', { ticket: 'T-7' });
  const again = await wt.open('R-7b', 'T-7');
  const head = g(again, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n');
  assert.ok(head.includes('f0.txt') && head.includes('work.txt'));
  assert.match(g(again, 'log', '-1', '--format=%s'), /real work/);
  assert.match(wt.resumed('R-7b').dropped[0].why, /only deleted 12 of 15 files/);
  assert.equal(g(repo, 'rev-parse', branch).trim(), g(again, 'rev-parse', 'HEAD').trim());
});

test('the kept folders of tickets that are over are removed in one pass; a ticket that can still start keeps its folder', async () => {
  const { root, wt } = repoWith();
  for (const t of ['T-DONE', 'T-LIVE', 'T-GONE']) mkdirSync(join(root, 'kept', t, 'R-1'), { recursive: true });
  const over = id => id !== 'T-LIVE';
  assert.deepEqual(wt.dropEndedKept(over).sort(), ['T-DONE', 'T-GONE']);
  assert.equal(existsSync(join(root, 'kept', 'T-DONE')), false);
  assert.equal(existsSync(join(root, 'kept', 'T-LIVE', 'R-1')), true);
});

test('the controller sweep asks the agent to remove kept folders of done, cancelled and gone tickets only', async () => {
  const db = open(':memory:');
  const asked = [];
  const agent = { run: async () => ({ status: 'done', result: 'x' }), finish: async () => null, sweepKept: ({ over }) => { for (const id of ['T-D', 'T-R', 'T-X']) asked.push([id, over(id)]); } };
  db.upsertTicket({ id: 'T-D', source: 'test', job: 'build', outcome: 'a' }); db.setIntent('T-D', 'closed');
  db.upsertTicket({ id: 'T-R', source: 'test', job: 'build', outcome: 'a' });
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] } }, adapters: { agent } });
  await c.tick(); await c.settle();
  assert.deepEqual(asked.slice(0, 3), [['T-D', true], ['T-R', false], ['T-X', true]]);
});
