// `outcome-factory questions` (the open list and its count) and `questions count --unneeded` (docs/reference/questions.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { ask, answer, settleUnneeded, UNNEEDED_FIRST, UNNEEDED_LAST } from '../src/questions.mjs';
import { question } from '../src/until.mjs';
import { createApi } from '../src/api.mjs';
import { openRows, rowsOfApi, formatRows, unneededCount } from '../src/question-counts.mjs';

const HOUR = 3_600_000;
const Q = (need, o = {}) => ({ need, text: 'Which way?', choices: [{ label: 'Left', description: 'It goes left.' }, { label: 'Right', description: 'It goes right.' }], suggestion: 'Left', evidence: ['e'], class: 'owner', ...o });
const world = () => { let t = 1_000_000; const db = open(':memory:', { now: () => ++t }); db.skew = ms => { t += ms; }; return db; };
const T = (id, o = {}) => ({ id, source: 'local', title: id, job: 'build', repo: 'web', ...o });
const ago = (db, ms) => db.skew(ms);

test('the list and its count change the moment a question is answered or closed', async () => {
  const db = world();
  for (const id of ['L-1', 'L-2', 'L-3']) db.upsertTicket(T(id));
  assert.equal(formatRows(openRows(db)), '0');
  const r1 = ask(db, 'L-1', Q({ kind: 'ticket' }));
  ask(db, 'L-2', Q({ kind: 'repository' }, { text: 'Which repo?' }));
  ask(db, 'L-3', Q({ kind: 'ticket' }));
  ago(db, 2 * HOUR + 5);
  let rows = openRows(db);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { ticket: 'L-1', round: 1, title: 'Which way?', held: 1, hours: 2 });
  let lines = formatRows(rows).split('\n');
  assert.equal(lines.at(-1), '3');
  assert.match(lines[1], /^L-2\t1\tWhich repo\?\t1\t2$/);
  // The same rows come from the running engine's open list.
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const api = async () => rowsOfApi(await (await fetch(`http://127.0.0.1:${srv.address().port}/api/questions?state=open`)).json(), db.now());
    assert.deepEqual(await api(), rows);
    // An answer takes its row out at once.
    assert.ok(answer(db, 'L-1', { round: r1, choice: 'Left' }));
    assert.equal(formatRows(openRows(db)).split('\n').at(-1), '2');
    assert.deepEqual(await api(), openRows(db));
    // A closed question (its repository was labelled) leaves too.
    db.upsertTicket(T('L-2', { repo: 'web' }));
    db.kv(UNNEEDED_FIRST, '1');
    assert.equal(settleUnneeded(db), 1);
    lines = formatRows(openRows(db)).split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^L-3\t/);
    assert.equal(lines.at(-1), '1');
    assert.deepEqual(await api(), openRows(db));
  } finally { srv.close(); }
});

// A world with the pass running now and one question stored with a need since it first ran: the base of 0.
const calm = () => {
  const db = world();
  db.upsertTicket(T('U-0'));
  db.kv(UNNEEDED_FIRST, String(db.now()));
  ask(db, 'U-0', Q({ kind: 'ticket' }));
  answer(db, 'U-0', { round: 1, choice: 'Left' });
  db.kv(UNNEEDED_LAST, String(db.now()));
  return db;
};
const noNeed = (db, id, o = {}) => { db.upsertTicket(T(id)); db.addEntry({ ticket: id, kind: 'question', round: 1, key: `q:${id}:1`, body: { text: 'Old?', choices: [], class: 'other', ...o } }); };

test('each part of --unneeded adds to the number', () => {
  const db = calm();
  assert.equal(unneededCount(db), 0);
  // 1. an open question with no stored need
  noNeed(db, 'U-1');
  assert.equal(unneededCount(db), 1);
  db.addEntry({ ticket: 'U-1', kind: 'qneed', key: 'qneed:U-1:1', body: { kind: 'ticket' } });
  assert.equal(unneededCount(db), 0, 'a stored need ends part 1');
  // 2. a question of need ticket that a failed step names
  db.upsertTicket(T('U-2'));
  assert.ok(db.startRun({ id: 'r-2', ticket: 'U-2', job: 'build', lane: 'main' }));
  db.setStep('r-2', 'build/make', 'failed', { error: 'x' });
  const r2 = ask(db, 'U-2', Q({ kind: 'ticket' }));
  assert.equal(unneededCount(db), 0, 'the step does not name the round yet');
  db.setStep('r-2', 'build/make', 'failed', { error: 'x', asked: r2 });
  assert.equal(unneededCount(db), 1, 'part 2 adds');
  // 2. an unstick marker names one too
  db.upsertTicket(T('U-3'));
  const r3 = ask(db, 'U-3', Q({ kind: 'ticket' }));
  db.addEntry({ ticket: 'U-3', kind: 'note', key: `unstick:U-3:${r3}:repo`, body: { text: 'Asked which repository' } });
  assert.equal(unneededCount(db), 2);
  // 3. asked over 10 minutes ago, its need is over now (the repository was labelled), but not before 10 minutes
  db.upsertTicket(T('U-4', { repo: null }));
  ask(db, 'U-4', Q({ kind: 'repository' }));
  db.upsertTicket(T('U-4', { repo: 'web' }));
  assert.equal(unneededCount(db), 2, 'under 10 minutes');
  ago(db, 11 * 60_000);
  db.kv(UNNEEDED_LAST, String(db.now()));
  assert.equal(unneededCount(db), 3, 'part 3 adds');
});

