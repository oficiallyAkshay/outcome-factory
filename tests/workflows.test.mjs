import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { planWorkflow, formatPlan, fileTickets, workflowCycles, checkConfig, loadCodeSteps, workflowSteps } from '../src/workflows.mjs';
import { fakeTracker } from './fixtures/fake-tracker.mjs';
import { loadConfig } from '../src/config.mjs';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { exec } from '../adapters/exec.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { GENERIC } from '../src/screen.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const rb = (id, ...steps) => ({ id, steps: steps.length ? steps : [{ id: 's', kind: 'code', run: 'shell' }] });

const release = {
  id: 'release', runbooks: ['build', 'notes'],
  params: { version: { default: '1.0' }, area: { required: true } },
  files: [
    { key: 'docs', title: 'Write docs for {{area}} {{version}}', runbook: 'build' },
    { key: 'ship', title: 'Ship {{version}}', blockedBy: ['docs'] },
  ],
};
const world = () => ({ runbooks: { build: rb('build'), notes: rb('notes') }, workflows: { release } });

test('a workflow plan fills parameters from defaults and given values', () => {
  const p = planWorkflow('release', { ...world(), params: { area: 'api' } });
  assert.deepEqual(p.params, { version: '1.0', area: 'api' });
  assert.equal(p.files[0].title, 'Write docs for api 1.0');
  assert.deepEqual(p.files[1].blockedBy, ['docs']);
  assert.deepEqual(p.steps.map(s => s.name), ['build', 'notes']);
});

test('a workflow plan refuses a missing required parameter and an unknown one', () => {
  assert.throws(() => planWorkflow('release', world()), /missing parameter: area/);
  assert.throws(() => planWorkflow('release', { ...world(), params: { area: 'a', colour: 'x' } }), /unknown parameter: colour/);
});

test('a workflow calls another workflow, and the plan shows the tree', () => {
  const w = world();
  w.workflows.train = { id: 'train', runbooks: ['release', 'build'], params: { area: { default: 'core' } } };
  const p = planWorkflow('train', w);
  assert.equal(p.steps[0].kind, 'workflow');
  assert.deepEqual(p.steps[0].steps.map(s => s.name), ['build', 'notes']);
  assert.equal(p.steps[0].files[0].title, 'Write docs for core 1.0');
  const text = formatPlan(p);
  assert.match(text, /workflow train/);
  assert.match(text, /  workflow release/);
  assert.match(text, /file "Ship 1.0" blocked by docs/);
});

test('cycles between workflows are found and refused', () => {
  const w = world();
  w.workflows.a = { id: 'a', runbooks: ['b'] };
  w.workflows.b = { id: 'b', runbooks: ['build', 'a'] };
  assert.deepEqual(workflowCycles(w), [['a', 'b', 'a']]);
  assert.throws(() => planWorkflow('a', w), /cycle: a -> b -> a/);
});

test('a cycle through a runbook workflow step is found too', () => {
  const w = world();
  w.runbooks.loop = rb('loop', { id: 'w', kind: 'workflow', workflow: 'wf' });
  w.workflows.wf = { id: 'wf', runbooks: ['loop'] };
  assert.equal(workflowCycles(w).length, 1);
});

test('filing creates tickets through the tracker with blockers between them', async () => {
  const tracker = fakeTracker(), db = open();
  db.upsertTicket({ id: 'P-1', source: 'local', job: 'review' });
  const p = planWorkflow('release', { ...world(), params: { area: 'api' } });
  const made = await fileTickets(p, { parent: 'P-1', db, adapters: { tracker } });
  assert.deepEqual(Object.keys(made), ['docs', 'ship']);
  assert.equal(tracker.created.length, 2);
  assert.deepEqual(tracker.created[0], { id: 'FAKE-1', title: 'Write docs for api 1.0', body: '', parent: 'P-1', blockers: [], job: 'build' });
  assert.deepEqual(tracker.created[1].blockers, ['FAKE-1']);
});

