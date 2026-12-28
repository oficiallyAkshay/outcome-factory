// Remote slots (adapters.agent.remoteSlots): a run placed on another machine sends its agent steps through one plugged-in command,
// and its work comes back over the ticket branch. A job that was not taken, a stop and a dead job process lose no work.
// Part 3 of 3, split so the three run side by side: stops at the limit, saved edits, tries, needs and questions. The rest: tests/remote-slots-*.test.mjs; what they share: tests/fixtures/remote-slots.mjs.
import { isPrPace, WRITE_PACE_WORDS } from '../src/error-kind.mjs';
import { test, before, after } from 'node:test';
import { diagnose } from '../src/diagnose.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { needRow, recordNeed } from '../src/needs.mjs';
import { placeRun, cellView, longestAgentMs, seats } from '../src/place.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { remoteOf, remoteNote, homeNote, commitNote, needsNote, jobMinutes, SAVE_EDITS, UNFINISHED_MARK, dropUnfinished, PLACE, DOWN, FAILS, FAILS_IN_ROW, STAYWHY, jobRepos } from '../adapters/agent/remote.mjs';
import { farFailed, OUT } from '../adapters/agent/cells.mjs';
import { CELL } from '../src/burst.mjs';
import { otherBranchPush } from '../cell/client.mjs';
import { seenFaults } from '../src/seen-build.mjs';
import { explainer } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';
import { readBrowser } from '../src/browser-field.mjs';
import { tmp, sh, until, world, agentRig, sheetsFor, say } from './fixtures/remote-slots.mjs';

// The fixture's repositories are throwaway ones in a temp folder. A push hook the machine sets for real work (it refuses every
// branch but the one a job owns) must not judge them: git there reads no hooks folder but an empty one, and nothing else changes.
noHooks({ before, after });

test('a branch that does not come back is a transfer fault: the step waits, asks nothing, and the next try brings the pictures without a new job', async () => {
  const w = world(), rig = agentRig(w, 'shots');
  try {
    rig.cut.downFrom = 1; // the first fetch is the one after the step
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.transfer, true);
    assert.equal(e.blocked, undefined, 'no question for the owner');
    assert.equal(e.question, undefined);
    rig.cut.downFrom = Infinity;
    const out = await rig.go();
    assert.equal(out.status, 'done');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the job ran once: its answer was kept');
    assert.deepEqual(seenFaults(rig.db, rig.agent.dir({ run: 'T-1#1' }), out, false).lacks, []);
    assert.equal(sh(w.origin, 'ls-tree', '-r', '--name-only', out.branch).split('\n').filter(f => /\.png$/.test(f)).length, 0, 'the pictures commit left the branch');
  } finally { rig.done(); }
});

test('a turn of the write limiter while the work comes back keeps its own words and time, so it holds no other run', async () => {
  const w = world(), rig = agentRig(w, 'shots');
  try {
    rig.cut.downFrom = 1;
    rig.cut.error = Object.assign(new Error(`${WRITE_PACE_WORDS}: the next try is at 19:43 UTC.`), { retryAt: 7 });
    const e = await rig.go().catch(x => x);
    assert.ok(isPrPace(e), e.message);
    assert.equal(e.retryAt, 7, 'the time the limiter gave');
    rig.cut.downFrom = Infinity;
    assert.equal((await rig.go()).status, 'done');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the job ran once: its answer was kept');
  } finally { rig.done(); }
});

// The runner refuses a brief that names a push to any branch but the ticket's (0.69.4 named a second pictures branch: every job refused).
test('the full brief of a repository step passes the job runner\'s own check, and a run with no repository is told to push nothing', () => {
  const branch = 'of/b-cd4a8a25abc2', note = remoteNote(branch);
  for (const text of [note, remoteNote(branch, 60, needsNote(null, 'cells')), `${note}${commitNote(branch)}`]) assert.equal(otherBranchPush(text, branch), null);
  assert.ok([...note.matchAll(/git push origin HEAD:(\S+?)`/g)].length >= 2, 'the work and the pictures both go to the ticket branch');
  assert.equal(otherBranchPush(homeNote(), 'main'), null);
  assert.doesNotMatch(homeNote(), /git push/);
  assert.match(homeNote(), /needs a screenshot/);
  // The check itself catches what 0.69.4 sent.
  assert.match(otherBranchPush(`push them with \`git push -q -f origin "$(git commit-tree x)":refs/heads/pictures/${branch}\``, branch), /but this job may push only to/);
  assert.match(otherBranchPush(note, 'of/other'), /push to branch of\/b-cd4a8a25abc2, but this job may push only to of\/other/, 'the pushes of the note are read');
});

test('a brief the job runner refuses: the step runs here at once, the same remote try is not made again, and the ticket is not held', async () => {
  const w = world(), rig = agentRig(w, 'ok', undefined, 'Publish the page: run `git push origin HEAD:gh-pages`.');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true);
    assert.equal(e.retryAt, rig.now(), 'no wait');
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null);
    assert.equal(rig.db.kv(DOWN), null, 'the other machine is fine: other runs still go there');
    assert.match(rig.db.kv('stayswhy:T-1#1'), /^its job was refused: .*may push only to/);
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude']);
    assert.equal(w.said().filter(l => /^(run|refused) /.test(l)).length, 1, 'one try there');
    assert.equal(placeRun(rig.db, rig.db.ticket('T-1'), { remote: remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), total: 3 }), 'remote', 'its next run may go there');
  } finally { rig.done(); }
});

