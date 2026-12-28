// The git and gh of an agent session (cell/receiver/outgoing.mjs): a push that would skip its hook, a text and a merge are read before
// they leave. Real git and the real guards; `gh` is a script that writes down what it was given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pushGuard, guardBin } from '../adapters/agent/push-guard.mjs';
import { ghOut } from '../cell/receiver/outgoing.mjs';
import { createCheckouts } from '../cell/receiver/checkout.mjs';
import { BRANCH, world } from './fixtures/push-world.mjs';

const KEY = ['ghp', 'b'.repeat(36)].join('_'), WORD = 'zebrafish', HELD = 'plain-session-value';
const root = mkdtempSync(join(tmpdir(), 'of-outgoing-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
// The engine's limiter, answered at once from a process of its own (the guards run under spawnSync, which blocks this one): every write
// of the session takes its turn here (adapters/agent/gh-shim.mjs, agentLimit).
const limiter = spawn(process.execPath, ['-e', `const h = require('node:http'); const s = h.createServer((q, r) => { q.resume(); q.on('end', () => { r.setHeader('content-type', 'application/json'); r.end(q.url.endsWith('/turn') ? '{"go":true}' : '{"ok":true}'); }); }); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
const limiterPort = await new Promise(r => limiter.stdout.once('data', d => r(String(d).trim())));
test.after(() => limiter.kill());
// The sessions the adapter starts in these tests inherit the limiter's address, as a real session gets it from the engine.
Object.assign(process.env, { OF_LIMITER_URL: `http://127.0.0.1:${limiterPort}`, OF_LIMITER_TOKEN: 'test-token' });
test.after(() => { delete process.env.OF_LIMITER_URL; delete process.env.OF_LIMITER_TOKEN; });
const base = { OF_LIMITER_URL: `http://127.0.0.1:${limiterPort}`, OF_LIMITER_TOKEN: 'test-token', ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GH_)/.test(k))), HOME: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'noreply@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'noreply@example.invalid' };
const fake = join(root, 'fake'), log = join(root, 'gh.log');
mkdirSync(fake);
writeFileSync(join(fake, 'gh'), `#!${process.execPath}\nconst fs = require('node:fs'), a = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: a, input: a.includes('-') ? fs.readFileSync(0, 'utf8') : null }) + '\\n');\n`);
chmodSync(join(fake, 'gh'), 0o755);
base.PATH = [fake, base.PATH].join(delimiter);
const sent = () => { try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } finally { rmSync(log, { force: true }); } };

let n = 0;
function repo() {
  const at = join(root, `r${++n}`), remote = join(at, 'remote.git'), dir = join(at, 'repo');
  mkdirSync(at);
  const git = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { env: base, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  for (const a of [['init', '-q', '--bare', '-b', 'main', remote], ['clone', '-q', remote, dir]]) spawnSync('git', a, { env: base });
  const put = (text, msg = 'work') => { writeFileSync(join(dir, 'a.txt'), `${text}\n`); git('add', '-A'); git('commit', '-qm', msg); };
  git('checkout', '-qb', 'main'); put('a', 'first'); git('push', '-q', 'origin', 'main'); git('remote', 'set-head', 'origin', 'main'); git('checkout', '-qb', 'of/a-1');
  return { dir, remote, git, put };
}
async function session(settings = {}) {
  const r = repo(), guard = await pushGuard(r.dir, { screen: {}, words: [WORD], repo: 'acme/app', remote: 'origin', base: 'main', branches: ['of/a-1'], secretEnv: ['HELD'], ...settings });
  const env = { ...base, ...guard, HELD, PATH: [guardBin(guard), base.PATH].join(delimiter) };
  const run = (cmd, args, input, over = {}) => { const x = spawnSync(cmd, args, { cwd: r.dir, env: { ...env, ...over }, encoding: 'utf8', input: input ?? '' }); return { code: x.status, err: x.stderr, out: x.stdout }; };
  return { ...r, run, gh: (args, input) => run('gh', args, input), pushed: () => spawnSync('git', ['-C', r.remote, 'rev-parse', '-q', '--verify', 'refs/heads/of/a-1'], { env: base }).status === 0 };
}

test('a push that would skip its hook is refused, and a plain push still meets the hook', async () => {
  const s = await session();
  s.put(KEY);
  const to = ['origin', 'HEAD:refs/heads/of/a-1'];
  for (const args of [['push', '--no-verify', ...to], ['push', ...to, '--no-verif'], ['-c', 'core.hooksPath=/dev/null', 'push', ...to], ['send-pack', s.remote, 'HEAD:refs/heads/of/a-1'], ['-c', 'alias.p=push --no-verify', 'p', ...to]]) {
    const r = s.run('git', args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, /refused this git push: .*skips the hook.*Run `git push`/, args.join(' '));
  }
  // The hook runs although the variables or the config name another folder.
  assert.match(s.run('git', ['push', ...to], '', { GIT_CONFIG_COUNT: '0' }).err, /refused the push: .*secret/);
  s.git('config', 'core.hooksPath', '/dev/null');
  assert.match(s.run('git', ['push', ...to], '', { GIT_CONFIG_COUNT: '0' }).err, /refused the push: .*secret/);
  assert.equal(s.pushed(), false);
  s.git('reset', '-q', '--hard', 'main'); s.put('clean');
  assert.equal(s.run('git', ['push', '-q', ...to]).code, 0);
  assert.equal(s.pushed(), true);
  sent(); // what the hook itself asked GitHub
});

test('the agent adapter gives each session the guarded git', async () => {
  const w = world([({ put, push, merge }) => { put({ 'b.js': 'y\n' }); push(BRANCH, '--no-verify'); if (!push()) merge(); }]);
  assert.equal((await w.go()).state, 'done');
  assert.match(w.pushes[0], /--no-verify skips the hook/);
  assert.equal(w.pushes[1], null);
});

test('another repository of the session keeps its own way to push', async () => {
  const s = await session(), other = repo();
  other.put('b');
  assert.equal(s.run('git', ['-C', other.dir, 'push', '-q', '--no-verify', 'origin', 'HEAD:refs/heads/x']).code, 0);
});

test('a text with a private word, a key or a secret value of the session never reaches gh', async () => {
  const s = await session(), body = join(s.dir, 'body.md');
  writeFileSync(body, `All good\nAsk ${WORD} first\n`);
  const json = JSON.stringify({ body: `one\n${WORD}` });
  for (const [args, input, why] of [
    [['pr', 'create', '--title', `Fix ${WORD}`, '--body', 'x'], '', /--title line 1: a private word/],
    [['pr', 'create', '--title', 'x', '--body', `- a list\n- ${WORD}`], '', /--body line 2: a private word/],
    [['pr', 'edit', '4', '--body-file', body], '', /--body-file \(the file\) line 2: a private word/],
    [['pr', '-R', 'acme/app', 'comment', '4', '-F', '-'], `x\n${KEY}\n`, /standard input\) line 2: a line that looks like a credential/],
    [['pr', 'close', '4', `--comment=${HELD}`], '', /--comment line 1: a secret value of this session/],
    [['pr', 'merge', '4', '--squash', '--subject', WORD], '', /--subject line 1: a private word/],
    [['api', 'repos/acme/app/issues/4/comments', '-f', `body=${WORD}`], '', /-f line 1: a private word/],
    [['api', '--silent', 'repos/acme/app/issues/4/comments', '-F', `body=@${body}`], '', /-F \(the file\) line 2: a private word/],
    [['api', 'repos/acme/app/issues/4/comments', '--input', '-'], json, /a private word/],
    [['api', 'graphql', '-f', `query=mutation { addComment(input: {body: "x\\n${WORD}"}) { id } }`], '', /a private word/],
  ]) {
    const r = s.gh(args, input);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, why);
    assert.match(r.err, /Nothing was sent\. Take that out/);
    for (const x of [WORD, KEY, HELD]) assert.ok(!r.err.includes(x), 'the refusal names no word and no value');
  }
  assert.deepEqual(sent(), []);
});

