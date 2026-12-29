// Four rules over every ask and push: the owner's words are never lost; he is never asked what no answer can change or the same thing
// twice; an agent run may push its own branches, screened; and an identifier or a binary file's bytes are no new web address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { open } from '../src/db.mjs';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { runJob } from '../src/runner.mjs';
import { answer, ask } from '../src/questions.mjs';
import { capDecision } from '../src/outcomes.mjs';
import { screenDiff } from '../src/screen.mjs';
import { settledFaults } from '../src/choice-rules.mjs';
import { NONE } from '../src/picks.mjs';
import { keepLimiter } from '../adapters/agent/write-turn.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { world as pushWorld, guarded } from './fixtures/push-world.mjs';

const MAKE = { id: 'make', kind: 'agent', index: '/b.md' };
// A run over one ticket; the agent records what it is told and does what `act` says.
const world = (steps, { act = () => ({ status: 'done', result: 'x' }), hub = {}, screen = {}, asks = false } = {}) => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 's', title: 'Change the page', job: 'build', intent: 'open' });
  const told = [];
  const adapters = screened({ tracker: local({ db }), github: hub, agent: { run: async ({ instructions }) => { told.push(instructions.join('\n')); return act(told.length); } } }, { screen: { tracker: false, ...screen }, db });
  const { code, waits } = builtins(adapters, { screen });
  db.startRun({ id: 'r', ticket: 'T-1', job: 'build' });
  const go = () => runJob(db, { run: 'r', runbook: { id: 'build', ...(asks ? { asks } : {}), steps }, ticket: db.ticket('T-1'), code, waits, adapters });
  const reply = body => answer(db, 'T-1', { round: db.openQuestion('T-1').round, ...body });
  return { db, go, told, reply };
};

