// A run that waited more than 48 hours is let go (src/old-waits.mjs). Each test makes a waiting run and moves the clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { time, question } from '../src/until.mjs';
import { ask, answer } from '../src/questions.mjs';
import { restartCheck } from '../src/restart-gate.mjs';
import { takeInstructions } from '../src/questions.mjs';
import { oldWaitCheck, oldWaitParts, oldWaitCount, LIMIT_MS, HOUR, askKey } from '../src/old-waits.mjs';
import { orphanPick } from '../src/runner.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent' }] };
const SID = 'build/make';

function world() {
  let t = 1_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W-1', source: 'local', title: 'Wait a long time', job: 'build', intent: 'open', repo: 'app' });
  const w = { db, add: ms => (t += ms), saved: [], asked: [], failSave: false };
  w.wait = (output, run = 'W-1#1') => {
    assert.ok(db.startRun({ id: run, ticket: 'W-1', job: 'build', lane: 'x', ttl: 60_000, runbook: BUILD }));
    db.setStep(run, SID, 'waiting', output);
    assert.ok(db.moveRun(run, ['running'], 'waiting'));
    return run;
  };
  w.save = async r => {
    if (w.failSave) return false;
    w.saved.push(r.id);
    db.addEntry({ ticket: r.ticket, kind: 'saved', key: `saved:${r.id}:${w.saved.length}`, body: { run: r.id, whole: true } });
    return true;
  };
  w.check = (readers = {}) => oldWaitCheck(db, { readers, save: w.save });
  return w;
}
const far = db => time(db.now() + 400 * HOUR);

test('a run that waits on a question past 48 hours ends with its work saved; the question stays; the answer starts a new run with the answer', async () => {
  const w = world(), { db } = w;
  const round = ask(db, 'W-1', { need: { kind: 'step', step: SID }, quoted: true, class: 'owner', text: 'Which name?', choices: [{ label: 'Red', description: 'uses red' }], suggestion: 'Red', evidence: 'x' });
  w.wait({ asked: round, question: 'Which name?', until: question('W-1', round) });
  w.add(47 * HOUR);
  assert.equal((await w.check()).ended.length, 0, 'before 48 hours nothing ends');
  w.add(2 * HOUR);
  const out = await w.check();
  assert.deepEqual(out.ended, ['W-1#1']);
  const run = db.run('W-1#1');
  assert.equal(run.state, 'cancelled');
  assert.equal(run.withdrawn_by, 'age');
  assert.ok(db.entries('W-1', 'saved').some(e => e.body.whole && e.body.run === 'W-1#1'), 'the work is saved');
  assert.ok(db.entries('W-1', 'saved').at(-1).at >= db.entries('W-1', 'stopped').at(-1).at, 'a save follows the cut');
  assert.equal(db.openQuestion('W-1')?.round, round, 'the question stays');
  assert.equal(db.kv(askKey('W-1#1')), 'kept');
  assert.equal(w.asked.length, 0, 'nothing is asked twice');
  assert.equal((await w.check()).ended.length, 0);
  answer(db, 'W-1', { round, choice: 'Red' });
  const t = db.ticket('W-1');
  assert.equal(restartCheck(db, t, {}).ok, true, 'the answer starts the ticket again');
  assert.equal(restartCheck(db, t, {}).rule, 'f');
  const given = takeInstructions(db, 'W-1', 'W-1#2', SID);
  assert.equal(given.length, 1, 'a new run takes the answer as the instruction');
  assert.match(given[0], /Red/);
});

test('a second wait opened before 48 hours does not reset the age', async () => {
  const w = world(), { db } = w;
  w.wait({ look: 1, until: far(db) });
  await w.check();
  w.add(30 * HOUR);
  assert.ok(db.moveRun('W-1#1', ['waiting'], 'cancelled', { reason: 'withdrawn', by: 'order', stop: { reason: 'order', on: [] } }));
  w.wait({ look: 2, until: far(db) }, 'W-1#2');
  await w.check();
  w.add(19 * HOUR);
  const out = await w.check();
  assert.deepEqual(out.ended, ['W-1#2'], '49 hours after the first wait the new wait is let go');
});

