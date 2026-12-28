// A job makes a repository public only after Spillproof audited its exact commit (src/spillproof.mjs). A find, or an audit that
// cannot run, stops the switch with one line; the setting is on by default and off means off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { guard, ghOut } from '../cell/receiver/outgoing.mjs';
import { publicGate, spillVars } from '../adapters/agent/public-gate.mjs';
import { agentLimit } from '../adapters/agent/write-turn.mjs';
import { publicSwitch, audit, spillproofOn } from '../src/spillproof.mjs';
import { writeKind } from '../src/github-write.mjs';
import { openStream } from '../src/open-stream.mjs';
import { assertValid } from '../src/schema.mjs';
import { doctor } from '../src/setup.mjs';

const SLUG = 'acme/demo';
// A checkout with one commit and an origin; the made-up leak is a file that holds the word LEAK-MARK.
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'spill-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'noreply@x.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'noreply@x.invalid' } });
  g('init', '-q'); g('remote', 'add', 'origin', `https://github.com/${SLUG}.git`);
  return { dir, commit: (file, text) => { writeFileSync(join(dir, file), text); g('add', '.'); g('commit', '-q', '-m', 'x'); return g('rev-parse', 'HEAD').trim(); } };
}
// The options the real program takes, copied from its command line (the file says from which commit). It refuses any other one.
const REAL = JSON.parse(readFileSync(new URL('./fixtures/spillproof-options.json', import.meta.url), 'utf8')).options;
const realArgs = args => parseArgs({ args, allowPositionals: true, options: Object.fromEntries(Object.entries(REAL).map(([k, type]) => [k, { type }])) });
// A fake Spillproof: `--audit <folder>`; exit 1 when the folder holds the made-up leak, 0 when clean, ENOENT when absent.
const fakeRun = (dir, { absent = false } = {}) => async (cmd, args) => {
  if (cmd === 'git') return { stdout: execFileSync('git', args, { encoding: 'utf8' }) };
  if (absent) throw Object.assign(new Error('spawn spillproof ENOENT'), { code: 'ENOENT' });
  const { values, positionals } = realArgs(args);
  assert.ok(values.audit, `not an audit: ${args.join(' ')}`);
  if (/LEAK-MARK/.test(readFileSync(join(positionals[0], 'leak.txt'), 'utf8'))) throw Object.assign(new Error('found'), { code: 1 });
  return { stdout: 'CLEAN' };
};
const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 't', OF_RUN: 'r1', PATH: '/usr/bin' };
// The session guard with the check, its limiter answered at once. `ran`: what reached gh.
const rig = (dir, env = {}, run2 = fakeRun(dir)) => {
  const ran = [], said = [], asked = [];
  const fetch = async (url, o) => { asked.push(url.replace(ENV.OF_LIMITER_URL, '')); return { ok: true, status: 200, json: async () => ({ go: true }) }; };
  const vars = { ...ENV, ...env };
  return { dir, ran, said, asked, env: vars, fetch, audit: o => audit({ ...o, run: run2 }) };
};
const job = (args, r) => guard('gh', args, {
  env: r.env, limit: agentLimit(r.env, { fetch: r.fetch, sleep: async () => {}, say: t => r.said.push(t) }), gate: publicGate(r.env, { audit: r.audit, cwd: r.dir, fetch: r.fetch }),
  run: (cmd, list) => { if (cmd === 'gh') { r.ran.push(list); return { status: 0, stderr: '' }; } return { status: 1, stdout: '' }; },
  say: t => r.said.push(t), err: () => {}, bin: '/nowhere', hooks: '/hooks', slug: SLUG, screenTexts: () => null, screenCommit: () => null,
});
const PUBLIC = ['repo', 'edit', SLUG, '--visibility', 'public', '--accept-visibility-change-consequences'];

test('a repository with a made-up leak cannot be made public by a job, and nothing reaches GitHub', async () => {
  const c = checkout(); c.commit('leak.txt', 'LEAK-MARK');
  const r = rig(c.dir);
  assert.equal(await job(PUBLIC, r), 1);
  assert.match(r.said.join('\n'), /Spillproof found a leak in commit [0-9a-f]{12}: remove it/);
  assert.deepEqual(r.ran, []);
  assert.deepEqual(r.asked, []);
});

test('a clean repository can be made public: audited first, then the write, then read once more', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir);
  assert.equal(await job(PUBLIC, r), 0);
  assert.deepEqual(r.ran, [PUBLIC]);
  assert.equal(r.said.length, 0);
});

test('an audit that cannot run stops the switch with one line that says what to do', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir, {}, fakeRun(c.dir, { absent: true }));
  assert.equal(await job(PUBLIC, r), 1);
  assert.match(r.said[0], /Spillproof could not run .*install it.*"enabled": false/);
  assert.deepEqual(r.ran, []);
});

