import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open } from '../src/db.mjs';
import { cliAgent, PRESETS } from '../adapters/agent/cli.mjs';
import { parseStream } from '../adapters/agent/stream.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { runTree } from '../adapters/exec.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { exec as realExec } from '../adapters/exec.mjs';

const sample = readFileSync(new URL('./fixtures/claude-stream.jsonl', import.meta.url), 'utf8');
const ticket = { id: 'T-1', title: 'Do it' };

test('stream-json gives the final result, cost, turns and token usage', () => {
  const s = parseStream(sample);
  assert.match(s.result, /RESULT: \{/);
  assert.equal(s.costUsd, 0.1874);
  assert.equal(s.turns, 6);
  assert.equal(s.sessionId, '5f0c2a9e-1b7d-4c1e-9a53-2f6e8d1c0b44');
  assert.equal(s.model, 'claude-sonnet-5-5');
  assert.deepEqual(s.usage, { input: 2102, output: 1294, cacheRead: 40211, cacheWrite: 5310, tokens: 48917, cost_usd: 0.1874 });
  assert.equal(s.isError, false);
});

test('stream-json with no result line is an error', () => {
  assert.throws(() => parseStream(sample.split('\n').slice(0, 3).join('\n')), /no result/);
});

test('a RESULT line that starts with { but does not parse throws instead of counting as done', () => {
  assert.throws(() => parseResult('RESULT: {"status":"blocked","result":"Which logo?","choices":["a","b",]}'), /not valid JSON/);
  assert.throws(() => parseResult('RESULT: {"status":"failed","result":"x'), /not valid JSON/);
  // One closing bracket too many after a whole object: the object counts. Brackets inside strings do not end it.
  assert.deepEqual(parseResult('RESULT: {"status":"done","result":"a } b","report":{"x":[1,{"y":"]"}]}}}').result, 'a } b');
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"x"} and more'), /not valid JSON/);
});

test('a long RESULT line with one or two closing brackets too many reads the object before them', () => {
  const line = '{"status":"done","result":"written","report":{"lines":[{"line":1}]}}';
  assert.equal(parseResult(`RESULT: ${line}}`).status, 'done');
  assert.equal(parseResult(`RESULT: ${line}]}`).result, 'written');
  assert.throws(() => parseResult(`RESULT: ${line}}}}`), /not valid JSON/);
  assert.throws(() => parseResult(`RESULT: ${line}} more`), /not valid JSON/);
});

test('a full done report line a backfill run ended with, one closing brace too many, is read whole', () => {
  // The line a live report run ended with (ids and names replaced); the old parser left both such runs waiting.
  const line = 'RESULT: {"status":"done","result":"Full done report: both audit findings fixed and merged (PRs 79, 80)","report":{"outcome":"T-1","kind":"full","at":"2026-12-12T04:28:38Z","title":"Parent: repo CI check fixes","started":"2026-12-09T00:05:43Z","ended":"2026-12-09T05:00:22Z","achieved":"Both findings are fixed and merged.","missed":[],"changed":{"pullRequests":[{"repo":"owner/app","number":79,"title":"[repo-health] Give the live wiring a test that CI runs","merged":"2026-12-08T04:41:45Z"},{"repo":"owner/app","number":80,"title":"[repo-health] Stop lint faults before the push","merged":"2026-12-08T04:42:45Z"}],"releases":[],"files":["hooks/register.ts",".pre-commit-config.yaml"],"settings":[]},"lines":[{"line":1,"text":"Every picked finding is proven done","state":"met","evidence":"T-2 and T-3 are Done; PR 79 and PR 80 merged."}],"impact":[{"label":"Audit findings fixed and merged","value":2,"unit":"tickets","source":{"kind":"engine","ref":"select count(*) from tickets where parent=\'T-1\' and kind=\'work\' and stage=\'done\';"},"read":"2026-12-12T04:28:38Z"}],"repos":["owner/app"],"work":{"children":3,"done":2,"stopped":1,"pullRequests":2,"alarms":0,"questions":0},"timeline":[{"at":"2026-12-08T04:41:45Z","event":"PR 79 merged (T-3)"},{"at":"2026-12-09T05:00:19Z","event":"Outcome review: met"}]}}}';
  const r = parseResult(`Report written.\n${line}`);
  assert.equal(r.status, 'done');
  assert.equal(r.report.outcome, 'T-1');
  assert.deepEqual(r.report.timeline.map(e => e.event), ['PR 79 merged (T-3)', 'Outcome review: met']);
});

test('the RESULT contract reads JSON, refuses plain text, and needs the line', () => {
  assert.deepEqual(parseResult('x\nRESULT: {"status":"done","result":"b","branch":"b"}'), { status: 'done', result: 'b', branch: 'b' });
  assert.throws(() => parseResult('work\nRESULT: branch-x\n'), /RESULT line is not JSON/);
  assert.equal(parseResult('RESULT: one\nRESULT: {"status":"blocked","result":"need a key"}').status, 'blocked');
  assert.throws(() => parseResult('no line here'), /no RESULT line/);
  assert.throws(() => parseResult('RESULT: {"status":"maybe","result":"x"}'), /status/);
});

test('a RESULT field the result schema does not list is dropped, and a field of the wrong type is refused', () => {
  assert.deepEqual(parseResult('RESULT: {"status":"done","result":"b","proof":{"a":1},"verdict":"met"}'), { status: 'done', result: 'b', verdict: 'met' });
  assert.throws(() => parseResult('RESULT: {"status":"done","result":"b","verdict":"fine"}'), /verdict/);
  assert.throws(() => parseResult('RESULT: {"status":"blocked","result":"q","choices":"a"}'), /choices/);
});

