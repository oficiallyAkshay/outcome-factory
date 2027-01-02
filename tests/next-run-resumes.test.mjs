// The next run starts from the saved work (adapters/agent/resume.mjs, adapters/agent/worktree.mjs open): the branch of the remote and the
// local one, the kept files, the handover, the `resumed:` entry, the daily test stop and `stops --cold`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { recordFault } from '../src/fault-record.mjs';
import { filed } from './fixtures/filed.mjs';
import { exec } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { resumeStart, handoverWhole, HANDOVER_PARTS, newestSaved } from '../adapters/agent/resume.mjs';
import { selfTest } from '../src/stops-unsaved.mjs';
import { coldCount, stopsTable } from '../src/stops-cold.mjs';

const g = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=none', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });

function rig(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'of-resume-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), other = join(root, 'other');
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, '.gitignore'), 'local.env\n');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'start'); g(repo, 'push', '-q', 'origin', 'HEAD:main');
  g(root, 'clone', '-q', origin, other);
  const wt = worktrees({ repo, dir: join(root, 'wt'), ...extra });
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: '## Done when\n- It works\n' });
  filed(db, 'T-1');
  return { root, origin, repo, other, wt, db };
}
// The stop of a run: its edits saved through the real save, the worktree removed, and the saved entry the controller writes.
async function stop({ wt, db }, run, files) {
  const path = await wt.open(run, 'T-1');
  for (const [f, text] of Object.entries(files)) { mkdirSync(join(path, f, '..'), { recursive: true }); writeFileSync(join(path, f), text); }
  const saved = await wt.close(run, { ticket: 'T-1' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: `saved:${run}:1`, body: { run, cause: 'withdrawn:order', head: saved.head, files: saved.files, leftOut: saved.leftOut, kept: saved.kept, commits: saved.commits, machine: 'here', minutes: 3, tokens: 10, whole: saved.whole } });
  return saved;
}
const moveMain = (r, file, text) => { writeFileSync(join(r.other, file), text); g(r.other, 'add', '.'); g(r.other, 'commit', '-q', '-m', `main ${file}`); g(r.other, 'push', '-q', 'origin', 'HEAD:main'); };
const ticket = { id: 'T-1', title: 'Goal' };

test('a stopped run starts again at its saved commit with main taken in, its kept file back and a handover with five parts', async () => {
  const r = rig();
  const saved = await stop(r, 'R-1', { 'work.txt': 'edit\n', '.proof/progress.md': 'half\n', 'local.env': 'X=1\n' });
  moveMain(r, 'main.txt', 'moved\n');
  r.db.kv('lastmsg:R-1', 'I am halfway through work.txt');
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, instructions: ['use the short name'], last: r.db.kv('lastmsg:R-1') });
  const info = r.wt.resumed('R-2');
  assert.ok(await r.wt.ancestor('R-2', saved.head, info.head), 'the start head descends from the saved commit');
  assert.equal(readFileSync(join(got.path, 'work.txt'), 'utf8'), 'edit\n');
  assert.equal(readFileSync(join(got.path, 'main.txt'), 'utf8'), 'moved\n', 'main is merged in');
  assert.equal(readFileSync(join(got.path, '.proof/progress.md'), 'utf8'), 'half\n');
  assert.equal(readFileSync(join(got.path, 'local.env'), 'utf8'), 'X=1\n');
  assert.equal(g(got.path, 'status', '--porcelain').includes('local.env'), false, 'the kept files are not committed');
  assert.ok(handoverWhole(got.handover));
  for (const n of HANDOVER_PARTS) assert.ok(got.handover.includes(n), n);
  assert.match(got.handover, /halfway through work\.txt/);
  assert.match(got.handover, /do not redo/);
  assert.match(got.handover, /use the short name/);
  const [e] = r.db.entries('T-1', 'resumed');
  assert.equal(e.key, 'resumed:R-2:1');
  assert.deepEqual([e.body.saved, e.body.how, e.body.holds, e.body.start], ['saved:R-1:1', 'handover', true, info.head]);
  // The same start again writes nothing twice and gives no second handover.
  const again = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.equal(again.handover, null);
  assert.equal(r.db.entries('T-1', 'resumed').length, 1);
});

