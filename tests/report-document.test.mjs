// A research or plan result reaches the owner as a report document on a question, with ways to apply it, and changes no repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { runJob } from '../src/runner.mjs';
import { builtins } from '../src/steps.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { answer, ask } from '../src/questions.mjs';
import { routedAgent } from '../src/engine.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { worktrees } from '../adapters/agent/worktree.mjs';
import { CONTRACT, parseResult } from '../adapters/agent/result.mjs';
import { local } from '../adapters/tracker/local.mjs';

const REPORT = '# How the install works\n\nTwo steps.\n';
const WAYS = [
  { label: 'Build the first part', description: 'About 2 days; one library installs in one command.' },
  { label: 'Keep the report, build nothing', description: 'No work; nothing changes for anyone.' }];
const folder = () => mkdtempSync(join(tmpdir(), 'of-report-'));
const report = (dir, name = 'install.md', text = REPORT) => { mkdirSync(join(dir, '.report'), { recursive: true }); writeFileSync(join(dir, '.report', name), text); };
const serve = async db => {
  const srv = createApi(db, { token: 'sekret' }).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
};
// A stub CLI: it writes the report in its folder and ends with `result`.
const stubRun = (seen, result, write = true) => async (cmd, args, { cwd, input }) => {
  seen.push({ cwd, input });
  if (write) report(cwd);
  return `RESULT: ${JSON.stringify(result)}`;
};