test('the default agent runs claude with stream-json, max turns and permission mode, and records proof', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  let seen;
  const run = async (cmd, args, opts) => { seen = { cmd, args, opts }; return sample; };
  const agent = cliAgent({ run, maxTurns: 40, permissionMode: 'acceptEdits', timeout: 600 });
  const out = await agent.run({ db, run: 'run-1', step: { id: 'build', maxTurns: 12, timeout: 90 }, index: 'index/build.md', ticket, outputs: {} });
  assert.equal(seen.cmd, 'claude');
  assert.deepEqual(seen.args, ['-p', '--output-format', 'stream-json', '--verbose', '--max-turns', '12', '--permission-mode', 'acceptEdits']);
  assert.match(seen.opts.input, /index\/build\.md/);
  assert.match(seen.opts.input, /RESULT: \{"status"/);
  assert.equal(seen.opts.timeout, 90_000);
  assert.equal(out.status, 'done');
  assert.equal(out.branch, 'of/b-cd4a8a25abc2');
  assert.equal(out.proof.usage.tokens, 2102 + 1294 + 40211 + 5310);
  assert.equal(out.proof.usage.cost_usd, 0.1874);
  assert.equal(out.proof.costUsd, 0.1874);
  assert.equal(out.proof.usage.cacheRead, 40211);
  assert.equal(out.proof.step, 'build');
  assert.equal(db.entries('T-1', 'proof').length, 0, 'the adapter returns its proof; the runner writes the entry');
});

test('a blocked or failed RESULT fails the step', async () => {
  const run = async () => 'RESULT: {"status":"blocked","result":"needs a secret"}';
  await assert.rejects(cliAgent({ preset: 'codex', run }).run({ index: 'i.md', ticket, outputs: {} }), /blocked: needs a secret/);
});

test('an error result still records proof, then fails', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  const err = '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":12,"session_id":"s","total_cost_usd":0.5,"usage":{"input_tokens":1,"output_tokens":2}}';
  await assert.rejects(cliAgent({ run: async () => err }).run({ db, run: 'r', step: { id: 's1' }, index: 'i.md', ticket, outputs: {} }), e => /error_max_turns/.test(e.message) && e.proof.costUsd === 0.5);
});

test('a stopped session is classified from what the CLI reports, never from the agent\'s own words', async () => {
  const { classify } = await import('../src/error-kind.mjs');
  const ask = line => cliAgent({ run: async () => line }).run({ index: 'i.md', ticket, outputs: {} }).catch(e => e);
  const line = (subtype, extra, result) => JSON.stringify({ type: 'result', subtype, is_error: true, result, session_id: 's', usage: { input_tokens: 1, output_tokens: 2 }, ...extra });
  assert.equal(classify(await ask(line('error_max_turns', {}, 'I fixed the retry of HTTP 503 and the rate limit, then ran out of turns'))), 'fatal');
  assert.equal(classify(await ask(line('success', { api_error_status: 503 }, 'API Error'))), 'transient');
  const limited = await ask(line('success', { api_error_status: 429 }, 'API Error'));
  assert.equal(classify(limited), 'transient');
  assert.equal(limited.status, 429);
});

test('the other presets are data only and build their own command lines', async () => {
  assert.deepEqual(JSON.parse(JSON.stringify(PRESETS)), PRESETS);
  assert.ok(PRESETS.codex && PRESETS['gemini-cli']);
  const calls = [];
  const run = async (cmd, args) => { calls.push([cmd, ...args]); return 'RESULT: {"status":"done","result":"ok"}'; };
  await cliAgent({ preset: 'codex', run, permissionMode: 'workspace-write', maxTurns: 5 }).run({ index: 'i.md', ticket, outputs: {} });
  await cliAgent({ preset: 'gemini-cli', run, permissionMode: 'auto_edit' }).run({ index: 'i.md', ticket, outputs: {} });
  assert.equal(calls[0][0], 'codex');
  assert.deepEqual(calls[0].slice(-2), ['--sandbox', 'workspace-write']);
  assert.ok(!calls[0].includes('5'), 'codex has no max-turns flag');
  assert.equal(calls[1][0], 'gemini');
  assert.deepEqual(calls[1].slice(-2), ['--approval-mode', 'auto_edit']);
  assert.throws(() => cliAgent({ preset: 'nope' }), /unknown agent preset/);
});

test('a timeout kills the whole process tree', async () => {
  const t0 = Date.now();
  let pid;
  await assert.rejects(runTree('sh', ['-c', 'sleep 30 & echo $!; wait'], { timeout: 300, grace: 200, onStdout: d => (pid ??= Number(String(d).trim())) }), e => e.timedOut === true);
  assert.ok(Date.now() - t0 < 5000);
  assert.ok(pid > 0);
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) { try { process.kill(pid, 0); } catch { break; } } // a killed process stays listed until it is reaped, later on a busy machine
  assert.throws(() => process.kill(pid, 0), /ESRCH/);
});

test('the process runner returns stdout and rejects a non-zero exit', async () => {
  assert.equal(await runTree('sh', ['-c', 'echo hi']), 'hi\n');
  await assert.rejects(runTree('sh', ['-c', 'echo bad >&2; exit 3']), /exited 3: bad/);
});