test('a conflict between the saved work and main leaves the branch at the saved work and names the files', async () => {
  const r = rig();
  const saved = await stop(r, 'R-1', { 'a.txt': 'mine\n' });
  moveMain(r, 'a.txt', 'theirs\n');
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.equal(g(got.path, 'rev-parse', 'HEAD').trim(), saved.head);
  assert.equal(readFileSync(join(got.path, 'a.txt'), 'utf8'), 'mine\n');
  assert.deepEqual(r.wt.resumed('R-2').conflicts, ['a.txt']);
  assert.match(got.handover, /conflicted and was undone[^\n]*a\.txt/);
});

test('a commit only on the remote ticket branch is in the worktree of the next run', async () => {
  const r = rig();
  g(r.other, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  writeFileSync(join(r.other, 'far.txt'), 'from another machine\n');
  g(r.other, 'add', '.'); g(r.other, 'commit', '-q', '-m', 'far work'); g(r.other, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const path = await r.wt.open('R-1', 'T-1');
  assert.equal(readFileSync(join(path, 'far.txt'), 'utf8'), 'from another machine\n');
});

test('both sides hold work: the side with the newest saved commit goes on and the other is kept under refs/parted', async () => {
  const r = rig();
  const saved = await stop(r, 'R-1', { 'mine.txt': 'mine\n' });
  g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2'); // the save pushed its branch; the remote's own side is work from another machine
  g(r.other, 'checkout', '-q', '-b', 'of/b-cd4a8a25abc2');
  writeFileSync(join(r.other, 'theirs.txt'), 'theirs\n');
  g(r.other, 'add', '.'); g(r.other, 'commit', '-q', '-m', 'other work'); g(r.other, 'push', '-q', 'origin', 'of/b-cd4a8a25abc2');
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.ok(existsSync(join(got.path, 'mine.txt')) && !existsSync(join(got.path, 'theirs.txt')));
  assert.equal(r.wt.resumed('R-2').parted.length, 1);
  assert.ok(g(r.repo, 'for-each-ref', 'refs/parted/').includes('refs/parted/of/b-cd4a8a25abc2/'));
  assert.ok(await r.wt.ancestor('R-2', saved.head, 'HEAD'));
  assert.match(got.handover, /refs\/parted/);
});

test('a remote that cannot be read makes the step wait and builds no worktree from main', async () => {
  const r = rig({ run: async (cmd, args, o) => { if (args.includes('ls-remote')) throw Object.assign(new Error('timed out'), { timedOut: true }); return exec(cmd, args, o); } });
  await assert.rejects(() => r.wt.open('R-1', 'T-1'), e => e.kind === 'transient');
  assert.equal(existsSync(r.wt.path('R-1')), false);
});

test('a saved commit that is on neither side is recorded with its own cause code and one alarm, and the run goes on', async () => {
  const r = rig();
  await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'update-ref', '-d', 'refs/remotes/origin/of/b-cd4a8a25abc2'); // the stale tracking ref would still hold the commit
  g(r.repo, 'reflog', 'expire', '--expire=now', '--all'); g(r.repo, 'gc', '-q', '--prune=now'); g(r.origin, 'reflog', 'expire', '--expire=now', '--all'); g(r.origin, 'gc', '-q', '--prune=now'); // the remote holds no copy either
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, recordFault });
  assert.ok(existsSync(got.path), 'the run starts');
  assert.equal(r.db.keyed('fault:R-2:').filter(e => e.kind === 'fault')[0]?.body.code, 'saved-commit-missing');
  const alarm = r.db.alarms().find(a => a.key.startsWith('saved:missing:'));
  assert.ok(alarm?.text.includes(newestSaved(r.db, 'T-1').lost));
});

test('a saved commit that sits on the remote with no branch is fetched by its id, so the run goes on from it and nothing is raised', async () => {
  const r = rig();
  g(r.origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const saved = await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'update-ref', '-d', 'refs/remotes/origin/of/b-cd4a8a25abc2');
  g(r.repo, 'reflog', 'expire', '--expire=now', '--all'); g(r.repo, 'gc', '-q', '--prune=now');
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, recordFault });
  assert.equal(readFileSync(join(got.path, 'work.txt'), 'utf8'), 'edit\n', 'the saved work is back');
  assert.ok(saved.head);
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false);
  assert.equal(r.db.keyed('fault:R-2:').some(e => e.body?.code === 'saved-commit-missing'), false);
});

