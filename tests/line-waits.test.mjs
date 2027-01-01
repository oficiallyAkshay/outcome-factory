// A Done-when line the review judges not met and files no ticket for says why it waits: the lines it waits on, or the owner.
// The engine stores the reason on the line record, sends it to the app with the lines, and sends back a review that leaves
// such a line with no ticket and no reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { open, SCHEMA_VERSION } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { ask } from '../src/questions.mjs';

const BODY = '## Done when\n- first\n- second\n- third';

// The review no longer judges lines through the engine: a line with no proof holds its outcome's review (src/legacy-hold.mjs), and a
// new line gets its own proof (src/line-proof.mjs). The apply step still stores what a review gives for a proofless line (a run that
// was open when the hold came, or a direct call), so these tests call it directly, as the controller would, with the redo it allows.
function world() {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) });
  // An outcome from before lines got their own proof (src/line-proof.mjs): its lines have none.
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY, created: 0 });
  // Fully filed: a finished session ticket serves each line, so the review is the one after the build ("no ticket" means no open one).
  for (const line of [1, 2, 3]) db.upsertTicket({ id: `S${line}`, source: 's', parent: 'G', job: 'build', intent: 'closed', repo: 'r', line, title: `Build line ${line}` });
  const apply = review => code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: { onFail: 'review' }, outputs: { review } });
  // The controller writes the send-back as an instruction of the run; the second try sees it.
  const sentBack = text => db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:G#1:review', body: { text } });
  return { db, apply, sentBack };
}
const notMet = (line, extra = {}) => ({ line, result: 'not met', value: 'none', evidence: 'no merged work', ...extra });
const review = lines => ({ status: 'done', result: 'line 1 is missing', verdict: 'more', lines,
  tickets: [{ title: 'Make line 1 true', body: 'Done when\n- it holds', line: 1 }] });