test('an old hold that keeps a ticket here ends with its ticket: done, cancelled or gone drops it, an open or failed ticket keeps it', () => {
  let t = 1000;
  const db = open(':memory:', { now: () => ++t });
  try {
    const remote = remoteOf({ cmd: ['x'], slots: 1, repos: ['r'] }), T = (id, intent = 'open') => ({ id, source: 'test', job: 'build', repo: 'r', title: id, intent });
    for (const [id, intent] of [['T-open'], ['T-done', 'closed'], ['T-off', 'cancelled'], ['T-failed']]) { db.upsertTicket(T(id, intent)); recordNeed(db, id, ['signed-in-browser'], { why: 'it needs the sign-in' }); }
    assert.ok(db.startRun({ id: 'T-failed#1', ticket: 'T-failed', job: 'build', lane: 'x', owner: 'me' })); // a failed run stops its ticket: it may be tried again, so its mark stays
    db.moveRun('T-failed#1', ['running'], 'failed');
    recordNeed(db, 'T-gone', ['signed-in-browser'], { why: 'it needs the sign-in' }); // no such ticket
    assert.deepEqual([db.ticket('T-done').stage, db.ticket('T-off').stage, db.ticket('T-failed').stage], ['done', 'stopped', 'stopped']);
    assert.equal(placeRun(db, db.ticket('T-open'), { remote, total: 3 }), 'local', 'an open ticket stays here');
    // Closed, then opened again: its mark went with the close, so its next run is tried on the other machine.
    db.upsertTicket(T('T-open', 'closed'));
    cellView(db, { remote, total: 3 });
    db.upsertTicket(T('T-open'));
    assert.equal(placeRun(db, db.ticket('T-open'), { remote, total: 3 }), 'remote');
  } finally { db.close(); }
});

test('a job that fails there is a fault that waits, and the place is kept', async () => {
  const w = world(), rig = agentRig(w, 'fail');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'the fault of that job, not of this machine');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
    assert.equal(rig.db.kv(DOWN), null, 'one failed job holds no placement');
  } finally { rig.done(); }
});

test('jobs that fail there in a row with the same words: new runs stop going there and still start here, and a job that works ends the row', async () => {
  const w = world(), rig = agentRig(w, 'fail');
  const other = { id: 'T-2', repo: 'r' }, at = { remote: remoteOf({ cmd: w.cmd, slots: 2, repos: ['r'] }), total: 4 };
  try {
    for (let i = 1; i < FAILS_IN_ROW; i++) await rig.go().catch(x => x);
    assert.equal(rig.db.kv(DOWN), null);
    assert.equal(placeRun(rig.db, other, at), 'remote', 'under the count a new run still goes there');
    // A job that works ends the row: the count starts again.
    process.env.FAKE_MODE = 'ok';
    assert.equal((await rig.go()).status, 'done');
    process.env.FAKE_MODE = 'fail';
    for (let i = 1; i < FAILS_IN_ROW; i++) await rig.go().catch(x => x);
    assert.equal(rig.db.kv(DOWN), null, 'the earlier failures no longer count');
    const e = await rig.go().catch(x => x);
    assert.equal(e.remote, true);
    assert.equal(Number(rig.db.kv(DOWN)), rig.now() + 300_000);
    assert.equal(placeRun(rig.db, other, at), 'local', 'a new run starts here, not there');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the failed run keeps its place for its next try');
  } finally { rig.done(); }
});

test('failures there with different words, or of a refused push, are no row: placements go on', () => {
  const db = open(':memory:', { now: () => 1e12 });
  const fault = (words, more = {}) => Object.assign(new Error(`the job on the other machine failed (exit 1): ${words}`), { kind: 'transient', remote: true, ...more });
  for (const words of ['the model call failed', 'no room on the disk', 'the model call failed']) farFailed(db, 'T-1#1', fault(words), 300, 'of/b-cd4a8a25abc2');
  assert.equal(db.kv(DOWN), null, 'different words in between');
  for (let i = 0; i < FAILS_IN_ROW + 1; i++) farFailed(db, 'T-1#1', fault('failed to push some refs', { pushRefused: true }), 300, 'of/b-cd4a8a25abc2');
  assert.equal(db.kv(DOWN), null, 'a refused push is its branch\'s fault');
  // The same words from jobs of different tickets are equal: the branch and the numbers in them are not compared.
  farFailed(db, 'T-1#1', fault('the model call failed'), 300, 'of/b-cd4a8a25abc2');
  for (let i = 2; i <= FAILS_IN_ROW; i++) farFailed(db, `T-${i}#1`, fault(`job ${i}00${i} on of/T-${i}: the model call failed`), 300, `of/T-${i}`);
  assert.equal(db.kv(DOWN), null, 'the first of these had other words');
  farFailed(db, 'T-9#1', fault('job 9009 on of/b-f5d132d4bb1d: the model call failed'), 300, 'of/b-f5d132d4bb1d');
  assert.equal(Number(db.kv(DOWN)), 1e12 + 300_000);
  assert.match(cellView(db, { remote: remoteOf({ cmd: ['job'], slots: 1, repos: ['r'] }), total: 2 }).remoteDownReason, /^the job on the other machine failed .*the model call failed \(3 jobs in a row failed there with the same words\)$/);
  assert.equal(JSON.parse(db.kv(OUT)).since, 1e12, 'the hold starts the count of time out');
});

// A copy engine whose job runner pointed at a closed address (2026-12-22): every job ended with no answer (exit 5), and the card
// read "8 jobs in a row failed there with the same words: the job on the other machine failed (exit 5): [runner] settled: no answ",
// the engine's own words in all of its 120 characters, and the alarm said "for 1 minutes".
test('a row of failures there: the card and the alarm begin with what the job runner said', () => {
  let now = 1e12;
  const db = open(':memory:', { now: () => now });
  const said = '[runner] settled: no answer from the job service after the request left (TypeError); the job may be running there';
  const fault = () => Object.assign(new Error(`the job on the other machine failed (exit 5): ${said}`), { kind: 'transient', remote: true, settled: true, code: 5, reason: said });
  for (let i = 1; i <= FAILS_IN_ROW; i++) farFailed(db, `T-${i}#1`, fault(), 60, `of/T-${i}`);
  const card = cellView(db, { remote: remoteOf({ cmd: ['job'], slots: 1, repos: ['r'] }), total: 2 }).remoteDownReason;
  assert.match(card.slice(0, 120), /^settled: no answer from the job service after the request left \(TypeError\)/);
  assert.match(card, /3 jobs in a row failed there with the same words/);
  now += 61_000;
  farFailed(db, 'T-9#1', fault(), 60, 'of/b-f5d132d4bb1d');
  const alarms = db.alarms().filter(a => a.key === 'engine:remote-down');
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /has taken no job for 1 minute: settled: no answer from the job service/);
});

