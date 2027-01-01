// A new Done-when line's own proof (src/line-proof.mjs): which lines get one, what it is, and that it judges the line end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ownProof, isOwnProof, readLineWork, newLines, lineQuery } from '../src/line-proof.mjs';
import { proofsFaults, titleOnlyQuestion, writeProofs } from '../src/proof-write.mjs';
import { fingerprint } from '../src/proof-print.mjs';
import { scratch } from '../src/proof-scenarios.mjs';
import { MINUTE, HOUR } from '../src/time.mjs';

const T0 = Date.UTC(2026, 11, 20, 15);
const body = lines => `## Done when\n${lines.map(t => `- ${t}`).join('\n')}`;
const store = (clock = { now: T0 }) => open(':memory:', { now: () => clock.now });
const outcome = (db, id, lines, more = {}) => db.upsertTicket({ id, source: 's', job: 'review', intent: 'open', title: `Goal ${id}`, body: body(lines), ...more });

test('a new line gets its own judged proof: target yes, ticket done, a question beyond its title, evidence code can read', () => {
  const db = store();
  outcome(db, 'G', ['Posts show their reads [reads]', 'The page loads fast']);
  for (const l of db.lines('G')) {
    assert.ok(isOwnProof(l.proof), `line ${l.line} has no own proof`);
    assert.equal(l.proof.target, 'yes');
    assert.deepEqual(l.proof.trigger, { type: 'event', event: 'ticket-done' });
    assert.equal(titleOnlyQuestion(l.proof.source.question, l.text), false);
    assert.ok(l.proof.source.evidence.length >= 1 && l.proof.source.evidence.length <= 2);
  }
  assert.deepEqual(proofsFaults(db.lines('G').map(l => ({ line: l.line, proof: l.proof })), db.lines('G'), { standard: true }), []);
  db.close();
});

test('every write path of a new line is covered: an added line, a line first read from the tracker', () => {
  const db = store();
  outcome(db, 'G', ['One [one]']);
  db.upsertTicket({ id: 'G', source: 's', body: body(['One [one]', 'Two [two]']) });
  assert.ok(isOwnProof(db.lines('G')[1].proof), 'an added line has no proof');
  db.upsertTicket({ id: 'T', source: 'linear', job: 'review', intent: 'open', title: 'From the tracker', body: body(['Synced']), created: T0 - MINUTE });
  assert.ok(isOwnProof(db.lines('T')[0].proof), 'a line first read from the tracker has no proof');
  db.close();
});

test('newLines: old lines stay without a proof, new ones get one, and a rewrite of an unproofed line holds the write', () => {
  const now = T0, ticket = { intent: 'open', stage: 'todo', created: now };
  const row = (line, text, extra = {}) => ({ line, text, key: null, proof: null, removed: null, ...extra });
  const old = [row(1, 'Old line')];
  // Read again with the same line: nothing new.
  assert.deepEqual(newLines({ old, next: [{ ...row(1, 'Old line'), was: old[0] }], seen: null, ticket, now }).fresh, []);
  // A line added beside it: only that one.
  assert.deepEqual(newLines({ old, next: [{ ...row(1, 'Old line'), was: old[0] }, row(2, 'Added')], seen: null, ticket, now }).fresh, [2]);
  // The old line reworded with no key: it is dropped and a new title comes, so nothing in that write gets a proof.
  assert.deepEqual(newLines({ old, next: [row(1, 'Old line, reworded')], seen: null, ticket, now }).fresh, []);
  // A line the outcome had before, dropped and written again: never new.
  assert.deepEqual(newLines({ old: [], next: [row(1, 'Old line')], seen: ['t:old line'], ticket, now }).fresh, []);
  // An outcome made long before its first read (an old tracker outcome a new store reads): none.
  assert.deepEqual(newLines({ old: [], next: [row(1, 'X')], seen: null, ticket: { ...ticket, created: now - 3 * 24 * HOUR }, now }).fresh, []);
  // A waived line, a closed outcome and a build ticket's own list: none.
  assert.deepEqual(newLines({ old: [], next: [row(1, 'X', { removed: { by: 'owner' } })], seen: null, ticket, now }).fresh, []);
  assert.deepEqual(newLines({ old: [], next: [row(1, 'X')], seen: null, ticket: { ...ticket, intent: 'closed' }, now }).fresh, []);
  assert.deepEqual(newLines({ old: [], next: [row(1, 'X')], seen: null, ticket: { ...ticket, parent: 'G', job: 'build' }, now }).fresh, []);
  // A dropped line that had a proof does not hold new lines.
  assert.deepEqual(newLines({ old: [row(1, 'Had one', { proof: {} })], next: [row(1, 'New one')], seen: null, ticket, now }).fresh, [1]);
});