test('each judged line with no ticket stores its wait reason, and the app reads it with the lines', async () => {
  const { db, apply } = world();
  await apply(review([notMet(1), notMet(2, { waits: [1] }), notMet(3, { waits: 'owner' })]));
  assert.deepEqual(db.lines('G').map(l => [l.line, l.waits]), [[1, null], [2, [1]], [3, 'owner']]);
  const srv = createApi(db, { token: undefined }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const all = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets`)).json();
    const g = (Array.isArray(all) ? all : all.tickets).find(t => t.id === 'G');
    assert.deepEqual(g.lines.map(l => l.waits), [null, [1], 'owner']);
  } finally { srv.close(); }
});

test('a not met line with no ticket and no reason is sent back, and filed by the engine on the second miss', async () => {
  const { db, apply, sentBack } = world();
  const answer = review([notMet(1), notMet(2, { waits: [1] }), notMet(3)]);
  const err = await apply(answer).then(() => null, e => e);
  assert.match(String(err?.reask), /Line 3 is not met and has no ticket and no reason/);
  sentBack(err.reask);
  await apply(answer); // the redo
  const served = db.children('G').filter(k => !/^S\d$/.test(k.id)).map(k => [k.line].flat()[0]).sort();
  assert.deepEqual(served, [1, 3], 'line 3 got a ticket; line 2 waits on line 1');
});

test('a wait reason must name other lines of the outcome, or the owner', async () => {
  const { apply } = world();
  const err = await apply(review([notMet(1), notMet(2, { waits: [2, 9] }), notMet(3, { waits: 'later' })])).then(() => null, e => e);
  assert.match(String(err?.reask), /"waits"/);
});

test('a line record written before wait reasons still loads, with no reason', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-waits-'));
  try {
    const path = join(dir, 'of.db');
    const db = open(path);
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY });
    db.readLines('G', ['first', 'second']);
    db.close();
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE lines DROP COLUMN waits');
    raw.close();
    const again = open(path);
    assert.deepEqual(again.lines('G').map(l => [l.line, l.waits]), [[1, null], [2, null]]);
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a database with the old typed column takes it as the proof on the climb: the column, old proofs and old marks go', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-typed-'));
  try {
    const path = join(dir, 'of.db');
    const db = open(path);
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY });
    db.readLines('G', ['first', 'second', 'third']);
    db.close();
    const typed = { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'pull-request', repo: 'web', number: 1, select: 'field:count' }, readOn: 'anywhere' };
    const raw = new DatabaseSync(path);
    raw.exec('ALTER TABLE lines ADD COLUMN typed TEXT');
    const set = raw.prepare('UPDATE lines SET proof=?, typed=?, mark=? WHERE outcome=? AND line=?');
    set.run(JSON.stringify({ kind: 'Happen' }), JSON.stringify(typed), JSON.stringify({ state: 'late', count: 0, needed: 1, reason: 'no reading', since: 5 }), 'G', 1);
    set.run(JSON.stringify({ kind: 'Hold' }), null, JSON.stringify({ state: 'failed', count: 0 }), 'G', 2);
    set.run(JSON.stringify({ kind: 'Happen' }), JSON.stringify(typed), JSON.stringify({ state: 'needs proof', reason: 'waits', lock: 2 }), 'G', 3);
    raw.prepare(`UPDATE meta SET value=? WHERE key='version'`).run(String(SCHEMA_VERSION - 1));
    raw.prepare(`INSERT INTO alarms (key, ticket, text, first, last) VALUES ('prooffault:G:#1:row:x', 'G', 'the proof text cannot be read', 1, 1)`).run();
    raw.close();
    const again = open(path);
    const lines = again.lines('G');
    assert.deepEqual(lines.map(l => [l.proof, l.mark]), [
      [typed, { state: 'waiting', reason: 'no reading', since: 5 }],
      [null, null],
      [typed, { state: 'locked', reason: 'waits', lock: 2 }]]);
    assert.ok(lines.every(l => !('typed' in l)), 'the typed column is gone');
    assert.deepEqual(again.alarms('G').filter(a => a.key.startsWith('prooffault:')), [], 'the old system\'s alarms go');
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a line whose ticket is left out for an open owner pick waits on the owner', async () => {
  const db = open(':memory:');
  const { code } = builtins({ tracker: local({ db }) });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY, created: 0 }); // old data: lines with no proof (src/line-proof.mjs)
  db.upsertTicket({ id: 'AUD', source: 's', parent: 'G', job: 'build', intent: 'open' });
  ask(db, 'AUD', { need: { kind: 'ticket' }, text: 'The audit found 1 thing. Pick the ones to fix.', multi: true, picks: [{ key: 'a', label: 'A', text: 'x' }], choices: ['A', 'None of these'], suggestion: 'A', evidence: ['e'] });
  const review = { verdict: 'more', lines: [notMet(1), notMet(2), { line: 3, result: 'met' }],
    tickets: [{ title: 'Write the page', line: 1 }, { title: 'Fix what the owner picks', line: 2, blockedBy: ['AUD'] }] };
  const out = await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review } });
  assert.equal(out.verdict, 'more');
  assert.deepEqual(db.lines('G').map(l => l.waits), [null, 'owner', null]);
});

// Eight outcomes asked the owner "Review this outcome again?" in 48 hours; each review said more because a line waited on work
// outside the outcome, and each answer was Review again (2026-12-12). The review is sent back once first.
test('a review that says more with no ticket and every line met is sent back once, then asks the owner', async () => {
  const met = line => ({ line, result: 'met', value: 'yes', evidence: 'merged' });
  const { db, apply, sentBack } = world();
  const answer = { status: 'done', result: 'line 3 waits on another outcome', verdict: 'more', lines: [met(1), met(2), met(3)] };
  const err = await apply(answer).then(() => null, e => e);
  assert.match(String(err?.reask), /every line you judged is met/);
  assert.deepEqual(db.entries('G', 'question').map(q => q.body.text), [], 'not asked before the send-back');
  sentBack(err.reask);
  const out = await apply(answer);
  assert.equal(out.verdict, 'ask');
  assert.deepEqual(db.entries('G', 'question').map(q => q.body.text), ['Review this outcome again?'], 'asked once, after the send-back');
});
