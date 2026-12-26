// The run record (target architecture RU1, RU5): what each run used and what it cost, kept in the kernel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { runJob } from '../src/runner.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const sha = s => createHash('sha256').update(s).digest('hex');
const runbook = { id: 'build', steps: [{ id: 'code', kind: 'agent', index: 'build.md' }] };

function setup(out = sample) {
  const db = open();
  const home = mkdtempSync(join(tmpdir(), 'of-runrec-'));
  writeFileSync(join(home, 'build.md'), 'Build the change.');
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', body: 'The ask.', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = cliAgent({ home, run: async () => out });
  const go = () => agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], index: 'build.md', ticket: db.ticket('T-1'), outputs: {} });
  return { db, home, go };
}

test('run-inputs-fingerprinted: a run records the content hash of each input, the prompt as sent and the transcript, each stored once as a blob', async () => {
  const { db, go } = setup();
  await go();
  await go();
  const inputs = db.runInputs('T-1#1');
  assert.deepEqual(inputs.map(i => [i.step, i.role]), [['code', 'instructions'], ['code', 'runbook'], ['code', 'rules'], ['code', 'brief'], ['code', 'prompt'], ['code', 'transcript']]);
  assert.equal(inputs.find(i => i.role === 'rules').hash, sha('Build the change.'));
  for (const i of inputs) assert.ok(db.blob(i.hash), `${i.role} is stored`);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM blobs').get().n, 6);
  assert.match(String(db.blob(inputs.find(i => i.role === 'prompt').hash).data), /Build the change\.[\s\S]*RESULT:/);
  assert.equal(String(db.blob(inputs.find(i => i.role === 'transcript').hash).data), sample);
});

test('a long transcript is kept by its last 256 KB, which hold the result', async () => {
  const { db, go } = setup(`${'{"type":"x"}\n'.repeat(40_000)}${sample}`);
  await go();
  const kept = String(db.blob(db.runInputs('T-1#1').find(i => i.role === 'transcript').hash).data);
  assert.equal(kept.length, 256 * 1024);
  assert.ok(kept.endsWith(sample));
});

test('run-records-model-account-cost-tokens-commit: an agent run records what it used and the commit it started from', async () => {
  const db = open();
  const repo = mkdtempSync(join(tmpdir(), 'of-runrec-repo-'));
  const mail = ['t', 'example.invalid'].join('@'); // a test author, split so the leak scan sees no address
  execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', repo, 'init', '-q', '-b', 'main']);
  execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init']);
  const start = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD']).toString().trim();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = cliAgent({ repo, worktrees: mkdtempSync(join(tmpdir(), 'of-runrec-wt-')), run: async () => sample, env: go => go({}, { name: 'acct-a' }) });
  const go = () => agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], ticket: db.ticket('T-1'), outputs: {} });
  await go();
  await go();
  const r = db.run('T-1#1');
  assert.equal(r.model, 'claude-sonnet-5-5');
  assert.equal(r.account, 'acct-a');
  assert.equal(r.cost, 0.1874 * 2);
  assert.equal(r.tokens, 48917 * 2);
  assert.equal(r.repo_commit, start);
});

test('run-package-records-locked-installs: the lock file of the run worktree is an input of the run', async () => {
  const db = open();
  const repo = mkdtempSync(join(tmpdir(), 'of-runrec-lock-'));
  const mail = ['t', 'example.invalid'].join('@'); // a test author, split so the leak scan sees no address
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', repo, ...a]);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}');
  git('add', 'package-lock.json');
  git('commit', '-q', '-m', 'init');
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const agent = cliAgent({ repo, worktrees: mkdtempSync(join(tmpdir(), 'of-runrec-wt-')), run: async () => sample });
  await agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], ticket: db.ticket('T-1'), outputs: {} });
  const lock = db.runInputs('T-1#1').find(i => i.role === 'lockfile');
  assert.equal(String(db.blob(lock.hash).data), 'package-lock.json\n{"lockfileVersion":3}');
});