test('an old stored line with no proof keeps none when its outcome is written again', () => {
  const db = store();
  outcome(db, 'G', ['Kept [kept]']);
  // Old data: the line has no proof, and the store has no record of the outcome's lines.
  db.raw.prepare("UPDATE lines SET proof=NULL WHERE outcome='G'").run();
  db.kvDelete('linesseen:G');
  db.upsertTicket({ id: 'G', source: 's', body: body(['Kept [kept]']) });
  assert.equal(db.lines('G')[0].proof, null, 're-read gave an old line a proof');
  db.upsertTicket({ id: 'G', source: 's', body: body(['Kept, reworded [kept]']) });
  assert.equal(db.lines('G')[0].proof, null, 'a reworded old line got a proof');
  db.upsertTicket({ id: 'G', source: 's', body: '' });
  db.upsertTicket({ id: 'G', source: 's', body: body(['Kept, reworded [kept]']) });
  assert.equal(db.lines('G')[0].proof, null, 'an old line dropped and written again got a proof');
  db.close();
});

test('a writer that gives a proof after the engine made one replaces it, and no loosening is asked', () => {
  const db = store();
  outcome(db, 'G', ['Reads [reads]']);
  const typed = { target: { comparison: '>=', number: 3, unit: 'count' }, window: null, trigger: { type: 'clock', every: 1, unit: 'days' }, source: { type: 'web-page', url: 'https://example.test/r', read: 'reads', select: 'field:n' }, readOn: 'anywhere' };
  assert.equal(writeProofs(db, 'G', [{ line: 1, proof: typed }]), 1);
  assert.equal(db.lines('G')[0].proof.source.type, 'web-page');
  db.close();
});

test('the board reader gives the line\'s tickets and merged pull requests, and its fingerprint moves when one is done', async () => {
  const db = store();
  outcome(db, 'G', ['Reads [reads]']);
  db.upsertTicket({ id: 'G-1', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', title: 'Build reads', line: 1 });
  const l = db.lines('G')[0], q = lineQuery('G', l), ctx = { boardQuery: x => readLineWork(db, x) };
  assert.deepEqual(JSON.parse(readLineWork(db, q)).tickets.map(t => [t.ticket, t.done]), [['G-1', false]]);
  const before = await fingerprint(l.proof.source, ctx);
  assert.ok(before);
  db.upsertTicket({ id: 'G-1', source: 's', intent: 'closed' });
  db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'G-1', payload: { repo: 'o/r', number: 7 } });
  const got = JSON.parse(readLineWork(db, q)).tickets[0];
  assert.equal(got.done, true);
  assert.deepEqual(got.merged, [{ repo: 'o/r', number: 7 }]);
  assert.notEqual(await fingerprint(l.proof.source, ctx), before);
  assert.throws(() => readLineWork(db, 'line-work:G:nope'), /no Done-when line/);
  db.close();
});

test('the own proof judges its line: read when the last ticket is done, a miss files work, read again when that work is done', async () => {
  let answer = 0;
  const w = scratch({ seed: false, read: () => ({ value: answer }), why: () => [{ line: 1, pick: 'work', reason: 'the reads are not shown yet', ticket: { title: 'Show the reads', body: 'The page hides them.\n\nDone when:\n- They show' } }] });
  outcome(w.db, 'G', ['Posts show their reads [reads]']);
  w.db.upsertTicket({ id: 'G-s1', source: 's', parent: 'G', outcome: 'G', job: 'build', intent: 'open', repo: 'r', line: 1, title: 'Build line 1' });
  w.db.judgeLines('G', 'r0', [{ line: 1, state: 'wait', next: null, value: '0', method: 'scratch' }]);
  assert.ok(isOwnProof(w.line().proof));
  await w.pass();
  await w.later(2 * HOUR);
  assert.equal(w.reads().length, 0, 'the proof was read while its ticket was open');
  w.db.upsertTicket({ id: 'G-s1', source: 's', intent: 'closed' });
  await w.later(MINUTE);
  assert.equal(w.reads().length, 1, 'the proof was not read when the last ticket was done');
  assert.equal(w.whys().length, 1, 'the miss did not reach the why step');
  const [t, ...more] = w.filedWork();
  assert.ok(t && !more.length && [t.line].flat().includes(1), `the why step did not file one ticket under the line (${w.filedWork().length})`);
  assert.match(w.filedWork()[0].title, /^Show the reads/);
  assert.equal(w.db.lines(t.id).every(l => !l.proof), true, 'a build ticket\'s own Done-when list got a proof');
  await w.later(2 * HOUR);
  assert.equal(w.reads().length, 1, 'the proof was read while the filed work was open');
  answer = 1;
  w.db.upsertTicket({ id: t.id, source: 's', intent: 'closed' });
  await w.later(MINUTE);
  assert.equal(w.reads().length, 2, 'the proof was not read again when the filed work was done');
  assert.equal(w.db.checkIns('G', 1).at(-1)?.value, 1);
  w.db.close();
});