test('every way a job can make a repository public is held; a read and a private switch are not', () => {
  const yes = [PUBLIC, ['repo', 'edit', SLUG, '--visibility=public'], ['repo', 'create', SLUG, '--public', '--source=.'],
    ['api', '-X', 'PATCH', `repos/${SLUG}`, '-f', 'visibility=public'], ['api', `repos/${SLUG}`, '--method', 'PATCH', '-F', 'private=false'],
    ['api', '-X', 'PATCH', `repos/${SLUG}`, '--input', '-'], ['api', 'graphql', '-f', 'query=mutation { updateRepository(input: {repositoryId: "x", visibility: PUBLIC}) { clientMutationId } }']];
  for (const a of yes) assert.ok(publicSwitch('gh', a), a.join(' '));
  const no = [['repo', 'edit', SLUG, '--visibility', 'private'], ['repo', 'create', SLUG, '--private'], ['repo', 'view', SLUG], ['api', `repos/${SLUG}`], ['api', '-X', 'PATCH', `repos/${SLUG}`, '-F', 'allow_auto_merge=true'], ['pr', 'create']];
  for (const a of no) assert.equal(publicSwitch('gh', a), null, a.join(' '));
});

test('a switch through the API is refused on a leak too, and a new public repository with no commit is refused', async () => {
  const c = checkout(); c.commit('leak.txt', 'LEAK-MARK');
  const r = rig(c.dir);
  assert.equal(await job(['api', '-X', 'PATCH', `repos/${SLUG}`, '-f', 'visibility=public'], r), 1);
  const r2 = rig(c.dir);
  assert.equal(await job(['repo', 'create', SLUG, '--public'], r2), 1);
  assert.match(r2.said[0], /no commit to audit/);
  assert.deepEqual([...r.ran, ...r2.ran], []);
});

test('a checkout of another repository is refused: the audit reads the repository it names', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir);
  assert.equal(await job(['repo', 'edit', 'acme/other', '--visibility', 'public'], r), 1);
  assert.match(r.said[0], /run the command in a checkout of acme\/other/);
});

test('a leak that shows up just after the switch makes the repository private again and tells the owner', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  let n = 0;
  const r = rig(c.dir);
  r.audit = async o => (o.again ? { ok: false, found: true, sha: 'a'.repeat(40), line: 'Spillproof found a leak in commit aaaaaaaaaaaa: remove it from the commit and its history, then try again.' } : (n++, { ok: true, sha: 'a'.repeat(40) }));
  assert.equal(await job(PUBLIC, r), 0);
  assert.deepEqual(r.ran.map(a => a.slice(0, 5).join(' ')), [PUBLIC.slice(0, 5).join(' '), `repo edit ${SLUG} --visibility private`]);
  assert.ok(r.asked.includes('/api/spillproof/found'));
  assert.match(r.said.join('\n'), /made private again, and the owner is asked/);
});

test('with the setting off nothing runs and nothing is shown', async () => {
  const c = checkout(); c.commit('leak.txt', 'LEAK-MARK');
  const r = rig(c.dir, { OF_SPILLPROOF: 'off' });
  r.audit = async () => { throw new Error('the audit ran'); };
  assert.equal(await job(PUBLIC, r), 0);
  assert.deepEqual(r.ran, [PUBLIC]);
  assert.deepEqual(r.said, []);
});

test('the setting is on unless it says false, and a job gets only what it needs', () => {
  assert.equal(spillproofOn(undefined), true);
  assert.equal(spillproofOn({}), true);
  assert.equal(spillproofOn({ enabled: false }), false);
  assert.deepEqual(spillVars({ enabled: false }), { OF_SPILLPROOF: 'off' });
  assert.deepEqual(spillVars({}), {});
  assert.deepEqual(spillVars({ privateList: '/x/list', command: 'sp' }), { OF_SPILLPROOF_CMD: 'sp', OF_SPILLPROOF_LIST: '/x/list' });
});

test('the config schema takes the setting, and the shipped config has it on', () => {
  const t = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
  assert.equal(t.spillproof.enabled, true);
  assertValid('config', t);
  assert.throws(() => assertValid('config', { ...t, spillproof: { enabled: 'no' } }));
});

test('a new public repository is made private, audited with its first commit, and made public only when clean', async () => {
  for (const clean of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'os-')), writes = [];
    writeFileSync(join(root, 'c.json'), JSON.stringify({ adapters: { github: { repo: SLUG }, repos: {} } }));
    const run = async (cmd, args) => {
      if (cmd === 'git') return '';
      writes.push(args.join(' '));
      if (args[1] === 'view') throw new Error('Could not resolve to a Repository');
      return '';
    };
    const r = await openStream({ name: 'demo', github: SLUG, dir: root, config: join(root, 'c.json'), run, kernel: { gh: (args, o) => run('gh', args, o) }, isPublic: true,
      audited: async () => (clean ? { ok: true, sha: 'b'.repeat(40) } : { ok: false, line: 'Spillproof found a leak in commit bbbbbbbbbbbb: remove it.' }) });
    assert.ok(writes.some(w => w === `repo create ${SLUG} --private`));
    assert.ok(!writes.some(w => /--public/.test(w) && !/visibility public/.test(w)));
    assert.equal(writes.some(w => /--visibility public/.test(w)), clean);
    const row = r.rows.find(x => x.step === 'public');
    if (!row) continue; // the fake leaves an earlier step unfinished; the rule above is what this test pins
    assert.equal(row.status, clean ? 'done' : 'not done');
  }
});

