// The files a ticket holds in its tracker (attachments and upload links in its text) reach the agent of a step, or the step does not
// start. A step on another machine gets no file, so a ticket with files the prompt cannot hold runs on this machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { linear } from '../adapters/tracker/linear.mjs';
import { keepTicketFiles, engineUploaded, FILE_TRIES } from '../src/ticket-files.mjs';
import { MAX_BYTES, attachmentsOf } from '../src/attachments.mjs';
import { PLACE } from '../adapters/agent/remote.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GZ = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
const UP = 'https://uploads.linear.app/w/';
const RESULT = 'RESULT: {"status":"done","result":"ran here","commit":null}\n';

// A fake Linear: the issue's text and links, and its upload host.
function fakeLinear({ description = '', nodes = [], files = {}, down = null } = {}) {
  const gets = [];
  const fetchImpl = async (url, init) => {
    if (String(url).startsWith('https://api.linear.app/')) return new Response(JSON.stringify({ data: { issue: { description, attachments: { nodes } } } }), { headers: { 'content-type': 'application/json' } });
    gets.push({ url: String(url), auth: init.headers.authorization, redirect: init.redirect });
    if (down) return new Response('', { status: down });
    const f = files[String(url)];
    return f ? new Response(f.data, { headers: { 'content-type': f.type } }) : new Response('', { status: 404 });
  };
  return { gets, tracker: linear({ apiKey: 'test-key', team: 'ENG', fetchImpl }) };
}
const board = () => { const db = open(':memory:', { now: () => 1e12 }); db.upsertTicket({ id: 'ENG-1', source: 'linear', job: 'build', repo: 'r', title: 'Use the files', body: 'Use them' }); assert.ok(db.startRun({ id: 'ENG-1#1', ticket: 'ENG-1', job: 'build', lane: 'x', owner: 'me' })); return db; };
function step(db, tracker) {
  const dir = mkdtempSync(join(tmpdir(), 'of-files-'));
  execFileSync('git', ['init', '-q', dir]);
  const prompts = [];
  const agent = cliAgent({ cwd: dir, run: async (c, a, o) => { prompts.push(o.input); return RESULT; }, output: 'text', ticketFiles: (d, t) => keepTicketFiles(d, tracker, t) });
  return { dir, prompts, go: () => agent.run({ db, run: 'ENG-1#1', step: { id: 's1' }, ticket: db.ticket('ENG-1'), outputs: {} }) };
}

test('a picture linked in the text and an archive attached to the issue are in the folder, unpacked by nobody', async () => {
  const db = board();
  const linked = fakeLinear({ description: `See ![shot.png](${UP}a) and [notes](https://example.invalid/x)`, nodes: [{ title: 'bundle.tar.gz', url: `${UP}b` }, { title: 'PR', url: 'https://github.com/a/b/pull/1' }],
    files: { [`${UP}a`]: { data: PNG, type: 'image/png' }, [`${UP}b`]: { data: GZ, type: 'application/gzip' } } });
  const s = step(db, linked.tracker);
  await s.go();
  assert.deepEqual(readFileSync(join(s.dir, '.of-attachments', 'shot.png')), PNG);
  assert.deepEqual(readFileSync(join(s.dir, '.of-attachments', 'bundle.tar.gz')), GZ);
  assert.match(s.prompts[0], /- \.of-attachments\/shot\.png \(a picture\)/);
  assert.match(s.prompts[0], /- \.of-attachments\/bundle\.tar\.gz \(a file\)/);
  assert.equal(execFileSync('git', ['-C', s.dir, 'status', '--porcelain']).toString(), '');
  assert.deepEqual(linked.gets.map(g => [g.url, g.auth, g.redirect]), [[`${UP}a`, 'test-key', 'error'], [`${UP}b`, 'test-key', 'error']]);
  await s.go();
  assert.equal(linked.gets.length, 2, 'a kept file is not read again');
});

for (const [what, make, why] of [
  ['over the limit', { files: { [`${UP}a`]: { data: Buffer.alloc(MAX_BYTES + 1), type: 'image/png' } } }, /big\.png cannot be given: too large \(at most 20 MB\)/],
  ['that the upload host refuses', { down: 403 }, /big\.png cannot be given: the upload host answered 403/],
]) test(`a file ${what} stops the step before the agent: a short fault, then the ticket says which file and why`, async () => {
  const db = board();
  const s = step(db, fakeLinear({ description: `![big.png](${UP}a)`, ...make }).tracker);
  for (let i = 1; i < FILE_TRIES; i++) await assert.rejects(s.go(), e => e.kind === 'transient' && e.retryAt > db.now() && why.test(e.message));
  await assert.rejects(s.go(), e => e.kind === 'fatal' && why.test(e.message));
  assert.deepEqual(s.prompts, []);
  assert.deepEqual(attachmentsOf(db, 'ENG-1'), []);
  assert.equal(existsSync(join(s.dir, '.of-attachments')), false);
});

