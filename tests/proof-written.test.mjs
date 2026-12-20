// The planner writes a Proof row on a line merged code alone cannot prove, the review only measures a proof line, the proof audit
// writes a row on every open outcome's line that needs one, and a later review that finds such a line with no row writes one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { plan, intake } from '../src/planner.mjs';
import { readProof } from '../src/proof.mjs';
import { PROOF_ASK } from '../src/proof-typed.mjs';
import { withProofRow } from '../src/stage.mjs';
import { shapeFaults, judgedRows } from '../src/watch.mjs';
import { proofAuditStep, auditReport, DONE_KEY } from '../src/proof-audit.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const ROW = 'Reach >= 15 merged PRs; GitHub state of the README pull requests; Event pr.merged';
const T0 = Date.UTC(2026, 11, 1, 9);

test('the planner asks for a typed proof, and its line for a watched count carries one the writer takes', async () => {
  const prompts = [];
  const proof = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests' }, readOn: 'anywhere' };
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'Here is the plan.', lines: ['15 README pull requests are merged', 'The draft page is shown'], proofs: [{ line: 1, proof }] }); } };
  const r = await plan(agent, { message: 'Get 15 README pull requests merged' }, { jobs: ['build'] });
  assert.equal(r.status, 200);
  assert.ok(prompts[0].includes(PROOF_ASK), 'the one prompt text');
  assert.deepEqual(r.body.proofs, [{ line: 1, proof }]);
  assert.equal(readProof(r.body.lines[0]).proof, null, 'no proof text in a line');
  // A refused proof is dropped and named, so the person sees why.
  const bad = await plan({ complete: async () => JSON.stringify({ reply: 'x', lines: ['15 merged'], proofs: [{ line: 1, proof: { ...proof, window: { count: 3, unit: 'days' } } }] }) }, { message: 'x' }, { jobs: ['build'] });
  assert.equal(bad.body.proofs, undefined);
  assert.match(bad.body.refused.join(), /window\.reason: missing/);
  const chunks = await intake({ complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'ok', propose: { title: 't', lines: ['15 merged'], proofs: [{ line: 1, proof }] } }); } }, { messages: [{ role: 'user', parts: [{ type: 'text', text: 'x' }] }] });
  assert.ok(prompts[1].includes(PROOF_ASK), 'the intake asks with the same text');
  assert.deepEqual(chunks.find(c => c.toolName === 'proposeOutcome').input.proofs, [{ line: 1, proof }]);
});

