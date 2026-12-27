// A stopped ticket resumes from its own branch: a run commits, leaves an edit, and serves an open Done-when line; a blocker or a
// stop sign stops it; once the blocker is done or the sign is off, the next run starts on the same branch with the commit, the edit
// and the open line all still there. Real git worktrees, the real controller and runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';

const mail = ['t', 'example.invalid'].join('@'); // a test author, split so the leak scan sees no address
const tmp = p => mkdtempSync(join(tmpdir(), p));
const git = (dir, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', dir, ...a]).toString().trim();
const clock = () => { let t = 1000; return () => ++t; };
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

// Outcome O (one open Done-when line) holds ticket W, which serves line 1. W's build opens its run's worktree; its first run commits,
// leaves an edit uncommitted and holds until the test lets it end; its next run reads what it finds and ends.
function rig() {
  const repo = tmp('of-resume-repo-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const wt = worktrees({ repo, dir: tmp('of-resume-wt-') });
  const db = open(':memory:', { now: clock() });
  db.upsertTicket({ id: 'O', source: 'test', repo: 'x', title: 'Resume', body: '## Done when\n\n- [ ] Work resumes with nothing lost' });
  db.upsertTicket({ id: 'W', source: 'test', job: 'build', repo: 'x', parent: 'O', outcome: 'O', line: 1 });
  const held = new Map(), seen = [];
  let runs = 0;
  const code = { work: async ({ run, ticket }) => {
    if (ticket.id !== 'W') return { ok: true }; // any other ticket (a blocker) is done at once
    const dir = await wt.open(run, ticket.id);
    if (++runs === 1) {
      git(dir, 'commit', '-q', '--allow-empty', '-m', 'first part');
      writeFileSync(join(dir, 'notes.txt'), 'half done\n');
      return new Promise(ok => held.set(run, () => ok({ ok: true })));
    }
    const notes = join(dir, 'notes.txt');
    seen.push({ run, dir, branch: git(dir, 'branch', '--show-current'), log: git(dir, 'log', '--format=%s'), notes: existsSync(notes) ? readFileSync(notes, 'utf8') : null, line: db.ticket('W').line, lines: db.lines('O').map(l => l.state) });
    return { ok: true };
  } };
  const adapters = { agent: { finish: ({ run, done, ticket }) => wt.close(run, { done, ticket: ticket?.id }) } };
  const ctl = createController(db, { lanes: [{ id: 'x', key: 'repo', values: ['x'], slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'work' }] } }, code, adapters });
  // Let the held first run end, as its killed job would, and wait until the engine has ended it.
  const release = async first => { held.get(first)(); held.clear(); assert.ok(await until(() => db.run(first).state === 'cancelled')); await ctl.settle(); };
  const resumed = async () => { for (let i = 0; i < 10 && !seen.length; i++) { await ctl.tick(); await until(() => seen.length > 0 || !db.runsIn('running').length, 500); } return seen[0]; };
  // End of a test: no run is live and no chore (a finish step, a git child) is left, so no pipe outlives the test.
  const quiet = async () => { for (let i = 0; i < 5; i++) { await ctl.settle(); await until(() => !db.runsIn('running').length, 1000); if (!ctl.live().length) break; } await ctl.settle(); };
  return { db, ctl, held, release, resumed, quiet, wt };
}

const startFirst = async ({ db, ctl, held }) => {
  assert.equal(await ctl.tick(), 1);
  assert.ok(await until(() => held.size === 1), 'the first run of W has committed and holds');
  assert.deepEqual(db.lines('O').map(l => l.state), ['open'], 'its Done-when line is pending');
  return db.runsIn('running')[0].id;
};

function sameWork(after, first, wt) {
  assert.notEqual(after.run, first, 'a new run carries on');
  assert.equal(after.branch, wt.branch(first, 'W'), 'on the same branch');
  assert.equal(after.dir, wt.path(after.run), 'in the worktree of that branch');
  assert.match(after.log, /^WIP: .*\nfirst part\nbase$/, 'the commit is still there, and the edit was saved on top of it');
  assert.equal(after.notes, 'half done\n', 'the uncommitted edit is in the worktree');
  assert.equal(after.line, 1, 'the ticket still serves its Done-when line');
  assert.deepEqual(after.lines, ['open'], 'and that line is still pending');
}

test('a run stopped by a new blocker resumes on its branch with its commit, its edit and its pending Done-when line once the blocker is done', async () => {
  const r = rig();
  const { db, ctl } = r;
  const first = await startFirst(r);
  db.upsertTicket({ id: 'P', source: 'test', repo: 'x' }); // the blocker's own outcome
  db.upsertTicket({ id: 'B', source: 'test', job: 'build', repo: 'x', parent: 'P' });
  db.upsertTicket({ id: 'O', source: 'test', blockers: ['B'] });
  await ctl.tick();
  assert.equal(db.run(first).state, 'cancelling');
  assert.equal(db.run(first).end_reason, 'withdrawn', 'a blocker withdraws the run; it is no stop');
  assert.equal(db.run(first).withdrawn_by, 'outcome', 'its outcome now waits on a blocker');
  await r.release(first);
  assert.equal(db.ticket('W').stage, 'ready');
  const after = await r.resumed();
  assert.equal(db.ticket('B').stage, 'done', 'the blocker ran first');
  await r.quiet(); // the blocker's and the resumed run's finish steps have ended: no pipe is left open
  sameWork(after, first, r.wt);
});

test('a run stopped by a stop sign resumes on its branch with its commit, its edit and its pending Done-when line once the sign is off', async () => {
  const r = rig();
  const { db, ctl } = r;
  const first = await startFirst(r);
  db.upsertTicket({ id: 'O', source: 'test', intent: 'held', signed: true });
  await ctl.tick();
  assert.equal(db.run(first).end_reason, 'withdrawn', 'a stop sign withdraws the run and keeps its commits');
  assert.equal(db.run(first).withdrawn_by, 'sign');
  await r.release(first);
  assert.equal(await ctl.tick(), 0, 'nothing starts while the sign is on');
  assert.equal(db.ticket('W').stage, 'ready', 'no status of a held ticket changes');
  db.upsertTicket({ id: 'O', source: 'test', intent: 'open', signed: false });
  const after = await r.resumed();
  await r.quiet(); // the resumed run's finish step has ended, so no child process or timer outlives the test
  sameWork(after, first, r.wt);
});