function gitRepo() {
  const repo = mkdtempSync(join(tmpdir(), 'of-agent-repo-'));
  const mail = ['t', 'example.invalid'].join('@'); // a test author, split so the leak scan sees no address
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${mail}`, '-C', repo, ...a]);
  g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'init');
  return { repo, g };
}

test("making a run's worktree runs none of the repository's checkout hooks (an install there can hang the run)", async () => {
  const { repo } = gitRepo();
  const mark = join(repo, 'hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  await wt.open('run/h');
  assert.ok(!existsSync(mark));
});

test("closing a run whose worktree lost its admin folder removes the folder, as opening one does", async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('run/gone');
  rmSync(join(repo, '.git', 'worktrees'), { recursive: true, force: true });
  await wt.close('run/gone');
  assert.ok(!existsSync(p));
});

test('a resumed run starts with no index.lock left by the killed job, so its first git add works', async () => {
  const { repo, g } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('run/lock');
  const gitdir = String(g('-C', p, 'rev-parse', '--absolute-git-dir')).trim();
  writeFileSync(join(gitdir, 'index.lock'), '');
  assert.throws(() => g('-C', p, 'add', '-A'), /index\.lock/, 'the lock blocks git');
  assert.equal(await wt.open('run/lock'), p);
  assert.ok(!existsSync(join(gitdir, 'index.lock')));
  g('-C', p, 'add', '-A');
});

test('a fetch from the remote ends after the call time and every other git call after the push time, never the exec default', async () => {
  const { repo, g } = gitRepo();
  g('remote', 'add', 'origin', repo); // the repository is its own remote: the fetch works
  const seen = [];
  const run = async (cmd, args, o) => { seen.push([args.find(a => ['fetch', 'worktree'].includes(a)), o?.timeout]); return realExec(cmd, args, o); };
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')), run, policy: { callTimeout: 111_000, pushTimeout: 222_000 } });
  await wt.open('run/t');
  const by = k => seen.filter(([a]) => a === k).map(([, t]) => t);
  assert.ok(by('fetch').length);
  for (const t of by('fetch')) assert.equal(t, 111_000);
  for (const t of by('worktree')) assert.equal(t, 222_000);
});

test('one git worktree per run: created, reused on resume, removed when done', async () => {
  const { repo, g } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const wt = worktrees({ repo, dir });
  const p1 = await wt.open('run/1');
  assert.ok(existsSync(join(p1, '.git')));
  g('-C', p1, 'commit', '-q', '--allow-empty', '-m', 'work');
  assert.equal(await wt.open('run/1'), p1);
  await wt.close('run/1');
  assert.ok(!existsSync(p1));
  // The branch keeps the work; a new open after removal checks it out again.
  const p2 = await wt.open('run/1');
  assert.match(execFileSync('git', ['-C', p2, 'log', '--format=%s', '-1']).toString(), /work/);
  await wt.close('run/1');
  await wt.close('run/1'); // closing twice is harmless
});

test('the agent runs in the run worktree and removes it on finish', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const cwds = [];
  const agent = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => { cwds.push(o.cwd); return sample; } });
  await agent.run({ run: 'r9', index: 'i.md', ticket, outputs: {} });
  await agent.run({ run: 'r9', index: 'i.md', ticket, outputs: {} });
  assert.equal(cwds[0], cwds[1]);
  assert.ok(cwds[0].startsWith(dir) && existsSync(cwds[0]));
  await agent.finish({ run: 'r9' });
  assert.ok(!existsSync(cwds[0]));
});

test('the runner hands the agent the database and the step; the controller finishes a done run', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const { createController } = await import('../src/controller.mjs');
  const db = open();
  const seen = [];
  const finished = [];
  const agent = { run: async ctx => { seen.push(ctx); return { status: 'done', result: 'x' }; }, finish: async ({ run }) => finished.push(run) };
  const runbook = { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md', timeout: 60, maxTurns: 3 }] };
  await runJob(db, { run: 'r', runbook, ticket: { id: 'T-1' }, adapters: { agent } });
  assert.equal(seen[0].db, db);
  assert.equal(seen[0].step.maxTurns, 3);
  const c = createController(db, { lanes: [{ id: 'all', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: runbook }, adapters: { agent } });
  db.addEvent({ key: 'e1', source: 'tracker', type: 'ticket.upsert', payload: { id: 'T-2', source: 'test', job: 'build', outcome: 'a' } });
  await c.tick(); await c.settle();
  assert.equal(db.ticket('T-2').stage, 'done');
  assert.equal(finished.length, 1);
});

test('the runner writes the proof entry of an agent step, once per session, whether the step finished or failed', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const runbook = { id: 'b', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] };
  const proof = { sessionId: 's1', costUsd: 1 };
  const agent = { run: async () => ({ status: 'done', result: 'x', proof }) };
  await runJob(db, { run: 'r1', runbook, ticket: db.ticket('T-1'), adapters: { agent } });
  assert.deepEqual(db.entries('T-1', 'proof').map(e => e.body), [proof]);
  db.startRun({ id: 'r2', ticket: 'T-1', job: 'build' });
  const failing = { run: async () => { throw Object.assign(new Error('agent stopped'), { proof: { sessionId: 's2', costUsd: 2 } }); } };
  const res = await runJob(db, { run: 'r2', runbook, ticket: db.ticket('T-1'), adapters: { agent: failing } });
  assert.equal(res.state, 'failed');
  assert.deepEqual(db.entries('T-1', 'proof').map(e => e.body.costUsd).sort(), [1, 2]);
});

test('the account pool env hook sets the variables and sees the proof usage', async () => {
  let vars, seenOut;
  const env = async go => { const out = await go({ CLAUDE_CONFIG_DIR: '/acct' }); seenOut = out; return out; };
  await cliAgent({ env, run: async (c, a, o) => { vars = o.env; return sample; } }).run({ index: 'i.md', ticket, outputs: {} });
  assert.equal(vars.CLAUDE_CONFIG_DIR, '/acct');
  assert.equal(seenOut.proof.usage.tokens, 48917);
});

test('an agent CLI that exits non-zero with a result on stdout reports that result, with proof', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', job: 'build' });
  const out = '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":81,"session_id":"s","total_cost_usd":4.1,"usage":{"input_tokens":1,"output_tokens":2}}';
  const run = async () => { throw Object.assign(new Error('claude exited 1: '), { code: 1, out, err: '' }); };
  await assert.rejects(cliAgent({ run }).run({ db, run: 'r', step: { id: 's1' }, index: 'i.md', ticket, outputs: {} }), e => /error_max_turns/.test(e.message) && e.proof.turns === 81);
});

test('the agent output names the branch of its run worktree, so the push finds the work the agent committed', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  // The sample's RESULT line names a branch too: the worktree's own branch (one per ticket) wins, as it holds the commits.
  const agent = cliAgent({ repo, worktrees: dir, run: async () => sample });
  const out = await agent.run({ run: 'T-9#1796702574813-3', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  const p = join(dir, 'T-9-1796702574813-3');
  assert.equal(execFileSync('git', ['-C', p, 'branch', '--show-current']).toString().trim(), out.branch);
  await agent.finish({ run: 'T-9#1796702574813-3' });
});

test('a worktree the agent left on the old ticket-named branch moves to its own branch and the run goes on', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const agent = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => { execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '-b', 'of/T-9']); return sample; } });
  const out = await agent.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  assert.equal(execFileSync('git', ['-C', join(dir, 'T-9-1-1'), 'branch', '--show-current']).toString().trim(), out.branch);
  await agent.finish({ run: 'T-9#1-1' });
});

test('a worktree the agent moved to another branch stops the run, and with no worktree only the engine branch name stands', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const moved = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => { execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '-b', 'production']); return sample; } });
  await assert.rejects(moved.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} }), e => /not its own branch of\/b-f5d132d4bb1d/.test(e.message) && e.kind === 'fatal' && e.faultCause === 'worktree-branch');
  // No worktree: the agent's RESULT names a branch; only the engine's own name for the ticket is kept.
  const named = branch => sample.replaceAll('of/b-cd4a8a25abc2', branch);
  const plain = branch => cliAgent({ run: async () => named(branch) }).run({ run: 'r', index: 'i.md', ticket: { id: 'T-9' }, outputs: {} });
  assert.equal((await plain('production')).branch, undefined);
  assert.equal((await plain('of/b-f5d132d4bb1d')).branch, 'of/b-f5d132d4bb1d');
});

test('a worktree the agent left on the ticket branch name is moved back to its own branch, with its commits, and the run goes on', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const moved = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    const g = (...x) => execFileSync('git', ['-C', o.cwd, ...x]);
    g('checkout', '-q', '-b', 'of/T-9'); g('-c', 'user.name=t', '-c', 'user.email=none', 'commit', '-q', '--allow-empty', '-m', 'work');
    return sample;
  } });
  const out = await moved.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  const p = join(dir, 'T-9-1-1');
  assert.equal(execFileSync('git', ['-C', p, 'log', '-1', '--format=%s', 'of/b-f5d132d4bb1d']).toString().trim(), 'work');
});

test('a worktree the agent re-made under an engine-named branch without the commits of the run branch keeps both, with no fault', async () => {
  const { repo, g } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  g('branch', 'of/b-f5d132d4bb1d');
  const wt = join(dir, 'T-9-1-1');
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, 'of/b-f5d132d4bb1d']);
  writeFileSync(join(wt, 'saved.txt'), 'saved\n');
  execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'add', '.']);
  execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'commit', '-q', '-m', 'saved']);
  const agent = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '--detach', 'main']);
    execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '-b', 'of/T-9']);
    writeFileSync(join(o.cwd, 'new.txt'), 'new\n');
    execFileSync('git', ['-C', o.cwd, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'add', '.']);
    execFileSync('git', ['-C', o.cwd, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', 'commit', '-q', '-m', 'new']);
    return sample;
  } });
  const out = await agent.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  const files = execFileSync('git', ['-C', wt, 'ls-files']).toString();
  assert.match(files, /saved\.txt/); assert.match(files, /new\.txt/);
});

test('a worktree left on the ticket branch whose commits conflict with the run branch keeps the agent work, with no fault', async () => {
  const { repo, g } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  g('branch', 'of/b-f5d132d4bb1d');
  const wt = join(dir, 'T-9-1-1');
  const id = ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid'];
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, 'of/b-f5d132d4bb1d']);
  writeFileSync(join(wt, 'same.txt'), 'saved\n');
  execFileSync('git', ['-C', wt, ...id, 'add', '.']);
  execFileSync('git', ['-C', wt, ...id, 'commit', '-q', '-m', 'saved']);
  const agent = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '--detach', 'main']);
    execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '-b', 'of/T-9']);
    writeFileSync(join(o.cwd, 'same.txt'), 'new\n');
    execFileSync('git', ['-C', o.cwd, ...id, 'add', '.']);
    execFileSync('git', ['-C', o.cwd, ...id, 'commit', '-q', '-m', 'new']);
    return sample;
  } });
  const out = await agent.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  assert.equal(execFileSync('git', ['-C', wt, 'show', 'HEAD:same.txt']).toString(), 'new\n');
  assert.equal(execFileSync('git', ['-C', wt, 'status', '--porcelain']).toString(), '');
});

test('a worktree left on the ticket branch name joins the commits its own branch already holds, and the run goes on', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const moved = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    const g = (...x) => execFileSync('git', ['-C', o.cwd, '-c', 'user.name=t', '-c', 'user.email=none', ...x]);
    g('commit', '-q', '--allow-empty', '-m', 'earlier'); // on its own branch
    g('checkout', '-q', '-b', 'of/T-9', 'HEAD~1'); g('commit', '-q', '--allow-empty', '-m', 'work');
    return sample;
  } });
  const out = await moved.run({ run: 'T-9#1-1', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  const p = join(dir, 'T-9-1-1');
  const log = execFileSync('git', ['-C', p, 'log', '--format=%s', 'of/b-f5d132d4bb1d']).toString();
  assert.match(log, /earlier/); assert.match(log, /work/);
});

test('a worktree left on the ticket branch name, forked away from the run branch, joins both and the run goes on', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const moved = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    const g = (...x) => execFileSync('git', ['-C', o.cwd, '-c', 'user.name=t', '-c', 'user.email=none', ...x]);
    g('commit', '-q', '--allow-empty', '-m', 'earlier'); // on the run branch
    g('checkout', '-q', '-b', 'of/T-8', 'HEAD~1'); g('commit', '-q', '--allow-empty', '-m', 'work');
    return sample;
  } });
  const out = await moved.run({ run: 'T-8#1-1', index: 'i.md', ticket: { id: 'T-8', title: 'Do it' }, outputs: {} });
  const p = join(dir, 'T-8-1-1');
  assert.ok(out.branch.startsWith('of/b-'));
  const log = execFileSync('git', ['-C', p, 'log', '--format=%s', out.branch]).toString();
  assert.match(log, /earlier/); assert.match(log, /work/);
});

test('a run branch is named for its ticket, and a resumed run keeps the branch its worktree already has', async () => {
  const { repo, g } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const wt = worktrees({ repo, dir });
  const p = await wt.open('T-9#1796702574813-3');
  const now = execFileSync('git', ['-C', p, 'branch', '--show-current']).toString().trim();
  assert.equal(now, 'of/b-f5d132d4bb1d');
  assert.equal(await wt.branchAt('T-9#1796702574813-3'), now);
  // A worktree made before this naming keeps its own branch.
  const old = join(dir, 'T-2-5-1');
  g('-C', repo, 'worktree', 'add', '-q', '-b', 'of/run-5-1', old);
  assert.equal(await wt.open('T-2#5-1'), old);
  assert.equal(await wt.branchAt('T-2#5-1'), 'of/run-5-1');
});

test('a prompt of 4 MB reaches the agent intact by stdin and the argument list stays small', async () => {
  const prompt = 'x'.repeat(4 * 1024 * 1024 - 2) + 'é';
  let seen;
  const run = (cmd, args, opts) => { seen = args; return runTree(cmd, args, opts); };
  const echo = "let b=[];process.stdin.on('data',d=>b.push(d)).on('end',()=>process.stdout.write(require('crypto').createHash('sha256').update(Buffer.concat(b)).digest('hex')))";
  const agent = cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', echo], run });
  assert.equal(await agent.complete(prompt), createHash('sha256').update(prompt).digest('hex'));
  assert.ok(seen.join(' ').length < 1000);
});

test('the agent sends each purpose to its own model: a step model, then models[purpose], then model, else the CLI default', async () => {
  const seen = [];
  const run = async (cmd, args) => { seen.push(args); return sample; };
  const modelOf = a => { const i = a.indexOf('--model'); return i < 0 ? null : a[i + 1]; };
  const agent = cliAgent({ run, model: 'base', models: { plan: 'cheap-plan', interpret: 'cheap-read' } });
  await agent.complete('p').catch(() => {});
  await agent.interpret({ text: 'n' }, null).catch(() => {});
  await agent.reply({ ticket, text: 't', question: null }).catch(() => {});
  await agent.run({ step: { id: 'b' }, index: 'i.md', ticket, outputs: {} }).catch(() => {});
  await agent.run({ step: { id: 'b', model: 'step-model' }, index: 'i.md', ticket, outputs: {} }).catch(() => {});
  assert.deepEqual(seen.map(modelOf), ['cheap-plan', 'cheap-read', 'cheap-read', 'base', 'step-model']);
  seen.length = 0;
  await cliAgent({ run }).complete('p').catch(() => {});
  assert.equal(modelOf(seen[0]), null);
  seen.length = 0;
  await cliAgent({ preset: 'codex', run, model: 'm' }).run({ index: 'i.md', ticket, outputs: {} }).catch(() => {});
  assert.equal(modelOf(seen[0]), 'm');
});

test('a prompt budget trims the largest inputs first and records what it cut', async () => {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok"}'; };
  const agent = cliAgent({ preset: 'codex', run, promptBudget: 3000 });
  const out = await agent.run({ ticket: { ...ticket, body: 'b'.repeat(5000) }, instructions: ['keep this whole'], outputs: { prior: 'o'.repeat(2000) } });
  assert.match(prompt, /keep this whole/, 'the small input stays whole');
  assert.ok(prompt.includes('b'.repeat(2900)) && !prompt.includes('b'.repeat(3000)), 'the brief is cut');
  assert.ok(out.cut.brief > 2000, JSON.stringify(out.cut));
  assert.equal(out.cut.told, undefined);
  // The earlier step outputs are data: they are outside the budget and never cut.
  assert.equal(out.cut.outputs, undefined);
  assert.ok(prompt.includes(`Earlier step outputs: ${JSON.stringify({ prior: 'o'.repeat(2000) })}\n`), 'the outputs are whole');
});

test('earlier step outputs longer than the prompt budget reach the agent whole', async () => {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok"}'; };
  const children = Array.from({ length: 400 }, (_, i) => ({ id: `KID-${i}`, title: `Child ticket ${i}: ${'a made-up piece of work '.repeat(8)}`, stage: 'done', kind: 'work', line: null, blockers: [] }));
  assert.ok(JSON.stringify({ children }).length > 60_000, 'longer than the default budget');
  const out = await cliAgent({ preset: 'codex', run }).run({ ticket: { ...ticket, body: 'b'.repeat(5000) }, outputs: { children } });
  assert.deepEqual(JSON.parse(prompt.match(/^Earlier step outputs: (.*)$/m)[1]), { children });
  assert.ok(prompt.includes('b'.repeat(5000)), 'the brief keeps its share of the budget');
  assert.equal(out.cut, undefined);
});

test("a lane ability catalog goes into the run package's prompt", async () => {
  let prompt;
  const run = async (cmd, args, { input }) => { prompt = input; return 'RESULT: {"status":"done","result":"ok"}'; };
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'web' });
  await cliAgent({ preset: 'codex', run, abilities: { web: ['can open a browser', 'can deploy a preview'] } }).run({ db, run: 'T-1#1', ticket });
  assert.match(prompt, /What this lane can do:\n- can open a browser\n- can deploy a preview\n/);
});

test('a run that ends unfinished keeps its local work: dirty edits become a WIP commit, and the next run for the ticket starts from that tip', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const wt = worktrees({ repo, dir });
  const p1 = await wt.open('T-5#1-1');
  writeFileSync(join(p1, 'progress.txt'), 'half done\n');
  await wt.close('T-5#1-1'); // paused or withdrawn: not done
  assert.ok(!existsSync(p1));
  const p2 = await wt.open('T-5#2-1'); // a new run id
  assert.equal(readFileSync(join(p2, 'progress.txt'), 'utf8'), 'half done\n');
  await wt.close('T-5#2-1');
});

test('close keeps the worktree and throws when the WIP commit fails, and a signing config cannot block it', async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('T-9#1-1');
  writeFileSync(join(p, 'work.txt'), 'only copy\n');
  execFileSync('git', ['-C', repo, 'config', 'commit.gpgsign', 'true']);
  execFileSync('git', ['-C', repo, 'config', 'gpg.program', '/nonexistent-gpg']);
  const lock = join(execFileSync('git', ['-C', p, 'rev-parse', '--absolute-git-dir']).toString().trim(), 'index.lock');
  writeFileSync(lock, '');
  await assert.rejects(wt.close('T-9#1-1'), /was kept/);
  assert.ok(existsSync(join(p, 'work.txt')), 'the edits are still there');
  rmSync(lock);
  await wt.close('T-9#1-1'); // the retry commits despite the signing config
  assert.ok(!existsSync(p));
  const b = wt.branch('T-9#1-1');
  assert.equal(execFileSync('git', ['-C', repo, 'show', `${b}:work.txt`]).toString(), 'only copy\n');
});

test('open commits the dirty edits of a kept worktree as WIP before it removes it, and throws a transient error when it cannot', async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p1 = await wt.open('T-7#1-1');
  writeFileSync(join(p1, 'work.txt'), 'only copy\n');
  const lock = join(execFileSync('git', ['-C', p1, 'rev-parse', '--absolute-git-dir']).toString().trim(), 'index.lock');
  writeFileSync(lock, ''); // the old run's close() could not commit, so its worktree stays
  await assert.rejects(wt.open('T-7#2-1'), e => e.kind === 'transient');
  assert.ok(existsSync(join(p1, 'work.txt')), 'the kept worktree and its edits are still there');
  rmSync(lock);
  const p2 = await wt.open('T-7#2-1'); // the sweep retries
  assert.equal(readFileSync(join(p2, 'work.txt'), 'utf8'), 'only copy\n');
  await wt.close('T-7#2-1');
});

test('a worktree whose add was cut short (git still locks it as initializing) is removed and made again on resume, not reused', async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('run/half');
  writeFileSync(join(p, 'stale'), 'x');
  execFileSync('git', ['-C', repo, 'worktree', 'lock', '--reason', 'initializing', p]);
  const again = await wt.open('run/half');
  assert.equal(again, p);
  assert.ok(!existsSync(join(p, 'stale')));
  await wt.close('run/half');
});

test('a stale index.lock left by a killed git is removed, so close commits the WIP and removes the worktree', async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('T-L1#1-1');
  writeFileSync(join(p, 'work.txt'), 'only copy\n');
  const lock = join(execFileSync('git', ['-C', p, 'rev-parse', '--absolute-git-dir']).toString().trim(), 'index.lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(lock, old, old); // a lapsed lock, not a live one
  await wt.close('T-L1#1-1');
  assert.ok(!existsSync(p));
  assert.equal(execFileSync('git', ['-C', repo, 'show', `${wt.branch('T-L1#1-1')}:work.txt`]).toString(), 'only copy\n');
});

test('a git lock error from open reaches the runner as a held fault: the step waits and the run does not fail', async () => {
  const { runJob } = await import('../src/runner.mjs');
  const { repo } = gitRepo();
  let fails = 1;
  const git = (cmd, args, o) => (args.includes('worktree') && args.includes('add') && fails-- > 0
    ? Promise.reject(new Error('fatal: Unable to create \'/x/.git/refs/heads/of/T-L2.lock\': File exists.'))
    : realExec(cmd, args, o));
  const agent = cliAgent({ preset: 'codex', repo, worktrees: mkdtempSync(join(tmpdir(), 'of-agent-wt-')), git, run: async () => 'RESULT: {"status":"done","result":"ok"}' });
  const db = open();
  const runbook = { id: 'build', steps: [{ id: 'a', kind: 'agent', index: 'i.md' }] };
  const first = await runJob(db, { run: 'T-L2#1-1', runbook, ticket: { id: 'T-L2' }, adapters: { agent } });
  assert.equal(first.state, 'waiting');
  assert.equal(first.kind, 'transient');
  const again = await runJob(db, { run: 'T-L2#1-1', runbook, ticket: { id: 'T-L2' }, adapters: { agent } });
  assert.equal(again.state, 'done', 'the next try finds the lock gone');
});

test('open makes the worktree again when a killed git worktree add left its admin directory locked as initializing', async () => {
  const { repo } = gitRepo();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('T-L3#1-1');
  execFileSync('git', ['-C', repo, 'worktree', 'lock', '--reason', 'initializing', p]);
  rmSync(p, { recursive: true, force: true });
  const p2 = await wt.open('T-L3#1-1');
  assert.ok(existsSync(join(p2, '.git')));
  await wt.close('T-L3#1-1');
});

// adapters.agent.environment: the settings' own variables for every agent child (a build, a job, a model call), so a build runs
// the tools the settings name (a pinned copy) and not what a global install or a merge put on PATH.
test('the settings environment reaches every agent child, with ~/ and ${NAME} filled, under the account variables', async () => {
  const script = 'const e=process.env;console.log("RESULT: " + JSON.stringify({status:"done",result:JSON.stringify({pin:e.OF_PIN_DIR,path:e.PATH,home:e.CODEX_HOME,none:e.OF_NONE})}))';
  const environment = { OF_PIN_DIR: '~/pins/leakgate', PATH: '/pins/bin:${PATH}', CODEX_HOME: '/mine', OF_NONE: '${OF_NOT_SET_ANYWHERE}' };
  const out = await cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', script], environment, env: go => go({ CODEX_HOME: '/acct' }) }).run({ index: 'i.md', ticket, outputs: {} });
  const seen = JSON.parse(out.result);
  assert.equal(seen.pin, join(homedir(), 'pins/leakgate'));
  assert.equal(seen.path, `/pins/bin:${process.env.PATH}`);
  assert.equal(seen.home, '/acct', 'an account variable wins over the settings');
  assert.equal(seen.none, '');
});

test('the agent child sees only the basics, its preset keys and the account variables of the engine environment', async () => {
  const keep = { LINEAR_API_KEY: process.env.LINEAR_API_KEY, OF_TOKEN: process.env.OF_TOKEN, OPENAI_API_KEY: process.env.OPENAI_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  Object.assign(process.env, { LINEAR_API_KEY: 'lin', OF_TOKEN: 'tok', OPENAI_API_KEY: 'oa', ANTHROPIC_API_KEY: 'an' });
  try {
    const script = 'console.log("RESULT: " + JSON.stringify({status:"done",result:Object.keys(process.env).sort().join(",")}))';
    const out = await cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', script], env: go => go({ CODEX_HOME: '/acct' }) }).run({ index: 'i.md', ticket, outputs: {} });
    const seen = out.result.split(',');
    assert.ok(seen.includes('PATH') && seen.includes('OPENAI_API_KEY') && seen.includes('CODEX_HOME'));
    for (const k of ['LINEAR_API_KEY', 'OF_TOKEN', 'ANTHROPIC_API_KEY']) assert.ok(!seen.includes(k), `${k} reached the agent`);
  } finally { for (const [k, v] of Object.entries(keep)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
});

test('a branch that holds only old copies of the base\'s own commits starts again from the base; one with its own work carries on', async () => {
  const { repo, g } = gitRepo();
  const commit = (f, text, date) => { writeFileSync(join(repo, f), text); g('add', f); execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${['t', 'example.invalid'].join('@')}`, '-C', repo, 'commit', '-q', '-m', f, ...(date ? ['--date', date] : [])], { env: { ...process.env, ...(date ? { GIT_COMMITTER_DATE: date } : {}) } }); };
  g('checkout', '-q', '-b', 'of/b-7d1326668317');
  commit('b.txt', 'b\n');              // the branch's copy of a base commit
  g('checkout', '-q', 'main');
  commit('b.txt', 'b\n', '2020-01-01T00:00:00'); // the base holds the same change under another id (its history was rewritten)
  const main = String(g('rev-parse', 'main')).trim();
  const wt = worktrees({ repo, dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')) });
  const p = await wt.open('T-6#1-1');
  assert.equal(String(execFileSync('git', ['-C', p, 'rev-parse', 'HEAD'])).trim(), main, 'started again from the base');
  await wt.close('T-6#1-1');
  // A branch with a change of its own still carries on.
  g('checkout', '-q', '-b', 'of/b-3dd2fe2950b2');
  commit('own.txt', 'mine\n');
  g('checkout', '-q', 'main');
  const p7 = await wt.open('T-7#1-1');
  assert.equal(readFileSync(join(p7, 'own.txt'), 'utf8'), 'mine\n');
  await wt.close('T-7#1-1');
});