test('a branch that moved while the job ran: the job merges it in, and the commit already there stays', async () => {
  const w = world(), rig = agentRig(w, 'moved');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done', out.result);
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.ok(existsSync(join(dir, 'made-there.txt')), 'the job\'s commit is in the run worktree');
    assert.ok(existsSync(join(dir, 'moved.txt')), 'the commit that moved the branch is kept');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', `refs/heads/${out.branch}`).trim());
    assert.deepEqual(sh(dir, 'log', '--format=%s', '-1', '--first-parent', 'HEAD^1').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'log', '--format=%s', '-1', 'HEAD^2').trim(), 'a push while the job ran', 'the moved branch is merged in, with no commit written again');
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote');
  } finally { rig.done(); }
});

test('a push the remote refused because the branch moved is a fault of that ticket alone, and it names the branch and both commits', async () => {
  const w = world(), rig = agentRig(w, 'refused');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.equal(e.pushRefused, true);
    const tip = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.match(e.message, new RegExp(`branch of/b-cd4a8a25abc2 was refused: the branch moved to ${tip.slice(0, 12)}`));
    assert.match(e.message, /its commit [0-9a-f]{12} is not on it/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place');
  } finally { rig.done(); }
});

test('a push refused because the branch moved carries the cause branch-parted, and a rewrite does not', async () => {
  for (const [mode, cause] of [['refused', 'branch-parted'], ['rewrote', undefined]]) {
    const rig = agentRig(world(), mode);
    try {
      const e = await rig.go().catch(x => x);
      assert.equal(e.faultCause, cause, mode);
      if (cause) assert.equal(diagnose(rig.db, { ticket: 'T-1', run: 'T-1#1', sid: 'build/make', error: e.message, kind: e.kind, cause: e.faultCause }).kind, cause);
    } finally { rig.done(); }
  }
});

test('a refused push to a branch that did not move says the job rewrote the branch, and the next try runs here', async () => {
  const w = world(), rig = agentRig(w, 'rewrote');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'transient', e.message);
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.equal(e.pushRefused, true);
    const tip = sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim();
    assert.equal(tip, sh(w.origin, 'rev-parse', 'refs/heads/main').trim(), 'the branch on the remote did not move');
    assert.match(e.message, new RegExp(`branch of/b-cd4a8a25abc2 was refused: the job rewrote the branch\\. The branch still holds ${tip.slice(0, 12)}, the commit the job started from`));
    assert.match(e.message, /The next try runs on this machine/);
    assert.doesNotMatch(e.message, /the branch moved/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'the run stays here');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the same job did not run there again');
  } finally { rig.done(); }
});

for (const [mode, n] of [['prepush', 3], ['prepush13', 13]]) test(`a push the repository's push check refused (${n} faults) keeps no ticket on this machine, names the push check and tells the next try the faults`, async () => {
  const w = world(), rig = agentRig(w, mode);
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.pushRefused, true);
    assert.match(e.message, /the push check of the repository refused the push/);
    assert.match(e.message, new RegExp(`prepush: ${n} fault\\(s\\)`));
    assert.doesNotMatch(e.message, /rewrote/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), 'remote', 'the run keeps its place: it may run on any machine');
    assert.match(rig.db.kv('pushfaults:T-1'), new RegExp(`^prepush: ${n} fault\\(s\\)`));
    const out = await rig.go();
    assert.equal(out.result, 'fixed', 'the next try, sent there again, was told the faults');
    assert.equal(rig.db.kv('pushfaults:T-1'), null, 'the faults are dropped once a push passed');
    assert.deepEqual(rig.here, []);
  } finally { rig.done(); }
});

test('a job the command settled (exit 5, do not re-run): the same request is never sent again, and after two tries with no answer the step runs here', async () => {
  // Live, 2026-12-22, with the Poolshark command: a job it could not read back was settled, and each try after it got the same
  // refusal at once, five times, with the ticket waiting between them.
  const w = world(), rig = agentRig(w, 'settled');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.settled, true, e.message);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.match(e.message, /^the other machine gave no answer, so the next try asks if its job is still there: \[poolshark\] settled: an identical request settled.*do not re-run$/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    const e2 = await rig.go().catch(x => x);
    assert.match(e2.message, /^the other machine gave no answer 2 times, so the next try runs here: .*do not re-run/);
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'the run stays here');
    assert.equal(rig.db.kv(FAILS), null, 'a replayed answer is no failure of that machine');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 2, 'the second try is a new request, the third is not sent');
  } finally { rig.done(); }
});

test('a job stopped at its limit there keeps its commits, and the next try runs here at once with no second job there', async () => {
  const w = world(), rig = agentRig(w, 'limit');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.limitHit, true, e.message);
    assert.equal(e.kind, 'transient');
    assert.equal(e.remote, true, 'no outage of either machine');
    assert.match(e.message, /^the job on the other machine was stopped at its limit of 10 minutes\. 1 commit of it is on the branch of\/b-cd4a8a25abc2 and in this worktree; edits it had not committed are lost with its checkout there\. The next try runs on this machine/);
    assert.equal(e.retryAt, rig.now(), 'the next try waits for nothing');
    assert.notEqual(rig.db.kv(`${STAYWHY}T-1#1`), null, 'the run stays here');
    assert.match(rig.db.kv('stayswhy:T-1#1'), /^its job there was stopped at the 10-minute limit of the step/);
    assert.equal(rig.db.kv(FAILS), null, 'a job stopped at its limit is no failure of that machine');
    // The commit the stopped job made is on the ticket's branch and in the run's worktree; its edit with no commit is not.
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.ok(existsSync(join(dir, 'made-there.txt')) && !existsSync(join(dir, 'half-done.txt')));
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.match(rig.prompts[0], /Another machine could not run this ticket's step, so it runs here: its job there was stopped at the 10-minute limit of the step/);
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job there');
  } finally { rig.done(); }
});