test('a lost saved commit is settled once: the entry is marked, a later start raises nothing and a fresh alarm is not needed', async () => {
  const r = rig();
  await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'update-ref', '-d', 'refs/remotes/origin/of/b-cd4a8a25abc2');
  g(r.repo, 'reflog', 'expire', '--expire=now', '--all'); g(r.repo, 'gc', '-q', '--prune=now'); g(r.origin, 'reflog', 'expire', '--expire=now', '--all'); g(r.origin, 'gc', '-q', '--prune=now'); // the remote holds no copy either
  const lost = newestSaved(r.db, 'T-1').head;
  await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, recordFault });
  assert.equal(newestSaved(r.db, 'T-1').head, null, 'the dead head is taken off the entry');
  assert.equal(newestSaved(r.db, 'T-1').lost, lost, 'and the entry names what was lost');
  for (const a of r.db.alarms().filter(a => a.key.startsWith('saved:missing:'))) r.db.clearAlarm(a.key);
  await resumeStart({ db: r.db, wt: r.wt, run: 'R-3', ticket, recordFault });
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false, 'the same loss never raises again');
  assert.equal(r.db.keyed('fault:R-3:').some(e => e.body?.code === 'saved-commit-missing'), false);
});

test('a lost newest saved commit falls back to an older saved entry that is reachable, and the alarm clears', async () => {
  const r = rig();
  const main = g(r.repo, 'rev-parse', 'origin/main').trim();
  r.db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-0:1', body: { run: 'R-0', cause: 'withdrawn:order', head: main, files: [], commits: [main] } });
  await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'branch', '-D', 'of/b-cd4a8a25abc2');
  g(r.repo, 'update-ref', '-d', 'refs/remotes/origin/of/b-cd4a8a25abc2'); // the stale tracking ref would still hold the commit
  g(r.repo, 'reflog', 'expire', '--expire=now', '--all'); g(r.repo, 'gc', '-q', '--prune=now'); g(r.origin, 'reflog', 'expire', '--expire=now', '--all'); g(r.origin, 'gc', '-q', '--prune=now'); // the remote holds no copy either
  r.db.alarm({ key: 'saved:missing:saved:R-1:1', ticket: 'T-1', text: 'lost' });
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.ok(existsSync(got.path));
  assert.equal(r.db.entries('T-1', 'resumed')[0].body.saved, 'saved:R-0:1');
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false);
});

test('a saved entry with no files and no commits resumes with nothing to carry; a branch already in main starts from main', async () => {
  const r = rig();
  await stop(r, 'R-1', {});
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.ok(handoverWhole(got.handover));
  assert.equal(r.db.entries('T-1', 'resumed')[0].body.holds, true);
  assert.match(got.handover, /files none/);
});

test('the test stop starts again through the resume path; a path that drops a kept file fails it and raises --cold', async () => {
  const db = open(':memory:');
  await selfTest(db);
  assert.equal(coldCount(db, 24), 0);
  assert.equal(db.alarms().some(a => a.key === 'engine:stops-selftest'), false);
  await selfTest(db, { resumeCopy: () => {} });
  assert.equal(coldCount(db, 24), 1);
  assert.ok(db.alarms().some(a => a.key === 'engine:stops-selftest' && /did not bring it back whole/.test(a.text)));
});