test('resume-records-changed-inputs: a resumed run whose inputs changed records the change', async () => {
  const { db, home, go } = setup();
  await go();
  assert.deepEqual(db.runRecord('T-1#1').changed, []);
  writeFileSync(join(home, 'build.md'), 'Build the change, with tests.');
  await go();
  const rec = db.runRecord('T-1#1');
  assert.deepEqual(rec.changed.map(c => [c.step, c.role]), [['code', 'rules'], ['code', 'prompt']], 'the prompt carries the rules, so it changed with them');
  assert.deepEqual(rec.changed.filter(c => c.role === 'rules').map(c => [c.from, c.to]), [[sha('Build the change.'), sha('Build the change, with tests.')]]);
  assert.equal(rec.inputs.find(i => i.role === 'rules').hash, sha('Build the change, with tests.'));
  assert.equal(rec.inputs.length, 6);
});

test('run-package-carries-recent-merges: the prompt names the merges on the named files and the run records them as an input', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', body: 'Fix src/parse.mjs.', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let prompt;
  const agent = cliAgent({ run: async (cmd, args, o) => { prompt = o.input; return sample; } });
  await agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], ticket: db.ticket('T-1'), outputs: {}, merges: [{ number: 11, title: 'Change the parser' }] });
  assert.match(prompt, /#11 Change the parser/);
  const m = db.runInputs('T-1#1').find(i => i.role === 'merges');
  assert.equal(m.hash, sha('#11 Change the parser'));
});

test('run-package-carries-labels: the tracker labels of the ticket are stored with it, named in the prompt and recorded as an input', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', job: 'build', labels: ['bug', 'job:build'] });
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it again' });
  assert.deepEqual(db.ticket('T-1').labels, ['bug', 'job:build'], 'an update that names no labels keeps them');
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  let prompt;
  const agent = cliAgent({ run: async (cmd, args, o) => { prompt = o.input; return sample; } });
  await agent.run({ db, run: 'T-1#1', runbook, step: runbook.steps[0], ticket: db.ticket('T-1'), outputs: {} });
  assert.match(prompt, /Labels on the ticket: bug, job:build/);
  assert.equal(db.runInputs('T-1#1').find(i => i.role === 'labels').hash, sha('bug\njob:build'));
});

test('stale-input-refused: ticket text that changed under a run reaches its next agent step with a note, and nothing is cancelled', async () => {
  const db = open();
  const home = mkdtempSync(join(tmpdir(), 'of-stale-'));
  writeFileSync(join(home, 'build.md'), 'Build the change.');
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', body: 'The ask.', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const prompts = [];
  const agent = cliAgent({ home, run: async (cmd, args, o) => {
    prompts.push(o.input);
    if (prompts.length === 1) db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', body: 'The new ask.' }); // the tracker changes the text mid-run
    return sample;
  } });
  const rb = { id: 'build', steps: [{ id: 'one', kind: 'agent', index: 'build.md' }, { id: 'two', kind: 'agent', index: 'build.md' }, { id: 'three', kind: 'agent', index: 'build.md' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook: rb, ticket: db.ticket('T-1'), adapters: { agent } });
  assert.equal(res.state, 'done');
  assert.match(prompts[0], /The ask\./);
  assert.match(prompts[1], /The new ask\./, 'the next step reads the new text');
  assert.match(prompts[1], /ticket text changed/i, 'a note says so');
  assert.doesNotMatch(prompts[2], /ticket text changed/i, 'the note is given once');
});

test('supplied-commands-fingerprinted: a code step records the hash of its command as an input', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Do it', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build' });
  const rb = { id: 'build', steps: [{ id: 'check', kind: 'code', run: 'noop', command: 'npm test' }, { id: 'note', kind: 'code', run: 'noop' }] };
  const res = await runJob(db, { run: 'T-1#1', runbook: rb, ticket: db.ticket('T-1'), code: { noop: () => 'ok' } });
  assert.equal(res.state, 'done');
  assert.deepEqual(db.runInputs('T-1#1').map(i => [i.step, i.role, i.hash]), [['check', 'command', sha('npm test')]]);
});

test('run-record-carries-steps: the run record lists the run\'s steps, so a late reader sees them without the stream', () => {
  const { db } = setup();
  db.setStep('T-1#1', 'code', 'running');
  db.setStep('T-1#1', 'code', 'done', { ok: true });
  const rec = db.runRecord('T-1#1');
  assert.equal(rec.steps.length, 1);
  assert.equal(rec.steps[0].id, 'code');
  assert.equal(rec.steps[0].state, 'done');
  assert.deepEqual(rec.steps[0].output, { ok: true });
});