test('a job stopped at its limit there keeps its edits that no commit held: the next try here goes on from them, and the branch does not hold them', async () => {
  const w = world(), rig = agentRig(w, 'saved');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.limitHit, true, e.message);
    assert.match(e.message, /^the job on the other machine was stopped at its limit of 10 minutes\. 1 commit of it is on the branch of\/b-cd4a8a25abc2 and in this worktree; the edits it had not committed 4 minutes before the stop are in this worktree, with no commit\. The next try runs on this machine/);
    assert.match(rig.db.kv('stayswhy:T-1#1'), /this worktree holds the commits it made and, with no commit, the edits it had not committed$/);
    // The saver's commit left the branch again: the branch and the worktree hold the job's own commit, and the edit is in the
    // worktree with no commit. An edit made after the saver ran is gone.
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '?? half-done.txt');
    assert.equal(readFileSync(join(dir, 'half-done.txt'), 'utf8'), 'no commit holds this\n');
    assert.ok(!existsSync(join(dir, 'too-late.txt')));
    // The saver's commit (the commit the worktree stood on before it was taken off) is the board's own, whatever identity the
    // checkout there has, and holds the edit alone: never the run's notes or reports.
    assert.equal(sh(dir, 'log', '-1', '--format=%s|%an|%ae|%cn|%ce', 'ORIG_HEAD').trim(), `${UNFINISHED_MARK}|Outcome Factory|noreply@outcome-factory.invalid|Outcome Factory|noreply@outcome-factory.invalid`);
    assert.equal(sh(dir, 'show', '--name-only', '--format=', 'ORIG_HEAD').trim(), 'half-done.txt');
    assert.ok(!existsSync(join(dir, '.proof', 'note.md')) && !existsSync(join(dir, '.report', 'note.md')));
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the next try ran on this machine');
    assert.ok(existsSync(join(dir, 'half-done.txt')), 'with the edit still there');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'no second job there');
  } finally { rig.done(); }
});

test('the job there is told its limit, the same minutes the command gets, and a step past the longest job is placed here from the start', () => {
  assert.equal(jobMinutes(60 * 60_000, 120), 60, 'a 60-minute step: a 60-minute job');
  assert.equal(jobMinutes(9 * 3_600_000, 120), 120, 'never longer than the longest job the other machine takes');
  assert.equal(jobMinutes(0, 120), 120, 'a step with no limit of its own gets the longest job');
  const note = remoteNote('of/b-cd4a8a25abc2', 60);
  assert.match(note, /This job is stopped 60 minutes after it starts, and its checkout is removed then\. Before any other work, start this command/);
  assert.ok(note.includes(`\`${SAVE_EDITS('of/b-cd4a8a25abc2', 60)}\``) && SAVE_EDITS('of/b-cd4a8a25abc2', 60).includes(`+ ${56 * 60} - $(date +%s) )); [ $s -gt ${56 * 60} ] && s=${56 * 60}; [ $s -lt -240 ] && s=${56 * 60}; [ $s -lt 0 ] && s=0; sleep $s; git add -A -- . ":!.proof" ":!.report"; GIT_AUTHOR_NAME="Outcome Factory" GIT_AUTHOR_EMAIL=noreply@outcome-factory.invalid GIT_COMMITTER_NAME="Outcome Factory" GIT_COMMITTER_EMAIL=noreply@outcome-factory.invalid git commit -q --no-verify -m "${UNFINISHED_MARK}"; git push -q origin HEAD:of/b-cd4a8a25abc2 ;`), 'the saver runs 4 minutes before the stop, commits as the board, and leaves out the notes of the run');
  assert.match(SAVE_EDITS('of/b-cd4a8a25abc2', 2), /\+ 60 - \$\(date \+%s\) \)\); \[ \$s -gt 60 \]/, 'a short job: at its half');
  assert.match(note, /When that commit is already there as you finish, leave it: commit and push on top of it as before/);
  assert.match(note, /Still commit and push after each part of the work/);
  assert.equal(otherBranchPush(note, 'of/b-cd4a8a25abc2'), null, 'a job runner takes the brief: it names no push to another branch');
  assert.doesNotMatch(remoteNote('of/b-cd4a8a25abc2'), /This job is stopped/);
  const db = open(':memory:'), remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['r'], timeoutMin: 120 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 't' });
  const book = { steps: [{ id: 'make', kind: 'agent', timeout: 121 * 60 }] }, limitMs = s => s.timeout * 1000;
  assert.equal(placeRun(db, db.ticket('T-1'), { remote, total: 3, longestMs: longestAgentMs(book, limitMs) }), 'local', 'a 121-minute step: a local cell');
  assert.equal(placeRun(db, db.ticket('T-1'), { remote, total: 3, longestMs: longestAgentMs({ steps: [{ id: 'make', kind: 'agent', timeout: 120 * 60 }] }, limitMs) }), 'remote', 'a 120-minute step: the other machine');
});