test('a change by a person starts the age again', async () => {
  const w = world(), { db } = w;
  w.wait({ look: 1, until: far(db) });
  await w.check();
  w.add(40 * HOUR);
  db.addEntry({ ticket: 'W-1', kind: 'note', key: 'n:1', body: { text: 'a person wrote this' } });
  await w.check();
  w.add(40 * HOUR);
  assert.equal((await w.check()).ended.length, 0, '40 hours after his note is not yet 48');
});

test('a pick question: the picks are filed once, by the path an unanswered pick question takes', async () => {
  const w = world(), { db } = w;
  const round = ask(db, 'W-1', { need: { kind: 'ticket' }, quoted: true, class: 'owner', picks: [{ key: 'a', title: 'A', text: 'A' }], text: 'Pick the fixes', choices: [{ label: 'A', description: 'a' }], suggestion: 'A', evidence: 'x' });
  w.wait({ picks: { round, out: { findings: [{ key: 'a' }] } }, asked: round, until: question('W-1', round) });
  w.add(49 * HOUR);
  assert.equal((await w.check()).ended.length, 1);
  assert.equal(db.openQuestion('W-1')?.round, round, 'the pick question stays');
  const held = orphanPick(db, 'W-1', 'W-1#2');
  assert.equal(held?.round, round, 'a new run takes it over and files the picks');
  assert.equal(w.asked.length, 0);
});

test('a wait for a still-open ticket goes on waiting for it, with no end and no question', async () => {
  const w = world(), { db } = w;
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'Other', job: 'build', intent: 'open', repo: 'app' });
  w.wait({ look: 1, thing: { type: 'ticket', id: 'B-1' }, until: far(db) });
  w.add(50 * HOUR);
  const out = await w.check();
  assert.deepEqual([out.ended.length, out.asked.length, out.kept], [0, 0, 1]);
  assert.equal(db.runsIn('waiting').length, 1, 'the run keeps waiting');
  assert.equal(db.openQuestion('W-1'), null);
});

test('a long wait on a thing that is not a ticket ends, asks nothing and starts again by rule', async () => {
  const w = world(), { db } = w;
  w.wait({ look: 1, thing: { type: 'repository', repo: 'app' }, until: far(db) });
  w.add(50 * HOUR);
  const out = await w.check();
  assert.deepEqual([out.ended.length, out.asked.length, out.closed.length], [1, 0, 1]);
  assert.equal(w.asked.length, 0);
  assert.equal(db.openQuestion('W-1'), null);
  assert.match(db.entries('W-1', 'note').find(e => String(e.key).startsWith('oldwait:closed:')).body.text, /starts again from its saved work/);
  assert.equal((await w.check()).closed.length, 0, 'once');
});

test('a wait for a time only asks nothing: the ticket starts again from its saved work', async () => {
  const w = world(), { db } = w;
  w.wait({ look: 1, until: far(db) });
  w.add(50 * HOUR);
  const out = await w.check();
  assert.deepEqual([out.ended, out.asked, out.closed.length], [['W-1#1'], [], 1]);
  assert.equal(db.openQuestion('W-1'), null);
  assert.equal(restartCheck(db, db.ticket('W-1'), {}).ok, true, 'it may start again');
  assert.equal(oldWaitParts(db).unfinished, 0, 'and it counts as let go whole');
  await w.check();
  assert.equal(db.entries('W-1', 'note').filter(e => String(e.key).startsWith('oldwait:closed:')).length, 1, 'once');
});

test('a long wait on a ticket that closes meanwhile ends and the ticket starts again, with no question', async () => {
  const w = world(), { db } = w;
  db.upsertTicket({ id: 'B-1', source: 'local', title: 'Other', job: 'build', intent: 'open', repo: 'app' });
  w.wait({ look: 1, thing: { type: 'ticket', id: 'B-1' }, until: far(db) });
  w.add(50 * HOUR);
  assert.equal((await w.check()).ended.length, 0, 'kept while B-1 is open');
  db.upsertTicket({ id: 'B-1', source: 'local', intent: 'closed' }, { by: 'engine' });
  const out = await w.check();
  assert.deepEqual([out.ended.length, out.asked.length, out.closed.length], [1, 0, 1]);
  assert.equal(db.openQuestion('W-1'), null);
  assert.equal(db.entries('W-1', 'answer').length, 0, 'no answer in his name');
  assert.ok(db.entries('W-1', 'note').some(e => e.key.startsWith('oldwait:closed:')));
});