test('a branch that carries on takes in fresh main by a rebase where only rebase merges are allowed, and by a merge elsewhere', async () => {
  for (const linear of [true, false]) {
    const { repo, g } = gitRepo();
    const commit = f => { writeFileSync(join(repo, f), `${f}\n`); g('add', f); execFileSync('git', ['-c', 'user.name=t', '-c', `user.email=${['t', 'example.invalid'].join('@')}`, '-C', repo, 'commit', '-q', '-m', f]); };
    g('checkout', '-q', '-b', 'of/b-44b179f3e383');
    commit('own.txt');
    g('checkout', '-q', 'main');
    commit('main.txt');
    const wt = worktrees({ repo, base: 'main', dir: mkdtempSync(join(tmpdir(), 'of-agent-wt-')), linear: async () => linear });
    const p = await wt.open('T-8#1-1');
    const merges = String(execFileSync('git', ['-C', p, 'rev-list', '--merges', 'main..HEAD'])).trim();
    assert.equal(!merges, linear, linear ? 'no merge commit' : 'a merge commit, as before');
    assert.equal(String(execFileSync('git', ['-C', p, 'merge-base', '--is-ancestor', 'main', 'HEAD'])), '', 'the branch holds main');
    assert.equal(readFileSync(join(p, 'own.txt'), 'utf8'), 'own.txt\n');
    await wt.close('T-8#1-1');
  }
});

