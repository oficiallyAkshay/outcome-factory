// One record for each stop that needs the owner: its kind and the owner's class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun } from '../src/runner.mjs';
import { answer } from '../src/questions.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApi } from '../src/api.mjs';

const failing = (err, rules = {}) => ({
  runbooks: { bad: { id: 'bad', steps: [{ id: 'a', kind: 'code', run: 'boom' }] } },
  code: { boom: () => { throw err; } }, waits: {}, adapters: {}, rules,
  policy: { unknownTries: 0 }, // the stop record is the subject: the reruns of a break with no cause found are off
});
async function stop(db, id, engine) {
  if (!db.ticket(id)) db.upsertTicket({ id, source: 'test', job: 'bad' });
  const run = `${id}#${db.runsOf(id).length + 1}`;
  db.startRun({ id: run, ticket: id, job: 'bad' });
  await executeRun(db, run, engine);
  if (!db.openQuestion(id)) return; // a failure outside the owner's classes is held and asks nothing
  // A failure asks first (src/failure.mjs); only Drop it stops the ticket and writes the stop record.
  answer(db, id, { round: db.openQuestion(id).round, choice: 'Drop it' });
  db.moveRun(run, ['waiting'], 'running', { claimUntil: db.now() + 60_000 });
  await executeRun(db, run, engine);
}

test('a stop has a typed kind and the owner\'s class from the config list', async () => {
  const db = open(':memory:');
  await stop(db, 'T-1', failing(Object.assign(new Error('a push the remote refused'), { kind: 'refused', class: 'security' })));
  await stop(db, 'T-3', failing(Object.assign(new Error('spend'), { class: 'money' }), { classes: ['money', 'other'] }));
  // A class outside the list is other: it is held with an alarm and never asked, so it stops nothing.
  await stop(db, 'T-2', failing(Object.assign(new Error('odd'), { class: 'weather' })));
  assert.equal(db.openQuestion('T-2'), null);
  assert.equal(db.alarms().filter(a => a.key.startsWith('engine:stuck:T-2:')).length, 1);
  const last = id => db.entries(id, 'finding').at(-1).body;
  assert.deepEqual([last('T-1').kind, last('T-1').class], ['refused', 'security']);
  assert.equal(last('T-3').class, 'money', 'an install gives its own list');
});

test('one alert per ticket and kind: a repeat stop updates its comment, never duplicates it', async () => {
  const comments = new Map(); // id -> body
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body), v = b.variables, headers = new Headers({ 'x-ratelimit-requests-remaining': '1000' });
    let data;
    if (/commentCreate/.test(b.query)) {
      if (comments.has(v.id)) return new Response(JSON.stringify({ errors: [{ message: 'duplicate key' }] }), { status: 200, headers });
      comments.set(v.id, v.b); data = { commentCreate: { success: true } };
    } else if (/commentUpdate/.test(b.query)) { comments.set(v.id, v.b); data = { commentUpdate: { success: true } }; }
    else if (/comment\(id/.test(b.query)) data = { comment: comments.has(v.id) ? { id: v.id } : null };
    else data = { workflowStates: { nodes: [] } };
    return new Response(JSON.stringify({ data }), { status: 200, headers });
  };
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'linear', job: 'bad' });
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start', states: { out: { stopped: null } } });
  const stopWith = async (n, kind, error) => {
    db.addEntry({ ticket: 'T-1', kind: 'finding', body: { kind, class: 'other', error } });
    db.addEntry({ ticket: 'T-1', kind: 'stage', body: { stage: 'stopped' }, key: `stage:T-1:stopped:${n}` });
    await t.push(db);
  };
  await stopWith(1, 'fatal', 'first');
  await stopWith(2, 'fatal', 'second');
  assert.equal(comments.size, 1, 'the same kind on the same ticket is one alert');
  assert.match([...comments.values()][0], /second/, 'the repeat updates the alert');
  await stopWith(3, 'refused', 'third');
  assert.equal(comments.size, 2, 'another kind is its own alert');
});

test('the stats list the stopped tickets with their stop kind and class', async () => {
  const db = open(':memory:');
  await stop(db, 'T-1', failing(Object.assign(new Error('no'), { kind: 'refused', class: 'release' })));
  db.upsertTicket({ id: 'T-2', source: 'test', job: 'bad' });
  const srv = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }] }).listen(0);
  await once(srv, 'listening');
  const s = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/stats`)).json();
  srv.close();
  assert.deepEqual(s.stopped, [{ id: 'T-1', kind: 'refused', class: 'release', error: 'no' }]);
});