test('filing orders tickets so a blocker is made first, and refuses a blocker loop', async () => {
  const files = [{ key: 'b', title: 'B', blockedBy: ['a'] }, { key: 'a', title: 'A' }];
  const tracker = fakeTracker(), db = open(), adapters = { tracker };
  db.upsertTicket({ id: 'P', source: 'local', job: 'review' });
  const at = { parent: 'P', db, adapters };
  await fileTickets({ files }, at);
  assert.deepEqual(tracker.created.map(t => t.title), ['A', 'B']);
  await assert.rejects(fileTickets({ files: [{ key: 'x', title: 'X', blockedBy: ['y'] }, { key: 'y', title: 'Y', blockedBy: ['x'] }] }, at), /blocker loop/);
  await assert.rejects(fileTickets({ files: [{ key: 'x', title: 'X', blockedBy: ['nope'] }] }, at), /unknown blocker: nope/);
});

test('a workflow with files files its tickets once when it runs', async () => {
  const db = open(':memory:');
  const tracker = fakeTracker();
  const cfg = { runbooks: { build: rb('build', { id: 'x', kind: 'code', run: 'noop' }) }, workflows: { w: { id: 'w', runbooks: ['build'], files: [{ key: 'k', title: 'T {{n}}' }], params: { n: { default: '2' } } } } };
  const code = { ...workflowSteps({ tracker }, cfg), noop: () => 'ok' };
  const runbook = { id: 'w', steps: [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: 'w' } }, { id: '1-build', kind: 'workflow', workflow: 'build' }] };
  const opts = { run: 'r', runbook, runbooks: cfg.runbooks, ticket: { id: 'P-9' }, code };
  assert.equal((await runJob(db, opts)).state, 'done');
  await runJob(db, opts);
  assert.equal(tracker.created.length, 1);
  assert.equal(tracker.created[0].title, 'T 2');
  assert.equal(tracker.created[0].parent, 'P-9');
});

test('the loaded config puts a file step first in a workflow that files tickets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wf-'));
  mkdirSync(join(dir, 'workflows'));
  writeFileSync(join(dir, 'outcome-factory.json'), '{}');
  writeFileSync(join(dir, 'workflows/w.json'), JSON.stringify({ id: 'w', runbooks: ['build'], params: { v: { default: '1' } }, files: [{ key: 'k', title: 'T {{v}}', text: 'x' }, { key: 'm', title: 'M', blockedBy: ['k'] }] }));
  const cfg = loadConfig(join(dir, 'outcome-factory.json'));
  assert.deepEqual(cfg.runbooks.w.steps[0], { id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: 'w' } });
});

test('code steps come from the config module', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-code-'));
  writeFileSync(join(dir, 'steps.mjs'), 'export const code = { hello: () => "hi" };\nexport const waits = { always: () => true };\n');
  writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ code: './steps.mjs' }));
  const cfg = loadConfig(join(dir, 'outcome-factory.json'));
  const { code, waits } = await loadCodeSteps(cfg);
  assert.equal(code.hello(), 'hi');
  assert.equal(waits.always(), true);
  writeFileSync(join(dir, 'fn.mjs'), 'export default (adapters) => ({ code: { who: () => adapters.name } });\n');
  const two = await loadCodeSteps({ base: dir, code: './fn.mjs' }, { name: 'x' });
  assert.equal(two.code.who(), 'x');
});