for (const [name, choice, text] of [['Stop with words', 'Stop', 'Keep the old value.'], ['words that name no choice', undefined, 'Keep the old value.'], ['Take them out with words', 'Take them out', 'Keep the old value.']]) {
  test(`an outbound screen answer, ${name}, sends the work back with the words`, async () => {
    const w = pushWorld([guarded, () => ({ status: 'failed', result: 'stuck', tried: 'x', suggestion: 'y' })]);
    assert.equal((await w.go()).state, 'waiting');
    w.say(choice, text);
    await w.go();
    assert.match(w.prompts[1], /The owner answered.* and wrote: Keep the old value\./);
    // Only a pick of taking the lines out tells the agent to take them out, and no answer is made up for him: words alone are passed on as written (OSS-2598).
    assert.equal(/Take them out of every commit/.test(w.prompts[1]), choice === 'Take them out');
    assert.equal(/The owner answered "/.test(w.prompts[1]), choice !== undefined);
    assert.doesNotMatch(w.remote(), /of\//, 'nothing left');
  });
}

test('every no with words goes back, past the step redo count', async () => {
  const { db, go, reply } = world([MAKE, { id: 'arm', kind: 'code', run: 'github.pr.arm' }], { hub: { armMerge: async () => 'armed' }, act: () => ({ status: 'done', result: 'The page header shows a new colour.', attachments: ['look.png'] }) });
  db.upsertTicket({ id: 'T-1', source: 's', title: 'Change the page', job: 'build', intent: 'open', roles: ['owner-review'] });
  db.setPr('r', 7);
  await go();
  for (let i = 1; i <= 4; i++) {
    reply({ choice: 'Do not merge', text: `Round ${i} is not right.` });
    assert.equal((await go()).redo, 'make', `round ${i}`);
    assert.equal((await go()).state, 'waiting');
  }
});

test('"None of these" with words goes back to the agent instead of ending the step', async () => {
  const { go, told, reply } = world([MAKE], { asks: true, act: () => ({ status: 'done', result: 'Two findings.', findings: [{ key: 'one', title: 'The first', problem: 'The first is wrong.' }, { key: 'two', title: 'The second', problem: 'The second is wrong.' }] }) });
  await go();
  reply({ choice: NONE, text: 'The real fault is the header.' });
  assert.equal((await go()).redo, 'make');
  await go();
  assert.match(told.at(-1), /The real fault is the header/);
});

test('"Stop" at the review round cap with words is no stop', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', title: 'O', intent: 'open' });
  const cap = text => {
    const round = ask(db, 'O', { need: { kind: 'ticket' }, text: 'Go on, or stop?', choices: ['Go on', 'Stop'], suggestion: 'Go on', evidence: ['e'], cap: true });
    answer(db, 'O', { round, choice: 'Stop', text });
    return capDecision(db, 'O');
  };
  assert.equal(cap('Only the docs are left.'), null);
  assert.equal(cap(''), 'Stop');
});

const PICKS = [{ label: '1. Small tiles', description: 'a' }, { label: '2. Race time', description: 'b' }];
const AGAIN = [{ label: 'Fix 1: small tiles', description: 'a' }, { label: 'Finding 2: race time', description: 'b' }];
const blocked = (text, choices) => () => { throw Object.assign(new Error('agent blocked'), { blocked: true, question: { text, choices, multi: true, suggestion: choices[0].label, evidence: 'e' } }); };

test('an agent question that repeats picks the owner answered is not shown; the agent gets the answer', async () => {
  const asks = [blocked('Which fixes go up?', PICKS), blocked('Which of the fixes do you want?', AGAIN)];
  const { db, go, told, reply } = world([MAKE], { act: n => (asks[n - 1] ?? (() => ({ status: 'done', result: 'x' })))() });
  await go();
  reply({ text: '1. Small tiles, 2. Race time' });
  assert.equal((await go()).state, 'done');
  assert.equal(db.entries('T-1', 'question').length, 1);
  assert.match(told.at(-1), /already answered this in round 1: 1\. Small tiles/);
});

test('an agent that asks leave to push is never shown to the owner', async () => {
  const q = blocked('May the engine push the local branch review/T-1 and post the pictures on T-1?', [{ label: 'Push', description: 'd' }]);
  const { db, go } = world([MAKE], { act: () => q() });
  assert.equal((await go()).state, 'failed');
  assert.equal(db.entries('T-1', 'question').length, 0);
});

test('which questions are settled and which are new', () => {
  for (const text of [
    'Which of the 8 fixes may the engine push to the public review/X-1 branch?',
    'May this run push review/X-1 to the public repository itself?',
    'Will you push the review branch review/X-1 to the remote yourself?',
    'Which of the 5 fixes on review/X-1 do you want pushed for review?',
    'Should I merge this into main?',
  ]) assert.equal(settledFaults({ text }).length, 1, text);
  assert.equal(settledFaults({ text: 'Which fix? Run `git push origin review/X-1` first.' }).length, 1);
  for (const text of ['May I post the launch announcement on the forum?', 'Should the app send push notifications?', 'Should I merge the two config files?', 'Can you run the npm publish command?'])
    assert.deepEqual(settledFaults({ text }), [], text);
  const answered = [{ round: 1, texts: ['Which fixes go up?'], choices: PICKS, multi: true, words: 'Redo 2 first.', said: 'x' }];
  assert.deepEqual(settledFaults({ text: 'Which fixes go up?', choices: AGAIN, multi: true }, answered), [], 'an answer with words changed something');
});

const place = () => {
  const root = mkdtempSync(join(tmpdir(), 'of-push-')), remote = join(root, 'remote.git'), repo = join(root, 'repo');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'init.defaultBranch=main', ...a], { stdio: 'pipe' }).toString();
  g('init', '-q', '--bare', remote);
  g('clone', '-q', remote, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  g('-C', repo, 'add', '.'); g('-C', repo, 'commit', '-qm', 'base'); g('-C', repo, 'push', '-q', 'origin', 'HEAD:main');
  g('-C', repo, 'remote', 'set-head', 'origin', 'main');
  return { root, remote, repo, g };
};