test('--cold counts a saved entry whose next start was not resumed whole, and the table counts how each stop went', async () => {
  const db = open(':memory:');
  await selfTest(db);
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'x' });
  const save = (key, run) => db.addEntry({ ticket: 'T-1', kind: 'saved', key, body: { run, cause: 'heat', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', minutes: 60, tokens: 5, whole: true } });
  save('saved:R-1:1', 'R-1'); save('saved:R-2:1', 'R-2'); save('saved:R-3:1', 'R-3');
  assert.equal(coldCount(db, 24), 0, 'no ticket start yet: nothing is cold');
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-4:1', body: { run: 'R-4', saved: 'saved:R-1:1', start: null, handover: HANDOVER_PARTS.map((n, i) => `${i + 1}. ${n}: none`).join('\n'), how: 'handover', holds: true } });
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-4:2', body: { run: 'R-4', saved: 'saved:R-2:1', start: null, handover: 'no parts', how: 'handover', holds: true } });
  assert.equal(coldCount(db, 24), 1, 'a handover that lacks its parts is cold');
  const table = stopsTable(db, 24);
  assert.match(table, /heat\s+3\s+3\.0\s+15/);
  assert.match(table, /resumed by handover: 1/);
  assert.match(table, /not resumed: 2/);
});

test('--cold --list names each cold start, whether its entry predates the fix, and what is missing', async () => {
  const { coldRows, coldList, FIX_MERGED_AT } = await import('../src/stops-cold.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'x' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:1', body: { run: 'R-1', cause: 'heat', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', whole: true } });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-2:1', body: { run: 'R-2', cause: 'heat', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', whole: true } });
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-4:1', body: { run: 'R-4', saved: 'saved:R-2:1', start: null, handover: 'no parts', how: 'handover', holds: true } });
  db.raw.prepare('INSERT INTO runs (id, ticket, job, state, started) VALUES (?,?,?,?,?)').run('R-3', 'T-1', 'review', 'running', db.now() + 1000);
  db.raw.prepare('INSERT INTO steps (id, run, state, at) VALUES (?, ?, ?, ?)').run('S-3', 'R-3', 'done', db.now());
  const rows = coldList(db, 24);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => r.missing).sort(), ['handover part missing', 'no resumed record']);
  assert.ok(rows.every(r => r.ticket === 'T-1' && r.predatesFix === (r.at < FIX_MERGED_AT)));
  assert.equal(coldRows(db, 24).length, 2);
  assert.match(coldRows(db, 24)[0], /^T-1  \d{1,2}:\d{2} [AP]M on \d{1,2} [A-Z][a-z]{2}(?: \d{4})?  (before|after) the fix  /);
});

test('--cold --list labels a row by the fix that covers its missing part', async () => {
  const { coldList, COLD_FIXES } = await import('../src/stops-cold.mjs');
  const fix = n => COLD_FIXES.find(f => f.pr === n);
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'x' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:1', body: { run: 'R-1', cause: 'heat', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', whole: true } });
  const whole = HANDOVER_PARTS.map((n, i) => `${i + 1}. ${n}: none`).join('\n');
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-2:1', body: { run: 'R-2', saved: 'saved:R-1:1', start: null, handover: whole, how: 'handover', holds: false } });
  db.raw.prepare('UPDATE entries SET at=? WHERE key=?').run(fix(1065).at + 1000, 'saved:R-1:1');
  db.now = () => fix(1710).at + 3600000;
  const [row] = coldList(db, 24 * 30);
  assert.equal(row.missing, 'saved work not held, no reason');
  assert.equal(row.fix, 1710);
  assert.equal(row.predatesFix, true, 'saved after pull request 1065 but before 1710, which covers this part');
  db.raw.prepare('UPDATE entries SET at=? WHERE key=?').run(fix(1710).at + 1, 'saved:R-1:1');
  assert.equal(coldList(db, 24 * 30)[0].predatesFix, false);
});

test('a newest saved commit that is gone falls back to an older saved entry, and the missing alarm clears', async () => {
  const r = rig();
  const saved = await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  r.db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-2:1', body: { run: 'R-2', head: 'f'.repeat(40), files: [], commits: ['f'.repeat(40)], whole: true } });
  r.db.alarm({ key: 'saved:missing:saved:R-2:1', ticket: 'T-1', text: 'old' });
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-3', ticket });
  assert.ok(await r.wt.ancestor('R-3', saved.head, 'HEAD'));
  assert.equal(readFileSync(join(got.path, 'work.txt'), 'utf8'), 'edit\n');
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false);
});

