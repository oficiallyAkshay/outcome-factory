// Every question the engine raises has a plain body above its choices. A repeat failure once put the tool's raw error in its title
// ("This keeps breaking: gh exited 1: ...") and wrote no body, and an audit pick wrote picks and evidence but no body.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { ask } from '../src/questions.mjs';
import { askFailure, failureQuestion } from '../src/failure.mjs';
import * as picks from '../src/picks.mjs';

const { pickQuestion } = picks;

const RAW = "gh exited 1: GraphQL: This branch can't be rebased (mergePullRequest)";
const plain = (q, where) => {
  assert.ok(typeof q.body === 'string' && q.body.trim().length > 0, `${where}: a body`);
  assert.ok(!q.text.includes('gh exited') && !q.text.includes('GraphQL'), `${where}: no raw tool error in the title: ${q.text}`);
};

test('a repeat-failure question has a whole plain title and a body; the raw error is evidence', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'K-17', source: 's', job: 'build', intent: 'open' });
  db.startRun({ id: 'r1', ticket: 'K-17', job: 'build' });
  await askFailure(db, { ticket: 'K-17', run: 'r1', sid: 'merge', error: RAW, kind: 'fatal', class: 'owner' });
  const q = db.openQuestion('K-17').body;
  plain(q, 'repeat failure');
  assert.equal(q.text, 'A step of K-17 keeps failing: what next?');
  assert.match(q.body, /Try again/);
  assert.match(q.body, /Drop it/);
  assert.ok(q.evidence.some(e => e.includes(RAW)), 'the raw error is in the evidence');
});

test('an agent that could not finish also gets a body', () => {
  plain(failureQuestion({ failed: { reason: 'the API has no such endpoint' }, error: 'x' }), 'agent failure');
});

test('a pick question has a one-line body above its choices, first asked or asked again', () => {
  const findings = [{ key: 'a', title: 'Slow start', text: 'The app takes 9 seconds to start.' }];
  for (const again of [false, true]) {
    const q = pickQuestion(findings, { again });
    plain(q, again ? 'pick asked again' : 'pick');
    assert.ok(!q.body.split('\n').some(l => !l.trim()));
  }
});

test('an open question asked with no body gets one in its view, and its raw error leaves the title', () => {
  const db = open(':memory:');
  for (const id of ['P', 'F', 'B', 'G']) db.upsertTicket({ id, source: 's', job: 'build', intent: 'open' });
  const pick = pickQuestion([{ key: 'a', title: 'Slow start', text: 'The app takes 9 seconds to start.' }]);
  ask(db, 'P', { need: { kind: 'ticket' }, ...pick, body: null });
  ask(db, 'F', { need: { kind: 'ticket' }, text: `This keeps breaking: ${RAW}`, choices: [{ label: 'Try again' }, { label: 'Drop it' }], suggestion: 'Try again', evidence: [RAW], quoted: true });
  ask(db, 'B', { need: { kind: 'ticket' }, text: 'Keep it?', body: 'It is kept.', choices: [{ label: 'Yes' }, { label: 'No' }], suggestion: 'Yes', evidence: ['e'], quoted: true });
  ask(db, 'G', { need: { kind: 'ticket' }, text: 'Keep the old name?', choices: [{ label: 'Yes' }, { label: 'No' }], suggestion: 'Yes', evidence: ['e'], quoted: true });
  assert.equal(db.openQuestion('P').body.body, undefined);
  assert.equal(picks.backfillBodies(db), 3);
  plain(db.openQuestion('P').body, 'old pick');
  plain(db.openQuestion('F').body, 'old failure');
  assert.equal(db.openQuestion('F').body.text, 'A step of F keeps failing: what next?');
  assert.equal(db.openQuestion('B').body.body, 'It is kept.', 'a question with a body is left as it is');
  assert.equal(db.openQuestion('G').body.body, 'The engine suggests: Yes.');
  assert.equal(picks.backfillBodies(db), 0, 'safe to run at every start');
});