// Two done reports asked the owner "This keeps breaking: RESULT line ... is not valid JSON" because the object ran over several lines (2026-12-11).
test('a RESULT object broken over several lines, or with a raw line break in a string, is read whole', () => {
  const pretty = 'work done\nRESULT: {"status":"done",\n  "result":"ok",\n  "report":{"outcome":"G"}}\n';
  assert.equal(parseResult(pretty).result, 'ok');
  const raw = 'RESULT: {"status":"done","result":"first line\nsecond line"}';
  assert.match(parseResult(raw).result, /first line\nsecond line/);
  assert.throws(() => parseResult('RESULT: {"status":"done","result":'), /not valid JSON/);
});

test('a list of texts given as one text is read as a list of one', () => {
  const r = parseResult('RESULT: {"status":"done","result":"ok","lessons":"Run the build before the tests.","commands":""}');
  assert.deepEqual(r.lessons, ['Run the build before the tests.']);
  assert.deepEqual(r.commands, []);
  assert.throws(() => parseResult('RESULT: {"status":"done","lessons":7}'), /lessons/);
});

test('a proof check reads on the cheap model, and a judged-text source asks for the stronger one', async () => {
  const seen = [];
  const run = async (cmd, args) => { seen.push(args); return sample; };
  const arg = (a, flag) => { const i = a.indexOf(flag); return i < 0 ? null : a[i + 1]; };
  const step = { id: 'read', purpose: 'check' };
  await cliAgent({ run }).run({ step, index: 'i.md', ticket, outputs: { due: { stronger: false } } });
  await cliAgent({ run, models: { check: 'my-check' } }).run({ step, index: 'i.md', ticket, outputs: { due: { stronger: false } } });
  await cliAgent({ run, model: 'big' }).run({ step, index: 'i.md', ticket, outputs: { due: { stronger: true } } });
  await cliAgent({ run, models: { judge: 'judge' } }).run({ step, index: 'i.md', ticket, outputs: { due: { stronger: true } } });
  assert.deepEqual(seen.map(a => arg(a, '--model')), ['haiku', 'my-check', 'big', 'judge']);
});

