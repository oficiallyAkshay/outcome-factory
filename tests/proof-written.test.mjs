// The planner writes a typed proof on a line merged code alone cannot prove, the review never judges a proof line, and a later review
// that finds such a line with no proof writes one through the one proof writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { plan, intake } from '../src/planner.mjs';
import { PROOF_ASK } from '../src/proof-typed.mjs';
import { composeIndex } from '../src/instructions.mjs';
import { shapeFaults, judgedRows } from '../src/watch.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';
import { holdReason } from '../src/router.mjs';

const T0 = Date.UTC(2026, 11, 1, 9);

test('the planner asks for a typed proof, and its line for a watched count carries one the writer takes', async () => {
  const prompts = [];
  const proof = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests', select: 'field:count' }, readOn: 'anywhere' };
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'Here is the plan.', lines: ['15 README pull requests are merged', 'The draft page is shown'], proofs: [{ line: 1, proof }] }); } };
  const r = await plan(agent, { message: 'Get 15 README pull requests merged' }, { jobs: ['build'] });
  assert.equal(r.status, 200);
  assert.ok(prompts[0].includes(PROOF_ASK), 'the one prompt text');
  assert.deepEqual(r.body.proofs, [{ line: 1, proof }]);
  assert.equal(r.body.lines[0], '15 README pull requests are merged', 'no proof text in a line');
  // A refused proof is dropped and named, so the person sees why.
  const bad = await plan({ complete: async () => JSON.stringify({ reply: 'x', lines: ['15 merged'], proofs: [{ line: 1, proof: { ...proof, window: { count: 3, unit: 'days' } } }] }) }, { message: 'x' }, { jobs: ['build'] });
  assert.equal(bad.body.proofs, undefined);
  assert.match(bad.body.refused.join(), /window\.reason: missing/);
  const chunks = await intake({ complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'ok', propose: { title: 't', lines: ['15 merged'], proofs: [{ line: 1, proof }] } }); } }, { messages: [{ role: 'user', parts: [{ type: 'text', text: 'x' }] }] });
  assert.ok(prompts[1].includes(PROOF_ASK), 'the intake asks with the same text');
  assert.deepEqual(chunks.find(c => c.toolName === 'proposeOutcome').input.proofs, [{ line: 1, proof }]);
});

test('the review prompt never judges or reads a proof line, and still asks for a typed proof on a line with none', () => {
  const md = composeIndex({ file: join(tmpdir(), 'none', 'index', 'review.md'), mode: 'whole', proof: PROOF_ASK }).text;
  const part = md.slice(md.indexOf('## Proof lines'), md.indexOf('## Line order'));
  assert.match(part, /never yours to judge or read: give no entry for it/);
  assert.match(part, /`addProof`/);
  assert.ok(part.includes(PROOF_ASK), 'the review asks with the one prompt text');
  assert.match(shapeFaults({ lines: [{ line: 2, result: 'met' }] }, 2)[0] ?? 'none', /none/);
  // A proof line's row is the engine's: it waits, with no next look, whatever the review said.
  const [row] = judgedRows({ lines: [{ line: 1, result: 'met', value: '9', next: 1440 }] }, [{ line: 1, proof: {}, due: T0 + 9e9 }], T0);
  assert.deepEqual([row.state, row.value, row.next], ['wait', null, null]);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('a line with no proof holds the review; a review answer that gives one writes its typed proof on the line, never in the text', async () => {
  const db = open(':memory:');
  const seen = [];
  const proof = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests', select: 'field:count' }, readOn: 'anywhere' };
  const answer = { status: 'done', result: 'line 1 needs a proof', verdict: 'wait',
    lines: [{ line: 1, result: 'wait', next: 1440, value: '9 merged', method: 'gh pr list', addProof: proof }, { line: 2, result: 'met', value: 'merged', evidence: 'e' }] };
  const adapters = { tracker: local({ db }), agent: { run: ctx => { seen.push(ctx); return answer; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', created: 0, body: '## Done when\n- 15 README PRs are merged [fifteen]\n      Checked once a day.\n- The page is shown' });
  filed(db, 'G');
  await c.tick(); await c.settle();
  assert.equal(seen.length, 0, 'no review starts while a line has no proof (src/legacy-hold.mjs)');
  assert.equal(holdReason(db, db.ticket('G'))?.code, 'refile');
  // A review already under way when the hold came still writes the proof it gives.
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review' });
  await code['outcome.apply']({ db, run: 'G#1', ticket: db.ticket('G'), step: {}, outputs: { review: answer } });
  assert.doesNotMatch(db.ticket('G').body, /Proof:/);
  assert.deepEqual(db.lines('G')[0].proof, proof);
  assert.equal(db.lines('G')[1].proof, null);
});

test('a first proof clears the value and evidence written before it, and a review row of a proofed line keeps its time', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'review', intent: 'open', body: '## Done when\n- 15 README PRs are merged\n- The page is shown' });
  filed(db, 'P');
  db.judgeLines('P', 'r0', [{ line: 1, state: 'wait', value: 'old text', evidence: 'old evidence', next: T0 }]);
  const proof = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests', select: 'field:count' }, readOn: 'anywhere' };
  db.setTypedProof('P', 1, proof);
  const [one, two] = db.lines('P');
  assert.deepEqual([one.value, one.evidence], [null, null]);
  assert.equal(two.value, null);
  // A review that judges the proofed line leaves its time where it was.
  const had = db.lines('P')[0].at;
  const rows = judgedRows({ lines: [{ line: 1, result: 'met' }] }, db.lines('P'), T0 + 5e6, undefined, new Map());
  db.judgeLines('P', 'r1', rows);
  assert.equal(db.lines('P')[0].at, had);
});