test('the review prompt asks a proof line for readings and never a result of met', () => {
  const md = readFileSync(new URL('../template/index/review.md', import.meta.url), 'utf8');
  const part = md.slice(md.indexOf('## Proof lines'), md.indexOf('## Filing'));
  assert.match(part, /gives `readings` and `next`, and no `result`: never "met"/);
  assert.match(part, /`addProof`/);
  assert.ok(part.includes(PROOF_ASK), 'the review asks with the one prompt text');
  // The answer the prompt asks for passes; a met on a proof line goes back.
  const proofs = new Set([1]);
  const reading = { line: 1, readings: [{ value: 9, made: '2026-12-01T09:00:00Z', source: 'GitHub' }], next: 1440 };
  assert.deepEqual(shapeFaults({ verdict: 'wait', lines: [reading, { line: 2, result: 'met' }] }, 2, proofs), []);
  assert.match(shapeFaults({ verdict: 'met', lines: [{ ...reading, result: 'met' }] }, 2, proofs)[0], /never "result": "met"/);
  assert.match(shapeFaults({ lines: [{ line: 1, readings: [] }] }, 2, proofs)[0], /no "next"/);
  assert.match(shapeFaults({ lines: [{ line: 2, result: 'met' }] }, 2, new Set())[0] ?? 'none', /none/);
  assert.match(shapeFaults({ lines: [{ line: 2, result: 'met', proofRow: 'Grow > 1; 1 days; x; Clock daily 09:00' }] })[0], /"proofRow": a proof is a typed record/);
  // The line is held at wait with the newest reading, not judged.
  const [row] = judgedRows({ lines: [{ ...reading, readings: [{ value: 9, made: T0 + 1 }, { value: 4, made: T0 }] }] }, [{ line: 1, proof: {}, due: T0 + 9e9 }], T0);
  assert.deepEqual([row.state, row.value], ['wait', '9']);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('a review that finds a proof line with none writes its typed proof on the line, never in the text', async () => {
  const db = open(':memory:');
  const seen = [];
  const proof = { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'readme', query: 'merged pull requests' }, readOn: 'anywhere' };
  const answer = { status: 'done', result: 'line 1 needs a proof', verdict: 'wait',
    lines: [{ line: 1, result: 'wait', next: 1440, value: '9 merged', method: 'gh pr list', addProof: proof }, { line: 2, result: 'met', value: 'merged', evidence: 'e' }] };
  const adapters = { tracker: local({ db }), agent: { run: ctx => { seen.push(ctx); return answer; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: '## Done when\n- 15 README PRs are merged [fifteen]\n      Checked once a day.\n- The page is shown' });
  filed(db, 'G');
  await c.tick(); await c.settle();
  assert.doesNotMatch(db.ticket('G').body, /Proof:/);
  assert.deepEqual(db.lines('G')[0].typed, proof);
  assert.equal(db.lines('G')[0].proof.kind, 'Reach');
  assert.equal(db.lines('G')[1].proof, null);
});

test('a Proof row is written once, and only under the line it names', () => {
  const body = '## Done when\n- One\n- Two\n    A row.';
  assert.equal(withProofRow(body, 2, 'Two', ROW), `## Done when\n- One\n- Two\n    A row.\n    Proof: ${ROW}`);
  assert.equal(withProofRow(body, 1, 'One', ROW), `## Done when\n- One\n      Proof: ${ROW}\n- Two\n    A row.`);
  assert.equal(withProofRow(withProofRow(body, 1, 'One', ROW), 1, 'One', ROW), null, 'a line with a row gets no second one');
  assert.equal(withProofRow(body, 1, 'Changed', ROW), null);
  assert.equal(withProofRow(body, 3, 'Three', ROW), null);
});

// A board of three open outcomes: a watched line, a building outcome's line and a line code alone proves, and a done outcome.
function board() {
  const db = open(':memory:', { now: () => T0 });
  const out = (id, line, extra = {}) => db.upsertTicket({ id, source: 'local', job: 'review', intent: 'open', title: `Outcome ${id}`, body: `## Done when\n- ${line}`, ...extra });
  out('W', '15 README PRs are merged');
  db.judgeLines('W', null, [{ line: 1, state: 'wait', value: '9', method: 'gh', next: T0 + 3600_000 }]);
  out('B', 'Sign-ups stay above 20 a week');
  db.upsertTicket({ id: 'B-1', source: 'local', parent: 'B', outcome: 'B', title: 'Build the sign-up page', intent: 'open', job: 'build' });
  out('C', 'The export button is on the board page');
  out('D', 'Downloads reach 100', { intent: 'closed' });
  return db;
}
const judge = prompt => {
  const lines = JSON.parse(prompt.match(/^Outcome: (.*)$/m)[1]).lines;
  return JSON.stringify({ lines: lines.map(l => (/merged|Sign-ups/.test(l.text)
    ? { line: l.line, call: 'proof', proof: /merged/.test(l.text) ? ROW : 'Hold > 20 sign-ups; 3 days; the sign-up count on the stats page; Clock every 6 hours', why: 'it grows after the merge' }
    : { line: l.line, call: 'code', why: 'the merged page shows it' })) });
};

test('the proof audit writes a Proof row on the watched and the building line, none on the code line, and reports every line', async () => {
  const db = board(), prompts = [], posted = [];
  const agent = { complete: async p => { prompts.push(p); return judge(p); } };
  const tracker = { comment: async (id, text, key) => posted.push({ id, text, key }) };
  for (let i = 0; i < 5; i++) await proofAuditStep(db, { agent, tracker });
  assert.equal(prompts.length, 3, 'one call for each open outcome; the done one is not audited');
  assert.match(prompts[0], /merged code alone cannot prove/);
  assert.equal(db.lines('W')[0].proof.kind, 'Reach');
  assert.equal(db.lines('B')[0].proof.kind, 'Hold');
  assert.equal(db.lines('C')[0].proof, null);
  assert.equal(db.lines('D')[0].proof, null);
  assert.match(db.ticket('W').body, /\n {6}Proof: Reach >= 15/);
  assert.deepEqual(posted.map(p => [p.id, p.key]).sort(), [['B', 'proof-audit:B'], ['C', 'proof-audit:C'], ['W', 'proof-audit:W']]);
  assert.match(posted.find(p => p.id === 'C').text, /\| 1 \| The export button is on the board page \| code \| none \|/);
  const report = db.kv(DONE_KEY);
  assert.match(report, /3 open outcomes, 3 Done-when lines: 2 Proof rows written, 0 already there, 1 proven by code, 0 not decided/);
  for (const id of ['W', 'B', 'C']) assert.match(report, new RegExp(`### ${id}: Outcome ${id}`));
  assert.equal(await proofAuditStep(db, { agent, tracker }), null, 'the audit runs once');
  assert.equal(prompts.length, 3);
});

test('the audit keeps a row already there, and lists a line it cannot decide', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', intent: 'open', title: 'G', body: `## Done when\n- Has a row\n      Proof: ${ROW}\n- Unclear line\n- Bad row line` });
  const agent = { complete: async p => {
    assert.doesNotMatch(p, /Has a row/, 'a line with a row is not asked about');
    return JSON.stringify({ lines: [{ line: 2, call: 'unsure', why: 'the text names no number' }, { line: 3, call: 'proof', proof: 'Grows; soon; x; y' }] });
  } };
  const r = await proofAuditStep(db, { agent });
  assert.deepEqual(r.lines.map(l => [l.line, l.call, !!l.kept]), [[1, 'proof', true], [2, 'unsure', false], [3, 'unsure', false]]);
  assert.match(r.lines[2].why, /cannot be read/);
  await proofAuditStep(db, { agent });
  assert.match(db.kv(DONE_KEY), /## Not decided\n\n- G line 2 \(Unclear line\): the text names no number\n- G line 3/);
  assert.match(auditReport([r]), /\| 1 \| Has a row \| proof \| already there \|/);
});

test('an audit call that fails is tried again, and after 3 failures its lines are listed as not decided', async () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'G', source: 'local', job: 'review', intent: 'open', title: 'G', body: '## Done when\n- A line' });
  const agent = { complete: async () => 'no json' };
  await assert.rejects(proofAuditStep(db, { agent }));
  await assert.rejects(proofAuditStep(db, { agent }));
  const r = await proofAuditStep(db, { agent });
  assert.match(r.lines[0].why, /failed 3 times/);
});

test('the engine tick runs the proof audit beside its work until every open outcome is audited, and logs a failed call', async () => {
  const db = board(), logs = [];
  let fail = true;
  const agent = { complete: async p => { if (fail) { fail = false; throw new Error('no model'); } return judge(p); } };
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks: {}, adapters: { tracker: local({ db }), agent }, log: m => logs.push(m) });
  for (let i = 0; i < 6 && db.kv(DONE_KEY) === null; i++) { await c.tick(); await c.settle(); }
  assert.ok(logs.some(m => /proof audit not run: no model/.test(m)));
  assert.match(db.kv(DONE_KEY), /2 Proof rows written/);
  assert.equal(db.lines('W')[0].proof.kind, 'Reach');
});