test('a step placed on another machine sends no job when a file cannot go with it: it runs here, with the file', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-files-far-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), sent = join(root, 'sent');
  const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sent)}, 'job');\nprocess.stdout.write(${JSON.stringify(RESULT)});`);
  const db = board();
  db.kv(`${PLACE}ENG-1#1`, 'remote');
  let seen = null;
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { seen = readFileSync(join(o.cwd, '.of-attachments', 'shot.png')); return RESULT; }
    return sh(o?.cwd ?? repo, ...args);
  };
  const { tracker } = fakeLinear({ description: `![shot.png](${UP}a)`, files: { [`${UP}a`]: { data: PNG, type: 'image/png' } } });
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['r'] }, ticketFiles: (d, t) => keepTicketFiles(d, tracker, t) });
  const go = () => agent.run({ db, run: 'ENG-1#1', step: { id: 's1' }, ticket: db.ticket('ENG-1'), outputs: {} });
  await assert.rejects(go(), e => e.lacks === true && /shot\.png.*never reach the other machine/.test(e.message));
  assert.equal(existsSync(sent), false);
  assert.deepEqual(failedAt(db, 'ENG-1#1').map(f => f.at), ['other'], 'the run failed on the other machine and moves on by the rule');
  await go();
  assert.deepEqual(seen, PNG);
  assert.equal(existsSync(sent), false);
});

for (const [what, fault] of [
  ['does not answer', () => new Error('network error')],
  ['holds its calls for the budget', () => Object.assign(new Error('the call budget is low'), { retryAt: 1e12 + 3_000_000 })],
]) test(`a tracker that ${what} when the files are listed stops no step of a ticket with no known file`, async () => {
  const db = board();
  const s = step(db, { name: 'linear', files: async () => { throw fault(); }, download: async () => assert.fail('no file is known') });
  for (let i = 0; i <= FILE_TRIES; i++) await s.go();
  assert.equal(s.prompts.length, FILE_TRIES + 1);
});

test('a file in the ticket text or in the last list still stops the step and is named when the list cannot be read', async () => {
  for (const known of ['text', 'last list']) {
    const db = board();
    if (known === 'text') db.upsertTicket({ id: 'ENG-1', source: 'linear', job: 'build', repo: 'r', title: 'Use the files', body: `![big.png](${UP}a)` });
    let listed = known === 'last list';
    const s = step(db, { name: 'linear', files: async () => { if (listed) { listed = false; return [{ url: `${UP}a`, name: 'big.png' }]; } throw new Error('network error'); }, download: async () => { throw new Error('the upload host answered 404'); } });
    for (let i = 1; i < FILE_TRIES; i++) await assert.rejects(s.go(), e => e.kind === 'transient' && /big\.png cannot be given/.test(e.message), known);
    await assert.rejects(s.go(), e => e.kind === 'fatal' && /big\.png cannot be given/.test(e.message), known);
    assert.deepEqual(s.prompts, [], known);
  }
});

test('an outage of the file download never fails the step', async () => {
  const db = board();
  const s = step(db, fakeLinear({ description: `![big.png](${UP}a)`, down: 503 }).tracker);
  for (let i = 0; i <= FILE_TRIES; i++) await assert.rejects(s.go(), e => e.kind === 'transient' && /answered 503/.test(e.message));
  assert.deepEqual(s.prompts, []);
});

test('a picture the engine uploaded to the ticket is not given back as an attached file', async () => {
  const db = board();
  const fake = fakeLinear({ nodes: [{ title: 'home.png', url: `${UP}mine` }] });
  engineUploaded(db, `${UP}mine`);
  const s = step(db, fake.tracker);
  await s.go();
  assert.deepEqual(fake.gets, []);
  assert.deepEqual(attachmentsOf(db, 'ENG-1'), []);
});