test('the saver counts its wait from the start of the job, so an agent that starts it late still saves at the same minute', () => {
  // The wait the saver would sleep, in a checkout made `age` seconds ago: a clone (.git/description) and a worktree (.git, a file).
  const waitIn = (dir, age, minutes = 60) => {
    const made = Date.now() / 1000 - age;
    utimesSync(statSync(join(dir, '.git')).isDirectory() ? join(dir, '.git', 'description') : join(dir, '.git'), made, made);
    return Number(execFileSync('sh', ['-c', /nohup sh -c '([^']*)'/.exec(SAVE_EDITS('of/b-cd4a8a25abc2', minutes))[1].split('; git add')[0].replace('sleep $s', 'echo $s')], { cwd: dir, encoding: 'utf8' }).trim());
  };
  const near = (got, want) => Math.abs(got - want) <= 5;
  const root = tmp(), clone = join(root, 'clone'), tree = join(root, 'tree');
  sh(root, 'init', '-q', clone); sh(clone, 'commit', '-q', '--allow-empty', '-m', 'first'); sh(clone, 'worktree', 'add', '-q', '--detach', tree);
  for (const dir of [clone, tree]) {
    assert.ok(near(waitIn(dir, 0), 56 * 60), 'started with the job: 56 minutes');
    assert.ok(near(waitIn(dir, 30 * 60), 26 * 60), 'started 30 minutes late: 26 minutes, the same minute of the job');
    assert.equal(waitIn(dir, 58 * 60), 0, 'started after that minute: it saves at once');
    assert.equal(waitIn(dir, 3 * 3600), 56 * 60, 'a checkout older than the limit is not this job\'s: it counts from its own start');
    assert.equal(waitIn(dir, -3600), 56 * 60, 'a time that cannot be: never longer than from its own start');
  }
});

test('a job that finishes after its saver ran: the saver\'s commit leaves the branch, and the job\'s own commit holds its edits', async () => {
  const w = world(), rig = agentRig(w, 'late');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.deepEqual(sh(w.origin, 'log', '--format=%s|%an', 'refs/heads/main..refs/heads/of/b-cd4a8a25abc2').trim().split('\n'), ['finished after the saver|t', 'work from the other machine|t'], 'no commit of the saver is on the branch');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '', 'nothing is left with no commit');
    assert.deepEqual(sh(dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['half-done.txt', 'too-late.txt'], 'the job\'s commit holds the edits the saver took and its own');
    assert.deepEqual(rig.here, [], 'no agent ran on this machine: the commit the agent named is read as the one that stands for it');
    assert.deepEqual(sh(dir, 'for-each-ref', 'refs/replace').trim(), '', 'no graft is left behind');
  } finally { rig.done(); }
});

test('a job that finishes with only its saver\'s commit: the commit leaves the branch and its edits stay in the worktree with no commit', async () => {
  const w = world(), rig = agentRig(w, 'lateTop');
  try {
    const out = await rig.go();
    assert.equal(out.status, 'done');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(w.origin, 'log', '-1', '--format=%s', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'work from the other machine');
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim());
    assert.equal(sh(dir, 'status', '--porcelain').trim(), '?? half-done.txt');
  } finally { rig.done(); }
});

test('the saver\'s commit stays where the remote moved meanwhile, and a branch with none is left as it is', async () => {
  const root = tmp(), origin = join(root, 'o.git'), a = join(root, 'a'), b = join(root, 'b');
  const git = async args => sh(root, ...args);
  sh(root, 'init', '-q', '--bare', origin); sh(root, 'clone', '-q', origin, a);
  const add = (dir, name, m) => { writeFileSync(join(dir, name), name); sh(dir, 'add', '.'); sh(dir, 'commit', '-q', '-m', m); return sh(dir, 'rev-parse', 'HEAD').trim(); };
  const from = add(a, 'one', 'first'); add(a, 'two', 'second'); sh(a, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  assert.equal(await dropUnfinished(git, a, from, { branch: 'w' }), null, 'no saver\'s commit: nothing changes');
  add(a, 'three', UNFINISHED_MARK); const tip = add(a, 'four', 'fourth'); sh(a, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  sh(root, 'clone', '-q', '--branch', 'w', origin, b); add(b, 'five', 'another push'); sh(b, 'push', '-q', 'origin', 'HEAD:refs/heads/w');
  assert.equal(await dropUnfinished(git, a, from, { branch: 'w' }), null, 'the remote moved: nothing is replaced');
  assert.equal(sh(a, 'rev-parse', 'HEAD').trim(), tip, 'and the worktree keeps its commits');
});

test('commits that conflict with the moved branch send the run back to its build here with the conflict named, not to the same job', async () => {
  const w = world(), rig = agentRig(w, 'clash');
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.kind, 'fatal', e.message);
    assert.equal(e.remote, undefined);
    assert.match(e.sendBack, /branch of\/b-cd4a8a25abc2 moved while it ran/);
    assert.match(e.sendBack, /The conflict: made-there\.txt, branch of\/b-cd4a8a25abc2, mine [0-9a-f]{40}, the branch [0-9a-f]{40}/);
    assert.equal(rig.db.kv(`${PLACE}T-1#1`), null, 'the build runs here next');
    const dir = rig.agent.dir({ run: 'T-1#1' });
    assert.equal(sh(dir, 'rev-parse', 'HEAD').trim(), sh(w.origin, 'rev-parse', 'refs/heads/of/b-cd4a8a25abc2').trim(), 'the worktree holds the moved branch');
    const out = await rig.go();
    assert.equal(out.result, 'ran here');
    assert.deepEqual(rig.here, ['claude'], 'the build ran on this machine');
    assert.equal(w.said().filter(l => l.startsWith('run ')).length, 1, 'the same job did not run there again');
  } finally { rig.done(); }
});

