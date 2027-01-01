// The planner, the filing review and the outcome review write After rows: a line that needs another line names its key, the engine
// writes the row under it, and the card and the API nest the line under the one it names. A row that names an unknown key, its own
// line or a ring is refused with the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { plan, intake } from '../src/planner.mjs';
import { headBody, fileTree } from '../src/outcome-file.mjs';
import { planErrors } from '../src/filing.mjs';
import { shapeFaults } from '../src/watch.mjs';
import { withAfterRow } from '../src/stage.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { filed } from './fixtures/filed.mjs';

const get = async (db, path) => {
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  try { return await (await fetch(`http://127.0.0.1:${srv.address().port}${path}`)).json(); } finally { srv.close(); }
};

test('the planner asks for After rows, and a planned line with an After row reaches the outcome text and the API parents', async () => {
  const prompts = [];
  const shape = 'One shape in the API [one-shape-in]\nEach line gives its proof in one shape.';
  const card = 'Card shows proof\nEach line shows where its proof stands.\nAfter: one-shape-in';
  const agent = { complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'Here is the plan.', lines: [shape, card] }); } };
  const r = await plan(agent, { message: 'Show proof on the card' }, { jobs: ['build'] });
  assert.equal(r.status, 200);
  assert.match(prompts[0], /After: <key>\[, <key> \.\.\.\]/);
  assert.match(prompts[0], /never in a ring/);
  assert.deepEqual(r.body.lines, [shape, card]);
  await intake({ complete: async p => { prompts.push(p); return JSON.stringify({ reply: 'ok', propose: { title: 't', lines: [shape, card] } }); } }, { messages: [{ role: 'user', parts: [{ type: 'text', text: 'x' }] }] });
  assert.match(prompts[1], /After: <key>/, 'the intake asks for the row too');

  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 'local', title: 'Proof on the card', intent: 'open', job: 'review', body: headBody('Show proof.', r.body.lines) });
  assert.match(db.ticket('G').body, /- Card shows proof \[card-shows-proof\]\n {6}Each line shows where its proof stands\.\n {6}After: one-shape-in/);
  assert.deepEqual(db.lines('G').map(l => [l.key, l.after]), [['one-shape-in', null], ['card-shows-proof', ['one-shape-in']]]);
  const one = await get(db, '/api/tickets/G');
  assert.deepEqual(one.lines.map(l => l.parents), [[], [1]]);
  assert.deepEqual((await get(db, '/api/outcomes/G/lines')).map(l => l.children), [[2], []]);
});

const head = lines => ({ title: 'Show proof on the card', children: [{ title: 'Proof on the card', goal: 'Show proof.', lines, children: [{ title: 'Build it', body: 'b', done: ['d'], repo: 'r' }] }] });

