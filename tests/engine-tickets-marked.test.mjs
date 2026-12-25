// Every ticket the engine files by itself carries the engine mark (a role the tracker shows) and names the Done-when line it serves.
// The filing check counts only session tickets, so an engine ticket never fills an empty line, and a review of an outcome that is
// not fully filed files nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { checkFiling, unservedLines, ENGINE_ROLE } from '../src/filing-check.mjs';
import { writeFix } from '../src/fixes.mjs';
import { revertFixes } from '../src/watch.mjs';
import { fileTickets } from '../src/workflows.mjs';
import { fault, tickFinished, watchTick, RECUR } from '../src/intake.mjs';
import { actOnAlarms } from '../src/alarm-fix.mjs';
import { fileTree } from '../src/outcome-file.mjs';
import { fileChild } from '../src/child.mjs';

const BODY = '## Done when\n- First thing holds\n  The first thing holds.\n- Second thing holds\n  The second thing holds.';
function board() {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }) };
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', intent: 'open', title: 'Parent: two things hold', body: BODY, repo: 'r' });
  return { db, adapters };
}
const session = (db, line, intent = 'closed') => db.upsertTicket({ id: `G-s${line}`, source: 'local', parent: 'G', job: 'build', intent, repo: 'r', line, title: `Build line ${line}` });
// The mark as the engine keeps it, and as the tracker shows it (the local tracker's role: label).
const marked = (db, id) => {
  const t = db.ticket(id);
  assert.ok(t.roles.includes(ENGINE_ROLE), `${id} "${t.title}" has roles ${JSON.stringify(t.roles)}`);
  assert.ok((t.labels ?? []).includes(`role:${ENGINE_ROLE}`), `${id} shows the mark in the tracker: ${JSON.stringify(t.labels)}`);
  assert.ok(Number.isInteger(t.line) && t.line >= 1, `${id} "${t.title}" names a line, has ${t.line}`);
  return t;
};
const apply = (db, adapters, review, run = 'G#1') => builtins(adapters).code['outcome.apply']({ db, run, ticket: db.ticket('G'), step: {}, outputs: { review } });
const notMet = [1, 2].map(line => ({ line, result: 'not met', value: 'none', evidence: 'no merged work' }));

test('the review files its own line ticket with the engine mark and its line', async () => {
  const { db, adapters } = board();
  session(db, 1); session(db, 2);
  const out = await apply(db, adapters, { status: 'done', result: 'two lines are missing', verdict: 'more', lines: notMet });
  assert.equal(out.made.length, 2);
  assert.deepEqual(out.made.map(id => marked(db, id).line).sort(), [1, 2]);
});

test('a review ticket that names no line is marked and takes the first line not met', async () => {
  const { db, adapters } = board();
  session(db, 1); session(db, 2);
  const out = await apply(db, adapters, { status: 'done', result: 'more', verdict: 'more', lines: notMet,
    tickets: [{ title: 'Fix both', body: 'Done when\n- both hold', line: 1, repo: 'r' }, { title: 'Fix the second', body: 'Done when\n- it holds', line: 2, repo: 'r' }] });
  assert.deepEqual(out.made.map(id => marked(db, id).line), [1, 2]);
  const id = await fileChild(db, adapters, 'G', { title: 'No line named', body: 'Done when\n- x', repo: 'r', job: 'build', key: 'nl' });
  assert.equal(marked(db, id).line, 1);
});