// Live, 2026-12-28: 13 runs waited for the engine machine because a file sat in the run's folder only. In a private repository the
// file now goes along in a ref of the run (adapters/agent/carried.mjs), and the job's brief names the two commands that fetch it.
test('a step placed on another machine takes the attached file along when the repository is private: the job is sent and its brief names the ref', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-files-go-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), sent = join(root, 'sent');
  const sh = (cwd, env, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  sh(root, {}, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, {}, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, {}, 'add', '.'); sh(repo, {}, 'commit', '-q', '-m', 'first'); sh(repo, {}, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { writeFileSync, readFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sent)}, readFileSync(0, 'utf8'));\nprocess.stdout.write(${JSON.stringify(RESULT)});`);
  const db = board();
  db.kv(`${PLACE}ENG-1#1`, 'remote');
  const local = async (cmd, args, o) => { if (cmd !== 'git') throw new Error('the step must not run here'); return sh(o?.cwd ?? repo, o?.env ?? {}, ...args); };
  const { tracker } = fakeLinear({ description: `![shot.png](${UP}a)`, files: { [`${UP}a`]: { data: PNG, type: 'image/png' } } });
  const agent = cliAgent({ repo, worktrees: join(root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['r'] }, ticketFiles: (d, t) => keepTicketFiles(d, tracker, t), closed: async () => true });
  await agent.run({ db, run: 'ENG-1#1', step: { id: 's1' }, ticket: db.ticket('ENG-1'), outputs: {} });
  assert.deepEqual(failedAt(db, 'ENG-1#1'), [], 'the run failed on no place');
  const ref = sh(origin, {}, 'for-each-ref', '--format=%(refname)', 'refs/of').trim();
  assert.match(ref, /^refs\/of\/carried\//);
  assert.deepEqual(sh(origin, {}, 'ls-tree', '-r', '--name-only', ref).trim().split('\n').sort(), ['.of-attachments/.gitignore', '.of-attachments/shot.png']);
  const brief = readFileSync(sent, 'utf8');
  assert.ok(brief.includes(`git fetch -q origin ${ref}`), 'the brief names the fetch');
  assert.ok(brief.includes('git restore --overlay --source=FETCH_HEAD --worktree -- .of-attachments'), 'and the restore');
  assert.equal(sh(origin, {}, 'for-each-ref', '--format=%(refname)', 'refs/heads').includes('carried'), false);
});

// A repository that is not private: the files go to the private repository the settings name (remoteSlots.carry), never to a ref of the
// run's own repository, which anyone could fetch (live, 2026-12-28: 9 of 13 held runs were screenshots of a public repository).
test('in a repository that is not private the attached file goes along through the private carrier repository, and with none set the step stays here', async () => {
  const root = mkdtempSync(join(tmpdir(), 'of-files-via-')), origin = join(root, 'origin.git'), carrier = join(root, 'carrier.git'), repo = join(root, 'repo'), sent = join(root, 'sent');
  const sh = (cwd, env, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', '-c', `url.${carrier}.insteadOf=https://github.com/o/carrier.git`, ...a], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });
  sh(root, {}, 'init', '-q', '--bare', '-b', 'main', origin); sh(root, {}, 'init', '-q', '--bare', '-b', 'main', carrier);
  sh(root, {}, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, {}, 'add', '.'); sh(repo, {}, 'commit', '-q', '-m', 'first'); sh(repo, {}, 'push', '-q', 'origin', 'HEAD:main');
  const runner = join(root, 'runner.mjs');
  writeFileSync(runner, `import { writeFileSync, readFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sent)}, readFileSync(0, 'utf8'));\nprocess.stdout.write(${JSON.stringify(RESULT)});`);
  const local = async (cmd, args, o) => { if (cmd !== 'git') return RESULT; return sh(o?.cwd ?? repo, o?.env ?? {}, ...args); };
  const { tracker } = fakeLinear({ description: `![shot.png](${UP}a)`, files: { [`${UP}a`]: { data: PNG, type: 'image/png' } } });
  const make = (db, carry) => cliAgent({ repo, worktrees: join(root, carry ? 'wt' : 'wt2'), base: 'origin/main', run: local, git: local, output: 'text', permissionMode: 'bypassPermissions', timeout: 600, remoteSlots: { cmd: [process.execPath, runner], slots: 1, repos: ['r'], ...(carry && { carry }) }, ticketFiles: (d, t) => keepTicketFiles(d, tracker, t), closed: async slug => slug === 'o/carrier' });
  const none = board(); none.kv(`${PLACE}ENG-1#1`, 'remote');
  await assert.rejects(make(none, null).run({ db: none, run: 'ENG-1#1', step: { id: 's1' }, ticket: none.ticket('ENG-1'), outputs: {} }), e => e.lacks === true && /never reach the other machine/.test(e.message));
  assert.equal(existsSync(sent), false, 'no carrier is set: no job');
  const db = board(); db.kv(`${PLACE}ENG-1#1`, 'remote');
  await make(db, 'o/carrier').run({ db, run: 'ENG-1#1', step: { id: 's1' }, ticket: db.ticket('ENG-1'), outputs: {} });
  assert.deepEqual(failedAt(db, 'ENG-1#1'), []);
  assert.equal(sh(origin, {}, 'for-each-ref', '--format=%(refname)', 'refs/of').trim(), '', 'nothing of it is in the run\'s own repository');
  const ref = sh(carrier, {}, 'for-each-ref', '--format=%(refname)', 'refs/of').trim();
  assert.match(ref, /^refs\/of\/carried\/repo\//);
  assert.deepEqual(sh(carrier, {}, 'ls-tree', '-r', '--name-only', ref).trim().split('\n').sort(), ['.of-attachments/.gitignore', '.of-attachments/shot.png']);
  assert.ok(readFileSync(sent, 'utf8').includes(`git fetch -q https://github.com/o/carrier.git ${ref}`), 'the brief names the carrier repository');
});