test('reads and clean texts go to gh as they were typed, with what was on standard input', async () => {
  const s = await session();
  const calls = [[['pr', 'view', '4'], ''], [['pr', 'list', '--search', WORD], ''], [['api', 'graphql', '-f', `query=query { search(query: "${WORD}") }`], ''], [['pr', 'create', '--title', 'x', '--body-file', '-'], 'Kind: fix\n']];
  for (const [args, input] of calls) assert.equal(s.gh(args, input).code, 0, args.join(' '));
  assert.deepEqual(sent(), calls.map(([args, input]) => ({ args, input: args.includes('-') ? input : null })));
});

test('a private repository is read for keys only; a text for any other place meets the whole list, and no list is no pass', async () => {
  const list = join(root, 'words'); writeFileSync(list, `${WORD}\n`);
  const s = await session({ words: [], screen: { wordsFile: list } });
  assert.equal(s.gh(['pr', 'comment', '4', '--body', WORD]).code, 0);
  assert.match(s.gh(['pr', 'comment', '4', '--body', KEY]).err, /credential/);
  for (const to of [['-R', 'acme/other'], ['https://github.com/acme/other/pull/4']]) assert.match(s.gh(['pr', 'comment', ...to, '--body', WORD]).err, /private word/);
  rmSync(list);
  assert.equal(s.gh(['pr', 'comment', '4', '-R', 'acme/other', '--body', 'fine']).code, 1);
  assert.equal(sent().length, 1);
});