test('an owner question closed while its step still needs it adds; an answered, other-class, old or held one does not', () => {
  const db = calm();
  const closed = (id, cls, step = 'build/make') => {
    db.upsertTicket(T(id));
    assert.ok(db.startRun({ id: `r-${id}`, ticket: id, job: 'build', lane: 'main' }));
    db.setStep(`r-${id}`, 'build/make', 'failed', { error: 'x' });
    const round = ask(db, id, Q({ kind: 'step', step }, { class: cls }));
    db.addEntry({ ticket: id, kind: 'note', round, key: `settled:${id}:${round}`, body: { text: 'closed' } });
    assert.equal(db.openQuestion(id), null, 'the note closes it');
    return round;
  };
  closed('C-1', 'money');
  assert.equal(unneededCount(db), 1, 'a closed owner question whose step still fails adds');
  closed('C-2', 'other');
  assert.equal(unneededCount(db), 1, 'a class other adds nothing');
  // its step passed: the need is over, so closing it was right
  db.upsertTicket(T('C-3'));
  assert.ok(db.startRun({ id: 'r-C-3', ticket: 'C-3', job: 'build', lane: 'main' }));
  db.setStep('r-C-3', 'build/make', 'failed', { error: 'x' });
  const r3 = ask(db, 'C-3', Q({ kind: 'step', step: 'build/make' }, { class: 'money' }));
  db.addEntry({ ticket: 'C-3', kind: 'note', round: r3, key: `settled:C-3:${r3}`, body: { text: 'closed' } });
  db.setStep('r-C-3', 'build/make', 'done', {});
  assert.equal(unneededCount(db), 1, 'a passed step ends the need');
  // an old closing (over 24 hours) is out of the window
  ago(db, 25 * HOUR);
  db.kv(UNNEEDED_LAST, String(db.now()));
  assert.equal(unneededCount(db), 0, 'older than 24 hours');
  // not counted when the ticket is held by another open question
  const r4 = closed('C-4', 'money');
  db.addEntry({ ticket: 'C-4', kind: 'question', round: r4 + 1, key: `q:C-4:${r4 + 1}`, body: { text: 'Again?', choices: [], class: 'other', need: { kind: 'ticket' } } });
  assert.ok(db.openQuestion('C-4'));
  assert.equal(unneededCount(db), 0, 'another open question holds the ticket');
});

test('with no open question, a need stored earlier and a recent closing pass, it prints 0; a stale pass or no stored need adds 1', () => {
  const db = calm();
  assert.deepEqual(openRows(db), []);
  assert.equal(unneededCount(db), 0);
  ago(db, 11 * 60_000);
  assert.equal(unneededCount(db), 1, 'the pass did not run in the last 10 minutes');
  db.kv(UNNEEDED_LAST, String(db.now()));
  assert.equal(unneededCount(db), 0);
  const bare = world();
  bare.kv(UNNEEDED_FIRST, String(bare.now()));
  bare.kv(UNNEEDED_LAST, String(bare.now()));
  assert.equal(unneededCount(bare), 1, 'no question since the first pass stores a need');
  assert.equal(unneededCount(world()), 1, 'the pass never ran');
});

test('the command prints the number from the database, and one it cannot read prints none and exits 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qunneeded-'));
  const run = cfg => spawnSync(process.execPath, ['bin/of.mjs', 'questions', 'count', '--unneeded', '--config', cfg], { encoding: 'utf8' });
  open(join(dir, 'good.db')).close();
  writeFileSync(join(dir, 'good.json'), JSON.stringify({ db: 'good.db' }));
  const ok = run(join(dir, 'good.json'));
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), '1', 'the pass never ran here');
  writeFileSync(join(dir, 'bad.db'), 'this is not a database, it is plain text that sqlite cannot open as one'.repeat(40));
  writeFileSync(join(dir, 'bad.json'), JSON.stringify({ db: 'bad.db' }));
  const bad = run(join(dir, 'bad.json'));
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout.trim(), '');
  assert.match(bad.stderr, /cannot read the database/);
});