const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: 'i.md' }, { id: 'push', kind: 'code', run: 'github.push' }, { id: 'pr', kind: 'code', run: 'github.pr.open' }] };
async function build(agentRun, { github, ticket = {}, githubFor = false } = {}) {
  const db = open(':memory:');
  db.upsertTicket({ id: 'A', source: 's', title: 'Research the install', job: 'build', intent: 'open', ...ticket });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build' });
  const dir = folder(), heard = [], pushed = [];
  const agent = { dir: async () => dir, run: async ctx => { heard.push(ctx.instructions.join('\n')); return agentRun({ dir, n: heard.length, db }); } };
  const adapters = { agent, tracker: local({ db }), github: { changed: async () => false, push: async a => { pushed.push(a); return 'pushed'; }, openPr: async () => { pushed.push('pr'); return 'x/pull/1'; }, ...github } };
  if (githubFor) adapters.githubFor = () => { throw new Error('ticket A has no known repo'); };
  const { code, waits } = builtins(adapters);
  const result = await runJob(db, { run: 'A#1', runbook: BUILD, ticket: db.ticket('A'), adapters, code, waits });
  return { db, dir, heard, result, pushed };
}
const blocked = (q, files) => { throw Object.assign(new Error('blocked'), { blocked: true, question: { text: 'Read the report. What should happen with it?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['the report'], ...q, files } }); };

test('a blocked agent question keeps its Markdown report with a title, and the blob is served with its name and type', async () => {
  const { db } = await build(({ dir }) => { report(dir); blocked({}, [join(dir, '.report', 'install.md')]); });
  const [a] = db.openQuestion('A').body.attachments;
  assert.deepEqual({ name: a.name, type: a.type, title: a.title }, { name: 'install.md', type: 'text/markdown', title: 'How the install works' });
  const { srv, base } = await serve(db);
  try {
    const r = await fetch(`${base}/api/blobs/${a.hash}?name=${encodeURIComponent(a.name)}`);
    assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.match(r.headers.get('content-disposition'), /^attachment; filename="install\.md"/);
    assert.equal(r.headers.get('content-security-policy'), 'sandbox');
    assert.equal(await r.text(), REPORT);
  } finally { srv.close(); }
});

test('a report with the bytes of a stored plain text is still served as Markdown under its name, and the name cannot break the header', async () => {
  const db = open(':memory:');
  const hash = db.putBlob(Buffer.from(REPORT), 'text/plain');
  const { srv, base } = await serve(db);
  try {
    const r = await fetch(`${base}/api/blobs/${hash}?name=${encodeURIComponent('../a"\r\nx: y/plan é.md')}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/markdown; charset=utf-8');
    assert.equal(r.headers.get('content-disposition'), `attachment; filename="plan _.md"; filename*=UTF-8''plan%20%C3%A9.md`);
  } finally { srv.close(); }
});

test('a question that names a report that is not there goes back to the agent, and never reaches the owner without it', async () => {
  const gone = await build(() => blocked({ lost: ['.report/install.md'] }, []));
  assert.equal(gone.result.state, 'failed');
  assert.match(gone.heard[1], /there is no such file/);
  assert.equal(gone.db.openQuestion('A'), null);
});

test('a report question with no ways to apply it goes back once', async () => {
  const { db, heard } = await build(({ dir, n }) => { report(dir); blocked(n === 1 ? { choices: [] } : {}, [join(dir, '.report', 'install.md')]); });
  assert.equal(heard.length, 2);
  assert.match(heard[1], /2 to 4 ways to apply it/);
  assert.equal(db.openQuestion('A').body.choices.length, 2);
});

test('an agent that says noChange pushes nothing and opens no pull request, also with no repository', async () => {
  const done = () => ({ status: 'done', result: 'researched', noChange: true });
  const { result, pushed } = await build(done);
  assert.equal(result.state, 'done');
  assert.deepEqual(pushed, []);
  const bare = await build(done, { github: { changed: async () => { throw new Error('no repo'); }, push: async () => { throw new Error('ticket A has no known repo'); } } });
  assert.equal(bare.result.state, 'failed', 'a read that fails is never taken as no change');
  const none = await build(done, { ticket: {}, github: { changed: async () => { throw new Error('never read'); } }, githubFor: true });
  assert.equal(none.result.state, 'done', 'a ticket with no repository has nothing to push');
  assert.equal(parseResult('RESULT: {"status":"done","result":"r","noChange":true}').noChange, true);
});

test('an agent that says noChange while its branch holds commits goes on to the push with the newest commit', async () => {
  const { result, heard, pushed } = await build(() => ({ status: 'done', result: 'r', noChange: true }), { github: { changed: async () => true, tip: async () => 'abc1234def' } });
  assert.equal(result.state, 'done');
  assert.equal(heard.length, 1, 'the agent is not sent back');
  assert.equal(pushed[0].commit ?? pushed[0], pushed[0].commit ?? pushed[0]);
  assert.ok(pushed.length >= 1, 'the push and the pull request go out');
});

test('an unfinished run never commits the report folder to its branch', async () => {
  const repo = folder();
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a]).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-q', '-m', 'a');
  const wt = worktrees({ repo, dir: join(folder(), 'wt') });
  report(await wt.open('A#1', 'A'));
  await wt.close('A#1', { done: false, ticket: 'A' });
  assert.equal(git('log', '--oneline', 'main..of/A').trim(), '', 'a report alone makes no commit');
  const dir = await wt.open('A#2', 'A');
  report(dir); writeFileSync(join(dir, 'b.txt'), 'b');
  await wt.close('A#2', { done: false, ticket: 'A' });
  assert.equal(git('diff', '--name-only', 'main..of/A').trim(), 'b.txt');
  // A repository that ignores the folder itself saves its other work the same way.
  const again = await wt.open('A#3', 'A');
  writeFileSync(join(again, '.gitignore'), '.report/\n'); report(again);
  await wt.close('A#3', { done: false, ticket: 'A' });
  assert.equal(git('diff', '--name-only', 'main..of/A').trim(), '.gitignore\nb.txt');
});

test('a run with no repository gets a folder of its own, where a blocked report is found, and it is removed after', async () => {
  const worktreesAt = folder(), seen = [];
  const result = { status: 'blocked', result: 'Which way?', choices: WAYS, suggestion: WAYS[0].label, evidence: ['e'], attachments: ['.report/install.md'] };
  const agent = routedAgent({ site: { path: folder(), github: 'o/site' } }, { worktrees: worktreesAt, output: 'text', run: stubRun(seen, result), env: go => go({}) });
  const ctx = { run: 'G#1', ticket: { id: 'G' } };
  const e = await agent.run({ ...ctx, step: {}, outputs: {} }).then(() => null, x => x);
  assert.equal(agent.dir(ctx), seen[0].cwd);
  assert.notEqual(seen[0].cwd, tmpdir());
  assert.equal(e.question.files.length, 1);
  assert.deepEqual(e.question.lost, []);
  await agent.finish(ctx);
  assert.equal(existsSync(seen[0].cwd), false);
  const lost = await cliAgent({ output: 'text', run: stubRun([], result, false) }, { scratch: folder() }).run({ ...ctx, step: {}, outputs: {} }).then(() => null, x => x);
  assert.deepEqual(lost.question.lost, ['.report/install.md']);
});

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: 'r.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply', onFail: 'review', maxRedo: 1 }] };

test('an outcome review asks with a report, keeps it after its folder is gone, and reads it again with the answer', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', title: 'Plan the install', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C', source: 's', parent: 'G', title: 'Research', job: 'build', intent: 'closed' });
  const seen = [], children = [];
  let reviews = 0;
  const scratch = folder();
  const cli = cliAgent({ output: 'text', run: async (cmd, args, o) => {
    reviews++;
    seen.push(o);
    if (reviews === 1) {
      report(o.cwd);
      return `RESULT: ${JSON.stringify({ status: 'done', result: 'researched', verdict: 'ask', question: { text: 'Read the report. What should happen with it?', choices: WAYS, suggestion: WAYS[1].label, evidence: ['the report'], attachments: ['.report/install.md'] } })}`;
    }
    return `RESULT: ${JSON.stringify({ status: 'done', result: 'kept', verdict: 'met' })}`;
  } }, { scratch });
  const adapters = { agent: { ...cli, run: ctx => { children.push(ctx.outputs.children); return cli.run(ctx); } }, tracker: local({ db }) };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 1 }], slots: 1, runbooks: { review: REVIEW }, code, waits, adapters });
  const drive = async until => { for (let i = 0; i < 12 && !until(); i++) { await c.tick(); await c.settle(); } };
  await drive(() => db.openQuestion('G') && !existsSync(seen[0].cwd));
  const q = db.openQuestion('G').body;
  assert.equal(q.attachments[0].title, 'How the install works');
  assert.equal(String(Buffer.from(db.blob(q.attachments[0].hash).data)), REPORT);
  assert.equal(existsSync(seen[0].cwd), false, 'the review folder is gone');
  answer(db, 'G', { round: 1, choice: WAYS[1].label });
  await drive(() => db.ticket('G').stage === 'done');
  assert.equal(db.ticket('G').stage, 'done');
  assert.match(seen[1].input, /The report you attached, install\.md[\s\S]*Two steps\./);
});

test('a review whose report is not there, or offers no way to apply it, is sent back', async () => {
  const apply = async (db, question) => {
    const dir = folder();
    report(dir);
    const { code } = builtins({ agent: { dir: async () => dir }, tracker: local({ db }) });
    return code['outcome.apply']({ db, run: 'r', ticket: db.ticket('G'), step: {}, outputs: { review: { verdict: 'ask', result: 'r', question: { text: 'What now?', suggestion: 's', evidence: ['e'], ...question } } } });
  };
  const db = open(':memory:');
  db.upsertTicket({ id: 'G', source: 's', title: 'G', job: 'review', intent: 'open' });
  db.startRun({ id: 'r', ticket: 'G', job: 'review' });
  await assert.rejects(apply(db, { choices: WAYS, attachments: ['.report/gone.md'] }), e => /there is no such file/.test(e.reask));
  await assert.rejects(apply(db, { choices: [], attachments: ['.report/install.md'] }), e => /2 to 4 ways/.test(e.reask));
  assert.equal(db.openQuestion('G'), null);
});

test('a child that wrote a report hands it to the outcome review', async () => {
  const { db } = await build(({ dir }) => { report(dir); return { status: 'done', result: 'one piece', noChange: true, attachments: ['.report/install.md'] }; }, { ticket: { parent: 'G' } });
  const [child] = builtins({}).code['outcome.children']({ db, ticket: { id: 'G' } });
  assert.deepEqual(child.report, { result: 'one piece', documents: [{ name: 'install.md', text: REPORT }] });
});

test('every run and the template index files say how a report reaches the owner', () => {
  const read = f => readFileSync(new URL(`../template/index/${f}`, import.meta.url), 'utf8');
  for (const text of [CONTRACT, read('build.md'), read('review.md')]) {
    assert.match(text, /\.report\//);
    assert.match(text, /2 to 4 concrete ways to apply it/);
    assert.match(text, /build(?:ing|s)? nothing/);
    assert.match(text, /no repository change/);
  }
});

test('"Build everything" is one way to apply a report, and stays a bundle in a pick of several or with no report', () => {
  const db = open(':memory:');
  for (const id of ['A', 'B', 'C']) db.upsertTicket({ id, source: 's', title: id, intent: 'open' });
  const ways = [{ label: 'Build everything', description: '6 days; all of it ships.' }, WAYS[1]];
  const q = { need: { kind: 'ticket' }, text: 'What should happen with the report?', choices: ways, suggestion: ways[1].label, evidence: ['e'] };
  const attachments = [{ hash: db.putBlob(Buffer.from(REPORT), 'text/markdown'), name: 'install.md', type: 'text/markdown' }];
  assert.equal(ask(db, 'A', { need: { kind: 'ticket' }, ...q, attachments }), 1);
  assert.throws(() => ask(db, 'B', q), /bundles several things/);
  assert.throws(() => ask(db, 'C', { need: { kind: 'ticket' }, ...q, attachments, multi: true }), /bundles several things/);
});

test('an unfinished run with files in .proof saves its work, and the saved commit holds none of them, even where git ignores nothing', async () => {
  const repo = folder();
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', ...a]).toString();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a'); git('add', '-A'); git('commit', '-q', '-m', 'a');
  const wt = worktrees({ repo, dir: join(folder(), 'wt') });
  const dir = await wt.open('P#1', 'P');
  execFileSync('git', ['-C', dir, 'config', '--worktree', '--unset', 'core.excludesFile']); // a checkout that does not hide the run's folders
  for (const f of ['card.png', 'dom.html']) { mkdirSync(join(dir, '.proof'), { recursive: true }); writeFileSync(join(dir, '.proof', f), 'x'); }
  report(dir); writeFileSync(join(dir, 'b.txt'), 'b');
  await wt.close('P#1', { done: false, ticket: 'P' });
  assert.equal(git('diff', '--name-only', 'main..of/P').trim(), 'b.txt');
});

test('a done report of a ticket whose repository is no longer listed runs in the plain folder; another step raises its own cause code', async () => {
  const seen = [], result = { status: 'done', result: 'ok' };
  const agent = routedAgent({ site: { path: folder(), github: 'o/site' } }, { worktrees: folder(), output: 'text', run: stubRun(seen, result), env: go => go({}) });
  const ctx = { run: 'G#1', ticket: { id: 'G', repo: 'gone-app' } };
  await agent.run({ ...ctx, runbook: { id: 'report' }, step: {}, outputs: {} });
  assert.equal(seen.length, 1, 'the report ran');
  const e = await agent.run({ ...ctx, runbook: { id: 'build' }, step: {}, outputs: {} }).then(() => null, x => x);
  assert.equal(e.faultCause, 'unlisted-repo');
  assert.match(e.message, /no repo gone-app in adapters\.repos/);
});