test('a repository that only a Railway cell can host: a refused job, a stop at the limit and a named need never bring the run here', async () => {
  for (const mode of ['rejected', 'limit', 'needs']) {
    const w = world(), rig = agentRig(w, mode, undefined, undefined, { railwayOnly: ['r'] });
    try {
      rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
      rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
      const e = await rig.go().catch(x => x);
      assert.equal(e.kind, 'transient', `${mode}: ${e.message}`);
      assert.equal(rig.db.kv(`${STAYWHY}T-1#1`), null, mode);
      assert.deepEqual(rig.here, [], mode);
      assert.notEqual(placeRun(rig.db, rig.db.ticket('T-1'), { remote: rig.agent.remoteSlots, total: 3 }), 'local', mode);
      assert.notEqual(placeRun(rig.db, rig.db.ticket('T-1'), { remote: rig.agent.remoteSlots, total: 3 }), 'remote', mode);
      if (mode === 'limit') assert.equal(e.retryAt, undefined, 'the stop counts as a try');
    } finally { rig.done(); }
  }
  // A step too long for a cell fails with the reason, and runs on no other machine.
  const w = world(), rig = agentRig(w, 'ok', undefined, undefined, { railwayOnly: ['r'], timeoutMin: 5 });
  try {
    rig.db.kv(`${PLACE}T-1#1`, 'burst:cell-1');
    await assert.rejects(rig.go(), /its limit is over 5 minutes\), and that machine lacks what the ticket needs/);
    assert.deepEqual(rig.here, []);
  } finally { rig.done(); }
});

test('a ticket kept for the engine machine, with no slot there, names that as its waiting reason', () => {
  const remote = remoteOf({ cmd: ['x'], slots: 2, repos: ['r'] });
  const db = open(':memory:');
  for (const [id, body] of [['A', 'Fix the footer.'], ['B', 'Check the page.']]) db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], repo: 'r', body, labels: id === 'B' ? ['needs:signed-in-browser'] : [] });
  const L = layoutOf([{ id: 'main', catchAll: true, slots: 1 }], 2, []);
  const why = explainer(db, L, { seat: () => seats(db, { remote, total: 2 }) });
  const text = why(db.ticket('B'));
  assert.match(text, /needs signed-in-browser, which only this machine has, and no slot is free there/);
  assert.doesNotMatch(text, /\bin main\b/);
});

test('the repositories a job service lists are read from its own command, and no list is null', async () => {
  const fake = (code, text) => () => ({ stdout: { on: (e, f) => { if (e === 'data') setImmediate(() => f(text)); } }, on: (e, f) => { if (e === 'close') setTimeout(() => f(code), 5); }, kill() {} });
  assert.deepEqual(await jobRepos({ cmd: ['x'], spawner: fake(0, 'alpha\nweb-app, beta\n') }), ['alpha', 'web-app', 'beta']);
  assert.equal(await jobRepos({ cmd: ['x'], spawner: fake(2, 'alpha') }), null);
  assert.equal(await jobRepos({ cmd: ['x'], spawner: fake(0, '') }), null);
});

test('the notes for the other machine do not tell the agent to manage its temp folder', () => {
  for (const note of [remoteNote('of/b-cd4a8a25abc2'), homeNote()]) {
    assert.doesNotMatch(note, /TMPDIR|mktemp|rm -rf/, 'the job service owns the folder');
  }
});

test('a try names the machine, the sheet, the needs, its start and its end on each of the three machine kinds, and the run holds the machine of its last try', async () => {
  const kinds = [['engine Mac', null], ['other Mac', 'remote'], ['cell:cell-1', 'burst:cell-1']];
  for (const [machine, place] of kinds) {
    const w = world(), rig = agentRig(w, 'ok');
    try {
      sheetsFor(rig.db, ['engine Mac', 'other Mac', 'cell:cell-1']);
      rig.db.kv(`${CELL}cell-1`, JSON.stringify({ id: 'cell-1', state: 'up', url: 'https://cell-1.example.invalid', startedAt: 1, upAt: 1, idleSince: null, run: 'T-1#1' }));
      if (place) rig.db.kv(`${PLACE}T-1#1`, place); else rig.db.kvDelete(`${PLACE}T-1#1`);
      rig.wait(5);
      const out = await rig.go();
      assert.equal(out.status, 'done', machine);
      const [t, ...rest] = rig.db.triesOf('T-1#1');
      assert.equal(rest.length, 0, `${machine}: one send is one try`);
      assert.deepEqual([t.machine, t.step, t.n, t.ticket, t.ended, t.reach], [machine, 's1', 1, 'T-1', 'done', null]);
      assert.equal(t.sheet, `h-${machine.replace(/\W/g, '')}`, `${machine}: the sheet hash the engine kept for it`);
      assert.deepEqual(t.needs, [], 'the needs of the step, as needsOf names them: none for a plain ticket');
      assert.ok(t.start > 0 && t.end >= t.start, `${machine}: start and end`);
      assert.match(t.inputs, /^[0-9a-f]{16}$/);
      assert.equal(rig.db.run('T-1#1').machine, machine);
      assert.equal(rig.db.kv(`${PLACE}T-1#1`), place, `${machine}: the slot is the same as before`);
    } finally { rig.done(); }
  }
});

test('a try ends lacked only for what its machine lacks: a blocked needs-engine answer is lacked for the ticket; a cancel, a restart and an account limit are not', async () => {
  const ends = {};
  const w = world(), needs = agentRig(w, 'needs');
  try { await needs.go().catch(() => null); ends.needs = needs.db.triesOf('T-1#1').at(-1); } finally { needs.done(); }
  const w2 = world(), cancelled = agentRig(w2, 'hang');
  try {
    const stop = new AbortController();
    const going = cancelled.agent.run({ db: cancelled.db, run: 'T-1#1', step: { id: 's1' }, ticket: cancelled.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w2.said().some(l => l.startsWith('run '))));
    assert.equal(cancelled.db.triesOf('T-1#1').at(-1).ended, null, 'open while the call runs');
    // An engine restart closes the open try.
    assert.equal(cancelled.db.triesRestart(), 1);
    ends.restart = cancelled.db.triesOf('T-1#1').at(-1);
    stop.abort(); await going;
    assert.equal(cancelled.db.triesOf('T-1#1').at(-1).ended, 'restart', 'the first end stands');
  } finally { cancelled.done(); }
  const w3 = world(), stopped = agentRig(w3, 'hang');
  try {
    const stop = new AbortController();
    const going = stopped.agent.run({ db: stopped.db, run: 'T-1#1', step: { id: 's1' }, ticket: stopped.db.ticket('T-1'), outputs: {}, signal: stop.signal }).catch(e => e);
    assert.ok(await until(() => w3.said().some(l => l.startsWith('run '))));
    stop.abort(); await going;
    ends.cancel = stopped.db.triesOf('T-1#1').at(-1);
  } finally { stopped.done(); }
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'build', title: 'x' });
  assert.ok(db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'x', owner: 'me' }));
  const limit = cliAgent({ run: async () => { throw Object.assign(new Error('Claude usage limit reached'), { kind: 'transient' }); }, output: 'text' });
  await limit.run({ db, run: 'T-2#1', step: { id: 's1' }, ticket: db.ticket('T-2'), outputs: {} }).catch(() => null);
  ends.limit = db.triesOf('T-2#1').at(-1);
  assert.deepEqual([ends.needs.ended, ends.needs.reach, ends.needs.machine], ['lacked', 'ticket', 'other Mac']);
  assert.deepEqual([ends.cancel.ended, ends.restart.ended, ends.limit.ended], ['cancelled', 'restart', 'failed']);
  for (const k of ['cancel', 'restart', 'limit']) assert.equal(ends[k].reach, null, k);
});

