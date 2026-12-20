// A filing run whose apply step failed once is sent back to its agent step. No plan ever picks an outcome for its filing
// run, so it must go on by itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { answer } from '../src/questions.mjs';
import { FILING_RUNBOOK } from '../src/filing.mjs';
import { linear } from '../adapters/tracker/linear.mjs';

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const until = async (f, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise(r => setTimeout(r, 15)); } return f(); };

test('a filing run whose apply failed once goes on by itself while the outcome has an open child', async () => {
  const db = open(':memory:');
  const tracker = local({ db });
  const adapters = { tracker, agent: { run: async ({ ticket, step }) => {
    if (step.id === 'make') return { status: 'done', result: 'x', findings: [{ key: 'a', title: 'A', problem: 'p', evidence: 'e', repo: 'r' }] };
    return { status: 'done', result: 'x', verdict: 'files', files: [{ title: 'Fix it', goal: 'g', answer: 'a', covers: ['a'], children: [{ title: 'Do it', body: 'b', covers: ['a'], repo: 'r' }] }] };
  } } };
  const { code, waits } = builtins(adapters);
  const apply = code['outcome.apply'];
  let fails = 1;
  code['outcome.apply'] = args => { if (fails-- > 0) throw new Error('duplicate label name'); return apply(args); };
  const c = createController(db, { lanes: [{ id: 'l', key: 'repo', values: ['r'], slots: 4 }], slots: 4, runbooks: { build: BUILD, filing: FILING_RUNBOOK }, code, waits, adapters });
  db.on('event', () => c.tick());
  db.upsertTicket({ id: 'TOP', source: 's', title: 'Top', repo: 'r', job: 'review', intent: 'open', body: '## Done when\n- fixed' });
  db.upsertTicket({ id: 'A1', source: 's', title: 'Audit one', parent: 'TOP', job: 'build', intent: 'open', repo: 'r', line: 1, labels: ['role:audit-pick'] });
  db.upsertTicket({ id: 'A2', source: 's', title: 'Audit two', parent: 'TOP', job: 'build', intent: 'open', repo: 'r', line: 1, labels: ['role:audit-pick'] });
  await c.tick();
  await until(() => db.openQuestion('A1'));
  answer(db, 'A1', { round: db.openQuestion('A1').round, text: 'a' });
  for (let i = 0; i < 40 && db.entries('A1', 'need').length === 0; i++) { await c.tick(); await c.settle(); await new Promise(r => setTimeout(r, 15)); }
  assert.equal(db.entries('A1', 'need').length, 1, 'the picks are filed');
});

// A fake Linear that, like the real one, keeps one workspace label and refuses a second of the same name.
test('a label of the whole workspace is used, in any case, and not created again', async () => {
  let made = null;
  const fetchImpl = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    let data = {}, errors;
    if (/issueLabelCreate/.test(query)) errors = [{ message: 'duplicate label name' }];
    else if (/issueLabels\(/.test(query)) data = { issueLabels: { nodes: /team:\{null:true\}/.test(query) && /eqIgnoreCase/.test(query) ? [{ id: 'workspace-label' }] : [] } };
    else if (/teams\(/.test(query)) data = { teams: { nodes: [{ id: 'team', key: 'T' }] } };
    else if (/workflowStates/.test(query)) data = { workflowStates: { nodes: [{ id: 'st-todo', name: 'Todo', type: 'unstarted' }] } };
    else if (/issue\(id:/.test(query)) data = { issue: { id: 'u', identifier: 'T-1', inverseRelations: { nodes: [] }, labels: { nodes: [] } } };
    else if (/issueCreate/.test(query)) { made = variables.input; data = { issueCreate: { issue: { id: 'u', identifier: 'T-1' } } }; }
    return new Response(JSON.stringify(errors ? { errors } : { data }), { status: 200 });
  };
  const t = linear({ apiKey: 'k', team: 'T', fetchImpl });
  await t.create({ title: 'x', repo: 'Web', teamFrom: 'T-9', key: 'k1' });
  assert.deepEqual(made.labelIds, ['workspace-label']);
});