test('each fix kind, a revert, a workflow filing and an alarm fix carry the mark and a line', async () => {
  const { db, adapters } = board();
  session(db, 1); session(db, 2);
  db.lines('G');
  // A proof fix names its line; the engine-fault fix names none and takes the outcome's first line not met.
  const proof = await writeFix(db, adapters, 'proof', { outcome: 'G', l: { line: 2, text: 'Second thing holds' }, run: 'G#proof-1', title: 'Fix: Second thing holds', body: 'The check is red.\n\nDone when:\n- It holds' });
  assert.equal(marked(db, proof.id).line, 2);
  const eng = await writeFix(db, adapters, 'engine', { ticket: 'X-1', run: 'X-1#1', sid: 'build', error: 'boom', found: { kind: 'loop', cause: 'a loop' }, into: { under: 'G', repo: 'r' }, under: 'G', fault: 'loop', record: { code: 'loop', step: 'build', lastRun: { run: 'X-1#1', try: 1 }, noPlace: 'send-back' } });
  assert.equal(marked(db, eng.id).line, 1);
  // A revert of a fix keeps the fix's line.
  db.startRun({ id: `${proof.id}#1`, ticket: proof.id, job: 'build', lane: 'l', owner: 'test' });
  db.setPr(`${proof.id}#1`, 12);
  const [rev] = await revertFixes(db, 'W', [{ fingerprint: 'crash-a', fix: proof.id, fixedIn: 'abc', state: '1.0' }], adapters);
  assert.equal(marked(db, rev.id).line, 2);
  // A workflow's filing step.
  const ids = await fileTickets({ files: [{ key: 'a', title: 'Workflow step A', text: 'Done when\n- A holds' }] }, { parent: 'G', db, adapters });
  marked(db, ids.a);
  // An alarm that keeps recovering files its fix under the alarms outcome.
  let t = 1_000_000;
  const adb = open(':memory:', { now: () => t });
  adb.upsertTicket({ id: 'P', source: 'local', title: 'Parent: engine faults', job: 'review', intent: 'open', body: '## Done when\n- No fault recurs\n  No alarm recovers again and again.' });
  adb.lines('P');
  tickFinished(adb);
  for (let i = 0; i < RECUR.count; i++) { t += 11 * 60_000; watchTick(adb, 10 * 60_000); tickFinished(adb); fault(adb, 'tick', new Error('x')); }
  const [alarm] = await actOnAlarms(adb, { tracker: local({ db: adb }) }, { into: { under: 'P', repo: 'r' } });
  assert.ok(alarm, 'an alarm fix was filed');
  marked(adb, alarm);
});

test('a filing a session or the owner shaped carries no engine mark', async () => {
  const { db, adapters } = board();
  const id = await fileChild(db, adapters, 'G', { title: 'A session ticket', body: 'Done when\n- x', repo: 'r', job: 'build', line: 1, key: 's1', session: true });
  assert.equal(db.ticket(id).roles.includes(ENGINE_ROLE), false);
  const x = await fileTree(db, adapters, {}, { key: 'plan', parent: 'G', line: 2, screened: true, candidates: [],
    plan: { title: 'Parent: a picked fix', goal: 'The pick is fixed.', lines: ['Pick is fixed\nThe picked fault is gone.'], children: [{ key: 'c', title: 'Fix the pick', body: 'Fix it.', done: ['It is fixed.'], repo: 'r', line: 1 }] } });
  for (const k of x.all) assert.equal(db.ticket(k).roles.includes(ENGINE_ROLE), false, `${k} is the plan's own`);
  assert.deepEqual(unservedLines(db.lines(x.head), db.children(x.head)), [], 'the outcome the plan filed is fully filed');
});

test('an outcome whose only ticket on a line is an engine ticket fails the filing check for that line', () => {
  const { db } = board();
  session(db, 1, 'open');
  // An engine fix ticket with an ordinary title: only its mark tells it from a session ticket.
  db.upsertTicket({ id: 'E2', source: 'local', parent: 'G', job: 'build', intent: 'open', repo: 'r', line: 2, title: 'Fix: the second thing', roles: [ENGINE_ROLE], body: 'Done when\n- it holds' });
  const c = checkFiling(db.ticket('G'), db.children('G'), { streamOf: () => ({ id: 's', mode: 'live' }), repos: ['r'] });
  assert.equal(c.ok, false);
  assert.deepEqual(c.faults.filter(f => f.rule === 'line-ticket').map(f => f.line), [2]);
  assert.deepEqual(c.lines.map(l => l.reason?.code ?? null), [null, 'not-filed']);
  assert.deepEqual(unservedLines(db.lines('G'), db.children('G')), [2]);
  // The mark as a tracker label alone (a read that keeps labels) counts too.
  const labelled = db.children('G').map(k => (k.id === 'E2' ? { ...k, roles: [], labels: [`role:${ENGINE_ROLE}`] } : k));
  assert.deepEqual(unservedLines(db.lines('G'), labelled), [2]);
});

test('a review of an outcome that fails the filing check files nothing', async () => {
  const { db, adapters } = board();
  session(db, 1);
  db.upsertTicket({ id: 'E2', source: 'local', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line: 2, title: 'Fix: the second thing', roles: [ENGINE_ROLE] });
  const before = db.children('G').length;
  const out = await apply(db, adapters, { status: 'done', result: 'more', verdict: 'more', lines: notMet,
    tickets: [1, 2].map(line => ({ title: `Fix line ${line}`, body: 'Done when\n- it holds', line, repo: 'r' })) });
  assert.deepEqual(out.made, []);
  assert.equal(db.children('G').length, before, 'no ticket filed');
  assert.match(db.entries('G', 'note').map(e => e.body.text).join('\n'), /not fully filed\. Line 2 has no session ticket/);
});
