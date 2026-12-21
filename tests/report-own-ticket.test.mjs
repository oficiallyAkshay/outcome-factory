// A replay of a build whose report step broke four times: the ticket came from the app (source 'ui'), so the Linear tracker
// holds no issue by its id, and the report comment was refused each time with "Argument Validation Error".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

// Linear's answer to a comment on an issue id it does not hold.
const refusing = calls => async (url, init) => {
  calls.push(JSON.parse(init.body).query);
  return new Response(JSON.stringify({ errors: [{ message: 'Argument Validation Error', extensions: { code: 'INVALID_INPUT' } }] }), { status: 400, headers: { 'content-type': 'application/json' } });
};

const runbook = { id: 'build', steps: ['make', 'push', 'pr', 'arm', 'merged'].map(id => ({ id, kind: 'code', run: 'shell' })).concat({ id: 'report', kind: 'code', run: 'tracker.comment' }) };

test('the report of an app ticket on a Linear engine stays on the ticket: the run ends done, nothing is asked', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'DL-0a1b2c3d4e', source: 'ui', title: 'Speed up a slow route', repo: 'sample-desk', job: 'build', intent: 'open' });
  const run = 'DL-0a1b2c3d4e#1-1';
  // The run record as it stood: every step before the report done.
  db.setStep(run, 'build/make', 'done', { status: 'done', prKind: 'fix', result: 'The callback makes 1 slow call instead of 3. Tests: 8/8 pass.', branch: 'of/DL-0a1b2c3d4e' });
  db.setStep(run, 'build/push', 'done', 'of/DL-0a1b2c3d4e');
  db.setStep(run, 'build/pr', 'done', 'https://github.com/example/sample-desk/pull/7');
  db.setStep(run, 'build/arm', 'done', 'armed');
  db.setStep(run, 'build/merged', 'done', true);
  const calls = [];
  const tracker = linear({ apiKey: 'test-key-not-real', team: 'OSS', fetchImpl: refusing(calls) });
  const adapters = { tracker };
  const out = await runJob(db, { run, runbook, ticket: db.ticket('DL-0a1b2c3d4e'), code: builtins(adapters).code, adapters });
  assert.equal(out.state, 'done', JSON.stringify(out));
  assert.equal(db.step(run, 'build/report').state, 'done');
  assert.equal(db.openQuestion('DL-0a1b2c3d4e'), null);
  assert.equal(calls.length, 0, 'no call to Linear for a ticket it does not hold');
  const kept = db.entries('DL-0a1b2c3d4e', 'finding').find(e => e.key === `report:${run}:report`);
  assert.match(kept?.body?.text ?? '', /1 slow call instead of 3/);
});

test('the report of a Linear ticket still goes to Linear', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-1', source: 'linear', title: 't', job: 'build', intent: 'open' });
  const seen = [];
  const adapters = { tracker: { name: 'linear', comment: async (id, text, key) => { seen.push([id, key]); } } };
  await builtins(adapters).code['tracker.comment']({ db, run: 'r1', ticket: db.ticket('OSS-1'), outputs: { make: { result: 'done' } }, step: { id: 'report' } });
  assert.deepEqual(seen, [['OSS-1', 'report:r1:report']]);
  assert.equal(db.entries('OSS-1', 'finding').length, 0);
});