test('a try cannot be written with a slot kind for a machine, a reach with no lack, or a lack with no reach', () => {
  const db = open(':memory:');
  const base = { run: 'R#1', step: 's', ticket: 'T', needs: { repo: 'r' } };
  assert.throws(() => db.tryOpen({ ...base, machine: 'railway' }), /constraint/i);
  assert.throws(() => db.tryOpen({ ...base, machine: 'cell:' }), /constraint/i);
  const id = db.tryOpen({ ...base, machine: 'engine Mac' });
  assert.throws(() => db.tryEnd(id, 'asleep'), /constraint/i);
  assert.throws(() => db.tryEnd(id, 'lacked', 'why', null), /constraint/i);
  assert.equal(db.tryEnd(id, 'done', 'x', 'run'), true, 'a reach given to a done end is dropped');
  assert.equal(db.triesOf('R#1')[0].reach, null);
});

test('the place and goes rows of live runs move into the run row, the rows of ended runs go, and a start that stops halfway copies again to the same result', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const file = join(tmp(), 'board.db');
  const first = open(file);
  for (const id of ['A', 'B', 'C', 'D']) { first.upsertTicket({ id, source: 'test', job: 'build', title: id }); assert.ok(first.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'x', owner: 'me' })); }
  first.moveRun('D#1', ['running'], 'cancelled');
  first.close();
  // The rows of the old shape: each in the intake table, the new columns gone.
  const raw = new DatabaseSync(file);
  raw.exec('ALTER TABLE runs DROP COLUMN slot; ALTER TABLE runs DROP COLUMN machine; DROP TABLE tries');
  const put = (n, v) => raw.prepare('INSERT INTO intake (name,value) VALUES (?,?)').run(n, v);
  put('place:A#1', 'remote'); put('place:B#1', 'burst:cell-1'); put('cell:goes:C#1', '1700000000000'); put('place:D#1', 'remote'); put('cell:goes:D#1', '1'); put('place:GONE#1', 'remote');
  raw.close();
  for (let i = 0; i < 2; i++) {
    const db = open(file);
    assert.equal(db.kv('place:A#1'), 'remote', 'a live run keeps its slot');
    assert.equal(db.kv('place:B#1'), 'burst:cell-1');
    assert.equal(db.kv('cell:goes:C#1'), '1');
    assert.equal(db.kv('place:C#1'), null, 'a run that goes on and has no place is local');
    assert.equal(db.run('C#1').slot, 'local+goes');
    assert.equal(db.run('D#1').slot, null, 'an ended run keeps no slot');
    assert.deepEqual(db.kvKeys('place:'), ['place:A#1', 'place:B#1']);
    assert.deepEqual(db.kvKeys('cell:goes:'), ['cell:goes:C#1']);
    assert.equal(db.slotRowsLeft(), 0, 'no row is left in the intake table');
    db.close(); // the second open finds the shape whole and changes nothing
  }
  const db = open(file);
  assert.equal(db.kvDelete('place:A#1'), true);
  assert.equal(db.run('A#1').slot, null);
  assert.equal(db.kvDelete('place:A#1'), false);
  db.close();
});

test('slots check --unnamed counts a step sent with no named try, a try of an unknown machine, an open try of a dead run, and a missing send', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  assert.equal(checkUnnamed(db), 1, 'no agent step was sent in the last 24 hours');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 's1', { prompt: 'p' });
  assert.equal(checkUnnamed(db), 1, 'a prompt was stored and no try names the machine and the sheet');
  sheetsFor(db, ['engine Mac']);
  const id = db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  assert.equal(checkUnnamed(db), 0, 'the step has a named try');
  db.tryEnd(id, 'done');
  assert.equal(checkUnnamed(db), 0);
  db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'cell:gone', sheet: 'h-x' });
  assert.equal(checkUnnamed(db), 1, 'a try of a cell the engine does not know, with a sheet it did not keep: counted once');
  assert.equal(checkUnnamed(db, { cells: [{ id: 'gone' }] }), 1, 'the unkept sheet still counts');
  db.moveRun('T-1#1', ['running'], 'cancelled');
  assert.equal(checkUnnamed(db), 2, 'an open try of an ended run');
  db.triesRestart();
  assert.equal(checkUnnamed(db), 1);
  t += 25 * 3_600_000;
  assert.equal(checkUnnamed(db), 1, 'a day later no step was sent in the last 24 hours');
});

test('slots check --unnamed counts no try of a cell that is gone while the engine keeps its sheet', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  const db = open(':memory:', { now: () => 1e12 });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 's1', { prompt: 'p' });
  sheetsFor(db, ['cell:old']);
  db.tryEnd(db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'cell:old', sheet: 'h-cellold' }), 'done');
  assert.equal(checkUnnamed(db, { cells: [] }), 0, 'the cell is gone from the list of live cells; its sheet is kept');
});