test('a run that waits for its open green pull request is kept; a closed, failing or conflicted one is let go', async () => {
  for (const [v, let_go] of [[{ state: 'open', failing: false, conflicting: false }, false], [{ state: 'closed' }, true], [{ state: 'open', failing: true }, true], [{ state: 'open', conflicting: true }, true]]) {
    const w = world(), { db } = w;
    db.setMeta?.(`pr:W-1#1`, '7');
    w.wait({ thing: { type: 'pull-request', repo: 'app', number: 7 }, until: { kind: 'event', events: ['pr.merged'], at: null, recheck: true } });
    db.meta('pr:W-1#1', '7');
    w.add(60 * HOUR);
    const out = await w.check({ prHealth: async () => v });
    assert.equal(out.ended.length, let_go ? 1 : 0, JSON.stringify(v));
    if (!let_go) assert.equal(out.kept, 1);
  }
});

test('a save that fails leaves the run waiting and is tried again after 10 minutes, not at each pass', async () => {
  const w = world(), { db } = w;
  w.wait({ look: 1, until: far(db) });
  w.add(60 * HOUR);
  w.failSave = true;
  const out = await w.check();
  assert.equal(out.failed, 1);
  assert.equal(db.run('W-1#1').state, 'waiting');
  w.failSave = false;
  assert.equal((await w.check()).ended.length, 0, 'not tried again within 10 minutes');
  w.add(11 * 60_000);
  assert.equal((await w.check()).ended.length, 1);
});

test('no old waits: nothing is done', async () => {
  const w = world();
  const out = await w.check();
  assert.deepEqual([out.ended.length, out.asked.length, out.closed.length], [0, 0, 0]);
});

test('stops --old-waits: each part from stored rows', async () => {
  const w = world(), { db } = w;
  assert.equal(oldWaitParts(db).idle, 1, 'the check never ran');
  w.wait({ look: 1, until: far(db) });
  await w.check();
  assert.equal(oldWaitCount(db, db.now()), 0);
  w.add(LIMIT_MS + HOUR);
  assert.equal(oldWaitParts(db).waiting, 1, 'a wait over 48 hours that was not let go');
  assert.equal(oldWaitParts(db).idle, 0 + (db.now() - Number(db.kv('oldwait:check')) > 2 * HOUR ? 1 : 0));
  await w.check();
  assert.equal(oldWaitParts(db).waiting, 0);
  assert.equal(oldWaitParts(db).unfinished, 0);
  // a run ended by age with no whole save
  const x = world();
  x.wait({ look: 1, thing: { type: 'repository', repo: 'app' }, until: far(x.db) });
  x.add(LIMIT_MS + HOUR);
  await x.check();
  x.db.raw.prepare(`DELETE FROM entries WHERE kind='saved'`).run();
  assert.equal(oldWaitParts(x.db).unfinished, 1, 'no whole saved entry');
  // an answered question, more than 1 hour ago, placed, no new run
  const round = ask(x.db, 'W-1', { need: { kind: 'ticket' }, quoted: true, class: 'owner', text: 'Which name?', choices: [{ label: 'Red', description: 'uses red' }], suggestion: 'Red', evidence: 'x' });
  x.add(1000);
  answer(x.db, 'W-1', { round, choice: 'Red' });
  x.db.addEntry({ ticket: 'W-1', kind: 'saved', key: 'saved:W-1#1:9', body: { run: 'W-1#1', whole: true } });
  x.add(2 * HOUR);
  assert.equal(oldWaitParts(x.db, x.db.now(), new Set(['W-1'])).notStarted, 1);
  assert.equal(oldWaitParts(x.db, x.db.now(), new Set()).notStarted, 0, 'the plan would not place it');
});