test('an agent run pushes its own and review branches, screened, and never the default branch', async () => {
  const { root, remote, repo, g } = place();
  const words = join(root, 'words.txt'); writeFileSync(words, 'zebracorn\n');
  const ran = join(root, 'own-hook-ran');
  writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), `#!/bin/sh\necho x >> '${ran}'\n`); chmodSync(join(repo, '.git', 'hooks', 'pre-push'), 0o755);
  const results = {};
  // The engine's limiter, as a job reaches it: every write is given its turn.
  // It runs in a process of its own: the fake agent below pushes with a blocking call.
  const limiter = spawn(process.execPath, ['-e', "require('http').createServer((q,r)=>{q.resume();r.setHeader('content-type','application/json');r.end(JSON.stringify(q.url.endsWith('/turn')?{go:true}:{ok:true}))}).listen(0,'127.0.0.1',function(){console.log(this.address().port)})"], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise(go => limiter.stdout.once('data', d => go(Number(d))));
  const limiterFile = join(root, 'limiter.json');
  const agent = cliAgent({ limiterFile, repo, worktrees: join(root, 'wt'), cmd: 'fake', args: [], output: 'text', guard: { screen: { wordsFile: words } },
    run: async (cmd, args, { cwd, env }) => {
      const git = (...a) => execFileSync('git', a, { cwd, env, stdio: 'pipe' }).toString();
      const push = (name, to) => { try { git('push', 'origin', `HEAD:${to}`); results[name] = 'pushed'; } catch (e) { results[name] = String(e.stderr); } };
      writeFileSync(join(cwd, 'b.txt'), 'clean\n'); git('add', '.'); git('commit', '-qm', 'work');
      push('own', 'refs/heads/of/b-cd4a8a25abc2');
      push('review', 'refs/heads/review/T-1');
      push('named', 'refs/heads/review/X-9');
      push('stranger', 'refs/heads/review/Z-5');
      push('main', 'refs/heads/main');
      // A repository of its own (a test's fixture) is not the run's: the guard leaves it alone.
      const other = place();
      execFileSync('git', ['-C', other.repo, 'push', '-q', 'origin', 'HEAD:refs/heads/anything'], { env, stdio: 'pipe' });
      // The word reaches the push only past the commit hooks (src/agent-commit.mjs refuses it when made).
      writeFileSync(join(cwd, 'c.txt'), 'zebracorn\n'); git('add', '.'); git('commit', '--no-verify', '-qm', 'more');
      push('word', 'refs/heads/review/T-1');
      return 'RESULT: {"status":"done","result":"done"}';
    } });
  keepLimiter(limiterFile, { url: `http://127.0.0.1:${port}`, token: 'tok' });
  try { await agent.run({ run: 'T-1#1', ticket: { id: 'T-1', body: 'Show the fixes of X-9 on review/X-9.' } }); } finally { limiter.kill(); }
  assert.equal(results.own, 'pushed');
  assert.equal(results.review, 'pushed');
  assert.equal(results.named, 'pushed');
  assert.match(results.stranger, /a run pushes only/);
  assert.match(results.main, /Work reaches the default branch only through a merged pull request/);
  assert.match(results.word, /private-words/);
  assert.match(results.word, /file c\.txt \(added line\): "zebracorn"/);
  assert.ok(existsSync(ran), "the repository's own pre-push still runs");
  assert.doesNotMatch(readFileSync(join(repo, '.git', 'config'), 'utf8'), /hooksPath/);
  assert.equal(g('-C', remote, 'log', '--format=%s', 'refs/heads/main').trim(), 'base');
});

const part = (path, ...lines) => [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -0,0 +1 @@', ...lines].join('\n');
const rules = async d => (await screenDiff(d, { words: [/zebracorn/] })).map(s => s.rule);

test('a new web address never stops: a binary file and a link alike', async () => {
  assert.deepEqual(await rules(part('a.png', '+<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/">', '+see http://ns.example.net/')), []);
  assert.deepEqual(await rules(part('a.svg', '+<svg xmlns="http://ns.example.net/svg">', '+<!DOCTYPE svg PUBLIC "x" "http://dtd.example.net/a.dtd">')), []);
  assert.deepEqual(await rules(part('a.dat', '+\u0000\u0001http://ns.example.net/')), []);
  assert.deepEqual(await rules(part('a.svg', '+<svg xmlns="http://ns.example.net/svg"><a href="https://new.example.net/">')), []);
  assert.deepEqual(await rules(part('a.png', '+zebracorn ghp_' + 'a'.repeat(36))), ['secret', 'private-words']);
});

test('a question that offers two real calls, one already answered in his words, is settled by that answer and not failed', () => {
  const choices = [{ label: 'Retry the mock-up screenshot when a browser slot is free', description: 'a' }, { label: 'Say in the pull request that the picture shows the pane text', description: 'b' }];
  const text = 'May this run open a pull request now, or retry the screenshot first?';
  const answered = [{ round: 2, texts: ['Which picture goes in?'], choices: [], multi: false, words: '', said: 'Retry the mock-up screenshot when a browser slot is free: Say in the pull request that the picture shows the pane text' }];
  const faults = settledFaults({ text, choices }, answered);
  assert.equal(faults.length, 1);
  assert.match(faults[0], /already answered this in round 2/);
  assert.doesNotMatch(faults.join(), /no answer changes/);
  assert.deepEqual(settledFaults({ text, choices }, []), [], 'new, it is asked');
});