test('slots check --unnamed does not count a step sent before the first try was written', async () => {
  const { checkUnnamed } = await import('../src/tries.mjs');
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'x' });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  db.recordInputs('T-1#1', 'old', { prompt: 'p' });
  t += 3_600_000; // the release: tries are written from here
  sheetsFor(db, ['engine Mac']);
  db.recordInputs('T-1#1', 'first', { prompt: 'p' });
  db.tryOpen({ run: 'T-1#1', step: 'first', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  t += 1000;
  db.recordInputs('T-1#1', 'new', { prompt: 'p' });
  assert.equal(checkUnnamed(db), 1, 'a step sent after the first try with no try counts');
  db.tryOpen({ run: 'T-1#1', step: 'new', ticket: 'T-1', machine: 'engine Mac', sheet: 'h-engineMac' });
  assert.equal(checkUnnamed(db), 0, 'the step sent before the first try is not counted');
});

test('a refusal of the one question stops both the start pass and the step send: nothing is sent to the machine that lacked', async () => {
  const { mayTake } = await import('../src/may-host.mjs');
  const { inputsHash } = await import('../src/tries.mjs'), { hashOf } = await import('../src/sheets.mjs');
  const w = world(), rig = agentRig(w, 'ok');
  try {
    sheetsFor(rig.db, ['engine Mac', 'other Mac']);
    const ticket = rig.db.ticket('T-1'), remote = { cmd: w.cmd, slots: 1, repos: ['r'], timeoutMin: 90, home: 'r', has: { here: [], other: [], cells: [] } };
    assert.equal(mayTake(rig.db, 'other Mac', ticket, remote), true, 'before the refusal the start pass may take it');
    const id = rig.db.tryOpen({ run: 'T-1#1', step: 's1', ticket: 'T-1', machine: 'other Mac', sheet: hashOf(JSON.parse(rig.db.sheetRows().find(r => r.machine === 'other Mac').body)), needs: [], inputs: inputsHash(rig.db, ticket) });
    rig.db.tryEnd(id, 'lacked', 'it needs the engine', 'ticket');
    assert.equal(mayTake(rig.db, 'other Mac', ticket, remote), false, 'the start pass refuses');
    const out = await rig.go().catch(e => e);
    assert.deepEqual(w.said().filter(l => l.startsWith('run ')), [], 'the step send sent nothing to the other Mac');
    assert.ok(out, 'the step ended here or waited, never there');
  } finally { rig.done(); }
});

test('a blocked answer that names a passing fault leaves no need and no lacked try, and a real need still does', async () => {
  const words = ['The push screen did not answer, so the word list could not be fetched.', 'The shared GitHub rate limit is used up until the reset.', 'The network is unreachable: connection timed out.', 'gh said Bad credentials, so the sign-in is not valid.'];
  for (const [i, reason] of words.entries()) for (const needs of [['push-screen'], ['board-data'], ['engine']]) {
    const w = world(), rig = say(w, { status: 'blocked', needs, result: reason });
    try {
      const e = await rig.go().catch(x => x);
      assert.equal(e.kind, 'transient', `${i} ${needs}: ${e.message}`);
      assert.notEqual(e.lacks, true, `${i} ${needs}`);
      assert.equal(needRow(rig.db, 'T-1'), null, `${i} ${needs}: no need is kept`);
      assert.equal(rig.db.triesSince(0).filter(t => t.ended === 'lacked').length, 0, `${i} ${needs}: no lacked try`);
    } finally { rig.done(); }
  }
  const w = world(), rig = say(w, { status: 'blocked', needs: ['desktop-app'], result: 'It needs a desktop app to open.' });
  try {
    const e = await rig.go().catch(x => x);
    assert.equal(e.lacks, true, e.message);
    assert.deepEqual(needRow(rig.db, 'T-1').needs, ['desktop-app']);
  } finally { rig.done(); }
});

test('a need name that is not on the list of needs is refused with its name', async () => {
  const w = world(), rig = say(w, { status: 'blocked', needs: ['made-up-lab'], result: 'It needs a lab.' });
  try {
    const e = await rig.go().catch(x => x);
    assert.match(e.message, /"made-up-lab" is not on the list of needs/);
    assert.equal(needRow(rig.db, 'T-1'), null);
  } finally { rig.done(); }
});

test('a step that needs an app its block lacks: the app is added and the step starts again with no question; an app the settings lack is one question that names it', async () => {
  const ask = app => ({ status: 'blocked', needs: { app }, result: `It needs the app ${app}.` });
  const run = async (answer, body) => {
    const w = world(), rig = agentRig(w, 'say', undefined, body, {}, { browser: { apps: { shop: { address: 'https://shop.example.com' } } } });
    process.env.FAKE_SAY = JSON.stringify(answer);
    return { rig, e: await rig.go().catch(x => x) };
  };
  const a = await run(ask('shop'), 'Add a file');
  try {
    assert.equal(a.e.kind, 'transient', a.e.message);
    assert.notEqual(a.e.lacks, true);
    assert.deepEqual(readBrowser(a.rig.db.ticket('T-1').body).value.apps, ['shop'], 'the block holds the app now');
    assert.equal(a.rig.db.triesSince(0).filter(t => t.ended === 'lacked').length, 0, 'no lacked try: the step is not sent elsewhere');
    assert.equal(a.rig.db.openQuestion('T-1'), null, 'no question');
  } finally { a.rig.done(); }
  const odd = await run(ask('moon'), 'Add a file');
  try {
    assert.equal(odd.e.blocked, true);
    assert.match(odd.e.question.text, /moon/);
    assert.equal(readBrowser(odd.rig.db.ticket('T-1').body).found, false, 'the text is unchanged');
  } finally { odd.rig.done(); }
});