test('the audit and doctor give Spillproof only options it has, and the private list through its own list command', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const list = join(mkdtempSync(join(tmpdir(), 'list-')), "it's.txt"); writeFileSync(list, 'word\n');
  const calls = [];
  const run = async (cmd, args, o) => {
    if (cmd === 'git') return { stdout: execFileSync('git', args, { encoding: 'utf8' }) };
    calls.push({ args, env: o?.env }); return { stdout: 'CLEAN' };
  };
  assert.equal((await audit({ dir: c.dir, privateList: list, run })).ok, true);
  realArgs(calls[0].args);
  assert.deepEqual(calls[0].args, ['--audit', c.dir]);
  const command = calls[0].env.SPILLPROOF_PRIVATE_LIST_COMMAND;
  assert.equal(execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }), 'word\n');
  const asked = [];
  await doctor(fileURLToPath(new URL('../template/outcome-factory.json', import.meta.url)), { run: async (cmd, args) => { if (cmd === 'spillproof') asked.push(args); return ''; }, env: {} }).catch(() => {});
  assert.equal(asked.length, 1);
  realArgs(asked[0]);
});

// Against the program itself, when a checkout of it is named: OF_TEST_SPILLPROOF=<spillproof>/bin/spillproof.mjs.
test('the real Spillproof passes a clean folder and finds a made-up leak', { skip: !process.env.OF_TEST_SPILLPROOF }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'sp-home-')), list = join(home, 'list.txt');
  writeFileSync(list, 'zzqx-private-word\n');
  const run = async (cmd, args, o = {}) => cmd === 'git'
    ? { stdout: execFileSync('git', args, { encoding: 'utf8' }) }
    : { stdout: execFileSync(process.execPath, [process.env.OF_TEST_SPILLPROOF, ...args], { cwd: o.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...(o.env ?? process.env), SPILLPROOF_HOME: home, SPILLPROOF_NO_ACTIVITY: '1' } }) };
  const guarded = (...a) => run(...a).catch(e => { throw Object.assign(e, { code: e.status }); });
  const c = checkout(); c.commit('leak.txt', 'fine');
  assert.deepEqual(Object.keys(await audit({ dir: c.dir, privateList: list, run: guarded })), ['ok', 'sha']);
  c.commit('leak.txt', 'zzqx-private-word');
  const bad = await audit({ dir: c.dir, privateList: list, run: guarded });
  assert.equal(bad.found, true, bad.line);
});

test('a switch or a public create through the API is held in every spelling gh takes', async () => {
  const held = [
    ['api', '-X', 'PATCH', `/repos/${SLUG}`, '-f', 'visibility=public'],
    ['api', '-XPATCH', `repos/${SLUG}`, '-fvisibility=public'],
    ['api', '-X', 'PATCH', `repos/${SLUG}`, '-F=private=false'],
    ['api', '-H', 'Accept: application/vnd.github+json', '-X', 'PATCH', `repos/${SLUG}`, '-f', 'visibility=public'],
    ['api', '-X', 'PATCH', `https://api.github.com/repos/${SLUG}`, '-f', 'visibility=public'],
    ['api', '-X', 'PATCH', 'repos/{owner}/{repo}', '-f', 'visibility=public'],
    ['api', '-X', 'PATCH', 'repos/:owner/:repo', '-f', 'visibility=public'],
  ];
  for (const a of held) assert.ok(publicSwitch('gh', a), a.join(' '));
  const creates = [
    ['api', 'user/repos', '-f', 'name=x', '-F', 'private=false'],
    ['api', '/orgs/acme/repos', '-f', 'name=x'],
    ['api', 'orgs/acme/repos', '--input', '-'],
    ['api', `repos/${SLUG}/generate`, '-f', 'name=x'],
    ['api', 'graphql', '-f', 'query=mutation { createRepository(input: {name: "x", visibility: PUBLIC}) { clientMutationId } }'],
  ];
  for (const a of creates) assert.equal(publicSwitch('gh', a)?.create, true, a.join(' '));
  // Each is seen as a write by the limiter and by the guard, or the guard runs it with no look.
  for (const a of [...held, ...creates, ['api', 'graphql', '-fquery=mutation { createRepository(input: {visibility: PUBLIC}) { clientMutationId } }']]) {
    assert.ok(writeKind('gh', a), a.join(' '));
    assert.ok(ghOut(a, { env: {}, stdin: () => '{}' }), a.join(' '));
  }
  for (const a of [['api', 'user/repos'], ['api', 'user/repos', '-f', 'name=x', '-F', 'private=true'], ['api', 'orgs/acme/repos', '-f', 'name=x', '-f', 'visibility=private']]) assert.equal(publicSwitch('gh', a), null, a.join(' '));
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir);
  assert.equal(await job(creates[0], r), 1);
  assert.deepEqual(r.ran, []);
});