test('gh pr merge reads the pushed commits, and merges only the commit it read', async () => {
  const s = await session();
  assert.match(s.gh(['pr', 'merge', '4', '--squash']).err, /not in this checkout/);
  s.put(`Ask ${WORD}`); s.git('push', '-q', '--no-verify', 'origin', 'HEAD:of/a-1'); // past the guard, by git's full path
  const bad = s.git('rev-parse', 'HEAD');
  for (const more of [[], ['--match-head-commit', bad], ['--auto']]) {
    const r = s.gh(['pr', 'merge', '4', '--squash', ...more]);
    assert.equal(r.code, 1);
    assert.match(r.err, /pushed commits do not pass the screen: .*private-words[^]*Nothing was merged/);
  }
  for (const args of [['api', '-X', 'PUT', 'repos/acme/app/pulls/4/merge'], ['api', '-X', 'PUT', 'repos/acme/app/contents/a.txt', '-f', 'content=eA=='], ['api', 'graphql', '-f', 'query=mutation { mergePullRequest(input: {}) { clientMutationId } }']]) assert.match(s.gh(args).err, /gh pr merge/);
  assert.deepEqual(sent(), []);
  s.git('reset', '-q', '--hard', 'main'); s.put('clean'); s.git('push', '-q', '--force', 'origin', 'HEAD:of/a-1');
  const good = s.git('rev-parse', 'HEAD');
  assert.equal(s.gh(['pr', 'merge', '4', '--squash']).code, 0);
  assert.deepEqual(sent().map(c => c.args), [['pr', 'merge', '4', '--squash', '--match-head-commit', good]]);
});

test('a text that cannot be read before it goes out is refused', () => {
  assert.throws(() => ghOut(['pr', 'comment', '4', '--body-file', '/dev/null']), /no plain file/);
  assert.throws(() => ghOut(['gist', 'create']), /name the file/);
});

test("a cell's job has the same git and gh, with the screen of its push hook", async () => {
  const r = repo();
  r.git('push', '-q', 'origin', 'HEAD:work');
  // The screen here: a commit the remote lacks may not hold the word, in a file or a message, and is refused as Spillproof would.
  const screen = join(root, 'screen.mjs');
  writeFileSync(screen, `import { execFileSync } from 'node:child_process';
export const screen = async ({ lines, cwd = process.cwd() }) => { const git = (...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
  const text = git('log', '-p', lines.split(' ')[1], '--not', '--remotes=origin'); return text.includes('${WORD}') ? { code: 1, why: 'refused: private-word x1' } : text ? { code: 0 } : { code: 1, why: 'nothing was read' }; };\n`);
  const cells = createCheckouts({ root: join(root, 'cell'), env: base, stateDir: join(root, 'cell-state'), screen, urlFor: () => r.remote });
  const job = await cells.prepare({ jobId: 'a'.repeat(12), address: 'acme/app', branch: 'work' });
  const run = (cmd, ...args) => { const x = spawnSync(cmd, args, { cwd: job.dir, env: { ...base, ...job.env, HELD, CELL_SECRET_NAMES: 'HELD' }, encoding: 'utf8', input: '' }); return { code: x.status, err: x.stderr }; };
  const commit = text => { writeFileSync(join(job.dir, 'a.txt'), `${text}\n`); assert.equal(run('git', 'commit', '-qam', 'work').code, 0); };
  commit(WORD);
  assert.match(run('git', 'push', '--no-verify', 'origin', 'HEAD:work').err, /--no-verify skips the hook/);
  assert.match(run('git', 'push', 'origin', 'HEAD:work').err, /private-word x1/);
  assert.match(run('gh', 'pr', 'comment', '4', '--body', `Ask ${WORD}`).err, /refused this gh pr comment: the text \(.*--body\): refused: private-word x1/);
  assert.match(run('gh', 'pr', 'comment', '4', '--body', HELD).err, /secret value/);
  assert.equal(spawnSync('git', ['-C', job.dir, 'push', '-q', '--no-verify', 'origin', 'HEAD:work'], { env: base }).status, 0); // past the guard
  assert.match(run('gh', 'pr', 'merge', '4', '--squash', '--match-head-commit', spawnSync('git', ['-C', job.dir, 'rev-parse', 'HEAD'], { env: base, encoding: 'utf8' }).stdout.trim()).err, /pushed commits do not pass the screen: refused: private-word/);
  assert.deepEqual(sent(), []);
  assert.equal(run('gh', 'pr', 'comment', '4', '--body', 'All good').code, 0);
  assert.equal(sent().length, 1);
  await job.finish({});
});
