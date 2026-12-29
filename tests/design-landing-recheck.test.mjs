// A page changed while its work lands is checked against the approved look again, before it merges (src/steps.mjs relook).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';

const TPL = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const DESIGN = JSON.parse(readFileSync(join(TPL, 'runbooks', 'design.json'), 'utf8'));
const PASS = { design: { pass: true, reviewed: ['a.png'] } }, FAIL = { design: { pass: false, reviewed: ['a.png'], faults: ['the numbers are cut at phone width'] } };

// A design run on the shipped runbook up to its landing. `changed`: the files a commit made while landing changes. `matches`: the replies of the match step.
function world({ changed, matches = [PASS] }) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'P', source: 's', job: 'design', intent: 'open', repo: 'r', title: 'Show the numbers in a look you approve', body: 'Build the look.' });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'design' });
  const w = { db, seen: [], heard: [], armed: 0, disarmed: 0, compared: [], order: [], n: {} };
  const pr = { state: 'open', conflicting: false, behind: false, branch: branchFor('P'), head: 'head1', checks: { failing: [], pending: ['gate'], cancelled: [] } };
  const hub = { slug: 'o/r', findPr: async () => ({ number: 7 }), pr: async () => ({ ...pr }), prState: async () => pr.state, checks: async () => ({}), changed: async () => true,
    localHead: async () => pr.head, branchFacts: async () => ({ tip: null, prs: [] }), failedTests: async () => [], failedLog: async () => '', deleteBranch: async () => {},
    armMerge: async () => { w.armed++; w.order.push(`arm after ${w.seen.filter(x => x === 'match').length} matches`); return true; }, disarmMerge: async () => { w.disarmed++; },
    changedBetween: async (from, to) => { w.compared.push([from, to]); return changed; } };
  const agent = { run: async ({ step, instructions }) => {
    w.seen.push(step.id);
    if (step.id === 'match' || step.id === 'build') w.heard.push([step.id, instructions.join('\n')]);
    if (step.id === 'land') { pr.head = 'head2'; db.setPr('P#1', 7); } // the landing agent commits while it lands
    const list = step.id === 'match' ? matches : [{}], i = (w.n[step.id] = (w.n[step.id] ?? 0) + 1) - 1;
    return { status: 'done', result: 'ok', ...list[Math.min(i, list.length - 1)] };
  } };
  const adapters = { agent, github: hub, tracker: local({ db }) }, steps = builtins(adapters);
  const code = { ...steps.code, 'github.unlanded': () => true, 'design.judged': () => 'ok', 'design.seal': () => ({ pass: true }), 'github.look': () => 'ok', 'tracker.comment': () => null };
  w.go = async () => { let r; for (let i = 0; i < 14; i++) { r = await runJob(db, { run: 'P#1', runbook: DESIGN, ticket: db.ticket('P'), adapters, code, waits: steps.waits }); if (r.state !== 'waiting' || db.openQuestion('P')) break; } return r; };
  return w;
}

test('a commit made while landing that changes a page file sends the run back to the page check, and the engine arms nothing for it', async () => {
  const w = world({ changed: ['web/app.css', 'src/engine.mjs'] });
  await w.go();
  assert.deepEqual(w.compared[0], ['head1', 'head2']);
  assert.equal(w.seen.filter(s => s === 'match').length, 2);
  assert.match(w.heard.filter(([s]) => s === 'match')[1][1], /Page files changed after the finished page was checked/);
  assert.ok(w.disarmed >= 1);
  assert.deepEqual(w.order, []); // the agent merges: the engine turns on no auto-merge
});

test('a repair that changes no page file is not checked again and merges as before', async () => {
  const w = world({ changed: ['src/engine.mjs', 'tests/engine.test.mjs'] });
  await w.go();
  assert.equal(w.compared.length >= 1, true);
  assert.equal(w.seen.filter(s => s === 'match').length, 1);
  assert.equal(w.armed, 0, 'the agent merges: the engine turns on no auto-merge');
  assert.equal(w.db.openQuestion('P'), null);
});

test('a changed page that no longer matches the approved look is put to the owner before it merges', async () => {
  const w = world({ changed: ['web/app.css'], matches: [PASS, FAIL] });
  await w.go();
  const q = w.db.openQuestion('P');
  assert.ok(q, 'a question is open');
  assert.match(q.text ?? q.body?.text ?? '', /changed while it landed and no longer matches the look you approved/);
  assert.equal(w.armed, 0);
});