test('runbook check finds missing code steps, waits, runbooks and cycles', () => {
  const cfg = {
    runbooks: { a: rb('a', { id: 's', kind: 'code', run: 'nope' }, { id: 'w', kind: 'wait', until: 'never' }, { id: 'c', kind: 'workflow', workflow: 'gone' }) },
    workflows: { x: { id: 'x', runbooks: ['y'] }, y: { id: 'y', runbooks: ['x'] }, f: { id: 'f', runbooks: ['a'], files: [{ key: 'k', title: 'T', blockedBy: ['z'] }] } },
  };
  const problems = checkConfig(cfg, { code: { shell() {} }, waits: {} });
  assert.ok(problems.some(p => /a\/s: no code step: nope/.test(p)));
  assert.ok(problems.some(p => /a\/w: no wait check: never/.test(p)));
  assert.ok(problems.some(p => /a\/c: no runbook or workflow: gone/.test(p)));
  assert.ok(problems.some(p => /cycle: x -> y -> x/.test(p)));
  assert.ok(problems.some(p => /f: file k: unknown blocker: z/.test(p)));
  assert.deepEqual(checkConfig(loadConfig(join(root, 'template/outcome-factory.json')), builtins({})), []);
});

test('the CLI checks runbooks and plans a workflow', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cli-'));
  const cli = (...a) => execFileSync(process.execPath, ['--no-warnings', join(root, 'bin/of.mjs'), ...a], { cwd: dir, encoding: 'utf8' });
  cli('init', '.');
  assert.match(cli('runbook', 'check'), /runbooks ok/);
  assert.match(cli('workflow', 'plan', 'ship'), /workflow ship[\s\S]*runbook audit[\s\S]*runbook build/);
  writeFileSync(join(dir, 'workflows/bad.json'), JSON.stringify({ id: 'bad', runbooks: ['bad'] }));
  assert.throws(() => cli('runbook', 'check'), /cycle: bad -> bad/);
});

test('a ticket a workflow files keeps its text as its body on the local board', async () => {
  const db = open();
  db.upsertTicket({ id: 'P', source: 'local', job: 'review' });
  const ids = await fileTickets({ files: [{ key: 'a', title: 'T', text: 'the work' }] }, { parent: 'P', db, adapters: { tracker: local({ db }) } });
  assert.equal(db.ticket(ids.a).body, 'the work');
});

test('exec settles with a rejection when the command ignores SIGTERM and a child holds the pipes', async () => {
  const t0 = Date.now();
  await assert.rejects(exec('sh', ['-c', 'trap "" TERM; sleep 30 & sleep 30'], { timeout: 200, grace: 200 }), e => e.timedOut === true);
  assert.ok(Date.now() - t0 < 5000);
});


function fileOpts(db, adapters, files, screen) {
  const cfg = { runbooks: {}, workflows: { w: { id: 'w', runbooks: [], files } }, screen };
  const runbook = { id: 'w', steps: [{ id: 'file', kind: 'code', run: 'workflow.file', with: { workflow: 'w' } }] };
  return { run: 'r', runbook, runbooks: {}, ticket: { id: 'P-9' }, code: workflowSteps(adapters, cfg) };
}

test('workflow.file writes a private word as the generic phrase, files into the db and fails without a tracker create', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wf-'));
  const wordsFile = join(dir, 'words.txt');
  writeFileSync(wordsFile, 'sekrit\n');
  // a public tracker with a create call: the ticket is in the db at once, and a private word is written as the generic phrase
  const db = open(':memory:');
  const tracker = fakeTracker();
  const adapters = screened({ tracker }, { screen: { wordsFile }, db });
  const ok = await runJob(db, fileOpts(db, adapters, [{ key: 'k', title: 'T', text: 'the sekrit plan' }], { wordsFile }));
  assert.equal(ok.state, "done", ok.error);
  assert.equal(tracker.created.length, 1);
  assert.equal(tracker.created[0].body, `the ${GENERIC} plan`);
  assert.ok(db.ticket(tracker.created[0].id ?? 'none') || db.entries('P-9', 'made').length === 1);
  // no tracker create: the job fails, and nothing is filed
  const db2 = open(':memory:');
  const res = await runJob(db2, fileOpts(db2, { tracker: {} }, [{ key: 'k', title: 'T', text: 'a plain plan' }], { wordsFile }));
  assert.notEqual(res.state, 'done');
  assert.match(res.error, /no tracker with a create call/);
  assert.equal(db2.entries('P-9', 'made').length, 0);
});