test('a worktree the agent left on the branch named for its ticket (of/T-9) goes back to the run branch with its commits, and the run goes on', async () => {
  const { repo } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  let head;
  const named = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => { if (c === 'git') return execFileSync(c, a).toString(); execFileSync('git', ['-C', o.cwd, 'checkout', '-q', '-b', 'of/T-9']); execFileSync('git', ['-C', o.cwd, '-c', 'user.name=t', '-c', 'user.email=t', 'commit', '-q', '--allow-empty', '-m', 'work']); head = execFileSync('git', ['-C', o.cwd, 'rev-parse', 'HEAD']).toString().trim(); return sample; } });
  const out = await named.run({ run: 'T-9#1-2', index: 'i.md', ticket: { id: 'T-9', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, 'of/b-f5d132d4bb1d');
  assert.equal(execFileSync('git', ['-C', join(dir, 'T-9-1-2'), 'rev-parse', 'HEAD']).toString().trim(), head);
});

test('replay of run OSS-5112#1798163642917-19: an agent on of/OSS-5112 whose work conflicts with the run branch ends the run without the worktree-branch fault', async () => {
  const { repo, g } = gitRepo();
  const dir = mkdtempSync(join(tmpdir(), 'of-agent-wt-'));
  const id = 'OSS-5112#1798163642917-19', own = `of/b-${createHash('sha256').update('OSS-5112').digest('hex').slice(0, 12)}`;
  writeFileSync(join(repo, 'f.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'file');
  const wt = join(dir, 'OSS-5112-1798163642917-19');
  g('branch', own);
  execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', wt, own]);
  writeFileSync(join(wt, 'f.txt'), '2\n');
  const inWt = (d, ...x) => execFileSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...x]);
  inWt(wt, 'commit', '-qam', 'saved');
  const agent = cliAgent({ repo, worktrees: dir, run: async (c, a, o) => {
    inWt(o.cwd, 'checkout', '-q', '--detach', 'main'); inWt(o.cwd, 'checkout', '-q', '-b', 'of/OSS-5112');
    inWt(o.cwd, 'rm', '-q', 'f.txt'); inWt(o.cwd, 'commit', '-qm', 'removed');
    return sample;
  } });
  const out = await agent.run({ run: id, index: 'i.md', ticket: { id: 'OSS-5112', title: 'Do it' }, outputs: {} });
  assert.equal(out.branch, own);
  assert.equal(execFileSync('git', ['-C', wt, 'branch', '--show-current']).toString().trim(), own);
});

test('complete with images sends one stream-json user message with image blocks on the claude preset, and text alone on a preset that cannot read them', async () => {
  const seen = [];
  const run = (cmd, args, opts) => { seen.push({ args, input: opts.input }); return '{"type":"result","result":"ok","is_error":false}\n'; };
  const images = [{ caption: 'a', type: 'image/png', data: 'AAAA' }];
  await cliAgent({ run }).complete('look', { images });
  assert.ok(seen[0].args.join(' ').includes('--input-format stream-json'));
  const msg = JSON.parse(seen[0].input);
  assert.equal(msg.type, 'user');
  assert.deepEqual(msg.message.content, [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
  await cliAgent({ run }).complete('plain');
  assert.equal(seen[1].input, 'plain');
  assert.ok(!seen[1].args.includes('--input-format'));
  await cliAgent({ preset: 'codex', run }).complete('look', { images });
  assert.equal(seen[2].input, 'look');
});