test('a filing plan whose head lines carry a key and an After row files a head whose lines nest; an unknown key and a ring are refused', async () => {
  const lines = ['One shape in the API [api-shape]\nEach line gives its proof in one shape.', 'Card shows proof\nEach line shows where its proof stands.\nAfter: api-shape', 'Owner reads the card\nHe opens it once a day.\nAfter: card-shows-proof, api-shape'];
  assert.deepEqual(planErrors(head(lines)), []);
  const db = open(':memory:');
  db.upsertTicket({ id: 'C-1', source: 's', title: 'Conductor', body: 'Goal.\n\n## Done when\n- It holds\n', job: 'review', intent: 'open' });
  const r = await fileTree(db, { tracker: local({ db }) }, {}, { key: 'k', parent: 'C-1', source: 'C-1', plan: head(lines).children[0] });
  assert.deepEqual(db.lines(r.head).map(l => [l.key, l.after]), [['api-shape', null], ['card-shows-proof', ['api-shape']], ['owner-reads-the', ['card-shows-proof', 'api-shape']]]);
  assert.deepEqual((await get(db, `/api/outcomes/${r.head}/lines`)).map(l => l.parents), [[], [1], [2, 1]]);

  const unknown = planErrors(head(['One shape [api-shape]\nIt holds.', 'Card shows proof\nIt shows.\nAfter: api-shap']));
  assert.match(unknown[0], /lines\[1\]: the After row cannot stand: "api-shap" is not the key of a line of this outcome/);
  const ring = planErrors(head(['One shape [a-line]\nIt holds.\nAfter: b-line', 'Card shows proof [b-line]\nIt shows.\nAfter: a-line']));
  assert.match(ring.join('\n'), /the After row cannot stand: the After rows make a cycle: a-line after b-line after a-line/);
  assert.match(planErrors(head(['One shape [a-line]\nIt holds.\nAfter: a-line', 'Two\nIt holds.']))[0], /names its own line/);
  // An added line on a reused outcome may name a line the outcome already has.
  assert.deepEqual(planErrors({ title: 't', children: [{ ...head(['Card shows proof\nIt shows.\nAfter: old-line']).children[0], reuse: 'X' }] }), []);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };
const BODY = '## Done when\n- One shape in the API [api-shape]\n- Card shows proof [card-shows]\n- Owner reads it [owner-reads]\n      After: card-shows';

test('a review afterRow is written under its line; an unknown key, its own key and a ring go back; a line with a row is left as it is', async () => {
  const stored = [{ line: 1, key: 'api-shape', after: null }, { line: 2, key: 'card-shows', after: null }, { line: 3, key: 'owner-reads', after: ['card-shows'] }];
  const fault = row => shapeFaults({ lines: [{ line: 2, result: 'met', afterRow: row }] }, 3, stored);
  assert.deepEqual(fault(['api-shape']), []);
  assert.match(fault(['nope'])[0], /"afterRow" that cannot be written: "nope" is not the key of a line of this outcome/);
  assert.match(fault(['card-shows'])[0], /names its own line/);
  assert.match(fault(['owner-reads'])[0], /the After rows make a cycle: card-shows after owner-reads after card-shows/);
  assert.match(fault(42)[0], /it is not text/);
  assert.deepEqual(shapeFaults({ lines: [{ line: 3, result: 'met', afterRow: ['nope'] }] }, 3, stored), [], 'a line with a row is left as it is');
  assert.equal(withAfterRow(BODY, 3, 'Owner reads it', ['api-shape']), null);

  // Through the review: the first answer names a ring and goes back with the reason; the second is written under line 2.
  const db = open(':memory:');
  const seen = [];
  const answers = [
    { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 2, result: 'wait', next: 60, value: 'v', method: 'm', afterRow: ['owner-reads'] }] },
    { status: 'done', result: 'r', verdict: 'wait', lines: [{ line: 2, result: 'wait', next: 60, value: 'v', method: 'm', afterRow: ['api-shape'] }, { line: 3, result: 'wait', next: 60, value: 'v', method: 'm', afterRow: ['api-shape'] }] }];
  const adapters = { tracker: local({ db }), agent: { run: ctx => { seen.push(ctx); return answers[seen.length - 1] ?? answers[1]; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 2 }], slots: 2, runbooks: { review: REVIEW }, code, waits, adapters });
  // The review writes an After row only beside a result, so only on a line with no proof (src/watch.mjs judgedRows): an outcome from
  // before lines got their own proof (src/line-proof.mjs). Such a line holds a new review (src/legacy-hold.mjs), so the run is open
  // already, as one open when the hold came, which goes on.
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', body: BODY, created: 0 });
  filed(db, 'G');
  db.startRun({ id: 'G#1', ticket: 'G', job: 'review', lane: 'l', ttl: -1, runbook: REVIEW });
  for (let i = 0; i < 4 && seen.length < 2; i++) { await c.tick(); await c.settle(); }
  assert.equal(seen.length, 2, 'the ring went back once');
  assert.match(db.entries('G', 'instruction').find(e => e.key.startsWith('redo:')).body.text, /"afterRow" that cannot be written: the After rows make a cycle/);
  const item = seen[0].outputs.children.find(x => x.kind === 'lines').lines;
  assert.deepEqual(item.map(l => [l.key, l.after ?? null]), [['api-shape', null], ['card-shows', null], ['owner-reads', ['card-shows']]], 'the lines item carries each key and after');
  assert.equal(db.ticket('G').body, '## Done when\n- One shape in the API [api-shape]\n- Card shows proof [card-shows]\n      After: api-shape\n- Owner reads it [owner-reads]\n      After: card-shows');
  assert.deepEqual(db.lines('G').map(l => l.after), [null, ['api-shape'], ['card-shows']]);
});

test('the review runbook asks for afterRow and says the lines item carries key and after', () => {
  const md = readFileSync(new URL('../template/index/review.md', import.meta.url), 'utf8');
  assert.match(md, /`afterRow`/);
  assert.match(md, /carries its `key`, and `after`/);
});