test('a save with no commit of its own holds whatever its head; a save that holds nothing whole gives its reason and is not cold', async () => {
  const { coldList, savedStarts } = await import('../src/stops-cold.mjs');
  const r = rig();
  await stop(r, 'R-1', {});
  r.db.rewriteEntry('saved:R-1:1', { ...r.db.entries('T-1', 'saved')[0].body, head: 'f'.repeat(40) });
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket });
  assert.equal(got.entry.body.holds, true, 'a head with no commit behind it is only a base');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'x' });
  const whole = HANDOVER_PARTS.map((n, i) => `${i + 1}. ${n}: none`).join('\n');
  const save = k => db.addEntry({ ticket: 'T-1', kind: 'saved', key: k, body: { run: k, cause: 'heat', head: 'a', files: [], leftOut: [], kept: null, commits: ['c'], machine: 'm', whole: true } });
  save('saved:R-1:1'); save('saved:R-2:1');
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-3:1', body: { run: 'R-3', saved: 'saved:R-1:1', start: null, handover: whole, how: 'handover', holds: false, heldNot: 'kept files could not be put back: a' } });
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-3:2', body: { run: 'R-3', saved: 'saved:R-2:1', start: null, handover: whole, how: 'handover', holds: false } });
  assert.deepEqual(savedStarts(db, 24).map(s => s.how), ['handover', 'cold']);
  assert.deepEqual(coldList(db, 24).map(x => x.missing), ['saved work not held, no reason']);
});

test('a proof run is no start, and a session the same run began after the stop is no cut session of it', async () => {
  const { savedStarts } = await import('../src/stops-cold.mjs');
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', job: 'review', intent: 'open', title: 'Goal', body: 'x' });
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:T-1#proof-1:1', body: { run: 'T-1#proof-1', cause: 'engine-killed', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', whole: true } });
  db.raw.prepare('INSERT INTO runs (id, ticket, job, state, started) VALUES (?,?,?,?,?)').run('T-1#proof-2', 'T-1', 'review', 'running', db.now() + 1000);
  db.raw.prepare('INSERT INTO steps (id, run, state, at) VALUES (?, ?, ?, ?)').run('S-1', 'T-1#proof-2', 'done', db.now());
  assert.equal(savedStarts(db, 24)[0].how, 'pending', 'a proof check carries no work, so a later proof run is no start');
  const whole = HANDOVER_PARTS.map((n, i) => `${i + 1}. ${n}: none`).join('\n');
  db.addEntry({ ticket: 'T-1', kind: 'saved', key: 'saved:R-1:1', body: { run: 'R-1', cause: 'moot-wait', head: null, files: [], leftOut: [], kept: null, commits: [], machine: 'm', whole: true } });
  db.addEntry({ ticket: 'T-1', kind: 'resumed', key: 'resumed:R-1:1', body: { run: 'R-1', saved: 'saved:R-1:1', start: null, handover: whole, how: 'handover', holds: true } });
  db.addEntry({ ticket: 'T-1', kind: 'session', key: 'session:R-1:land:1', body: { run: 'R-1', step: 'land', sessionId: 's1', machine: 'm' } });
  db.raw.prepare("UPDATE entries SET at=at+5000 WHERE kind='session'").run(); // begun after the stop, by the start of the same run
  assert.equal(savedStarts(db, 24).find(s => s.key === 'saved:R-1:1').how, 'handover');
});

// The branch is gone from both sides (a merged pull request deletes it), but the commit still lies in the repository: it is no lost work.
const dropBranches = r => { g(r.origin, 'branch', '-D', 'of/b-cd4a8a25abc2'); g(r.repo, 'branch', '-D', 'of/b-cd4a8a25abc2'); };

test('a saved commit still in the repository on no branch comes back as the branch and raises no alarm', async () => {
  const r = rig();
  const saved = await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  dropBranches(r);
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, recordFault });
  assert.equal(readFileSync(join(got.path, 'work.txt'), 'utf8'), 'edit\n', 'the saved work is back');
  assert.ok(await r.wt.ancestor('R-2', saved.head, 'HEAD'));
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false);
  assert.equal(r.db.keyed('fault:R-2:').some(e => e.body?.code === 'saved-commit-missing'), false);
});

test('a saved commit whose change main already holds is landed work, not lost work', async () => {
  const r = rig();
  await stop(r, 'R-1', { 'work.txt': 'edit\n' });
  moveMain(r, 'work.txt', 'edit\n'); // the pull request merged as one other commit
  dropBranches(r);
  const got = await resumeStart({ db: r.db, wt: r.wt, run: 'R-2', ticket, recordFault });
  assert.ok(existsSync(got.path));
  assert.equal(r.db.alarms().some(a => a.key.startsWith('saved:missing:')), false);
});
