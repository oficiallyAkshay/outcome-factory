// One record for each stop that needs the owner: its kind and the owner's class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { executeRun, runJob } from '../src/runner.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { closeOutcome } from '../src/outcomes.mjs';

const failing = (err, adapters = {}) => ({
  runbooks: { bad: { id: 'bad', steps: [{ id: 'a', kind: 'code', run: 'boom' }] } },
  code: { boom: () => { throw err; } }, waits: {}, adapters,
});
async function stop(db, id, engine) {
  if (!db.ticket(id)) db.upsertTicket({ id, source: 'test', job: 'bad' });
  const run = `${id}#${db.runs(`ticket='${id}'`).length + 1}`;
  db.startRun({ id: run, ticket: id, job: 'bad' });
  await executeRun(db, run, engine);
}

test('a stop has a typed kind and the owner\'s class from the config list', async () => {
  const db = open(':memory:');
  await stop(db, 'T-1', failing(Object.assign(new Error('a push the remote refused'), { kind: 'refused', class: 'security' })));
  await stop(db, 'T-2', failing(Object.assign(new Error('odd'), { class: 'weather' })));
  await stop(db, 'T-3', failing(Object.assign(new Error('spend'), { class: 'cost' }), { classes: ['cost', 'other'] }));
  const last = id => db.entries(id, 'finding').at(-1).body;
  assert.deepEqual([last('T-1').kind, last('T-1').class], ['refused', 'security']);
  assert.deepEqual([last('T-2').kind, last('T-2').class], ['fatal', 'other'], 'a class outside the list is other');
  assert.equal(last('T-3').class, 'cost', 'an install gives its own list');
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
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, pushFrom: 'start', states: { out: { stopped: null } }, cursorFile: join(mkdtempSync(join(tmpdir(), 'of-')), 'c.json') });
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

test('every tracker write carries a stable key: a retried comment step or a retried create writes once', async () => {
  const sent = [];
  const tracker = { comment: async (id, text, key) => sent.push(key) };
  const { code } = builtins({ tracker });
  const ctx = { run: 'T-1#1', ticket: { id: 'T-1' }, outputs: {}, step: { id: 'report' } };
  await code['tracker.comment'](ctx);
  await code['tracker.comment'](ctx);
  assert.ok(sent[0] && sent[0] === sent[1], 'the same step writes with the same key');

  const made = new Map(); // id -> identifier
  const fetchImpl = async (url, init) => {
    const b = JSON.parse(init.body), v = b.variables, headers = new Headers({ 'x-ratelimit-requests-remaining': '1000' });
    const reply = data => new Response(JSON.stringify(data), { status: 200, headers });
    if (/teams\(/.test(b.query)) return reply({ data: { teams: { nodes: [{ id: 'team' }] } } });
    if (/issueCreate/.test(b.query)) {
      if (!v.input.id) return reply({ errors: [{ message: 'no key' }] });
      if (made.has(v.input.id)) return reply({ errors: [{ message: 'duplicate key' }] });
      made.set(v.input.id, `T-${made.size + 2}`);
      return reply({ data: { issueCreate: { issue: { id: v.input.id, identifier: made.get(v.input.id) } } } });
    }
    if (/issue\(id/.test(b.query)) {
      const ident = made.get(v.id) ?? [...made.values()].find(x => x === v.id) ?? (v.id === 'T-1' ? 'T-1' : null);
      return reply({ data: { issue: ident ? { id: v.id, identifier: ident, title: 'x', sortOrder: 0, updatedAt: '2026-12-01T00:00:00.000Z', state: { type: 'unstarted', name: 'Todo' }, labels: { nodes: [] }, children: { nodes: [] }, inverseRelations: { nodes: [] }, comments: { nodes: [] }, team: { key: 'T' } } : null } });
    }
    return reply({ data: {} });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl, cursorFile: join(mkdtempSync(join(tmpdir(), 'of-')), 'c.json') });
  const a = await t.create({ title: 'x', parent: 'T-1', key: 'made:T-1#1:0' });
  const b = await t.create({ title: 'x', parent: 'T-1', key: 'made:T-1#1:0' });
  assert.equal(made.size, 1, 'one issue');
  assert.equal(a.id, b.id, 'the retry returns the issue the first write made');
});

test('each engine fault is one keyed alarm record, and the outcome review reads it', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', job: 'review' });
  db.upsertTicket({ id: 'O-1-1', source: 'test', job: 'build', parent: 'O-1' });
  db.upsertTicket({ id: 'X-1', source: 'test', job: 'build', blockers: ['O-1'] });
  const tracker = { unblock: async () => { throw new Error('tracker down'); } };
  await closeOutcome(db, db.ticket('O-1'), { tracker });
  await closeOutcome(db, db.ticket('O-1'), { tracker });
  const alarms = db.entries('O-1', 'finding').filter(e => e.body.alarm);
  assert.equal(alarms.length, 1, 'the same fault twice is one record');
  assert.match(alarms[0].body.error, /tracker down/);
  db.alarm('O-1-1', 'event:k1', 'event ticket.upsert failed: bad payload');
  const read = builtins({}).code['outcome.children']({ db, ticket: db.ticket('O-1') });
  assert.deepEqual(read.find(c => c.id === 'O-1-1').alarms, ['event ticket.upsert failed: bad payload']);
});

test('a fix round with no change re-runs the failed jobs once instead of another fix round', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'b' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'b' });
  const reruns = [];
  const github = { conflicts: async () => false, checks: async () => ({ state: 'fail', failing: ['test'], pending: [] }), head: async () => 'abc', rerunFailed: async n => reruns.push(n) };
  const { code, waits } = builtins({ github });
  const runbook = { id: 'b', steps: [{ id: 'pr', kind: 'code', run: 'pr' }, { id: 'fix', kind: 'code', run: 'noop' }, { id: 'green', kind: 'wait', until: 'github.checks.green', onConflict: 'fix' }] };
  const go = () => runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), code: { ...code, pr: () => 'https://github.com/o/r/pull/7', noop: () => 'same' }, waits });
  assert.equal((await go()).redo, 'fix', 'the first failure on a head is a fix round');
  assert.equal((await go()).state, 'waiting', 'the same head failing after the round re-runs its failed jobs');
  assert.deepEqual(reruns, [7]);
  const third = await go();
  assert.equal(third.redo, 'fix', 'a re-run that fails again goes back to a fix round');
  assert.deepEqual(reruns, [7], 'the failed jobs are re-run once per head');
});

test('a billing refusal of CI stops the run with kind billing and class money, with no fix round', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'b' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'b' });
  const github = { conflicts: async () => false, checks: async () => ({ state: 'fail', failing: ['test'], pending: [] }), head: async () => 'abc',
    billing: async () => 'The job was not started because recent account payments have failed or your spending limit needs to be increased.' };
  const { code, waits } = builtins({ github });
  const runbook = { id: 'b', steps: [{ id: 'pr', kind: 'code', run: 'pr' }, { id: 'fix', kind: 'code', run: 'noop' }, { id: 'green', kind: 'wait', until: 'github.checks.green', onConflict: 'fix' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook, ticket: db.ticket('T-1'), code: { ...code, pr: () => 'https://github.com/o/r/pull/7', noop: () => 'x' }, waits });
  assert.deepEqual([res.state, res.kind, res.class], ['failed', 'billing', 'money']);
  assert.equal(db.entries('T-1', 'instruction').length, 0, 'no fix round: the agent cannot fix billing');
});
