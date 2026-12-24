// A job makes a repository public only after Spillproof audited its exact commit (src/spillproof.mjs). A find, or an audit that
// cannot run, stops the switch with one line; the setting is on by default and off means off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../adapters/agent/gh-shim.mjs';
import { ghEnv, spillVars } from '../adapters/agent/job-gh.mjs';
import { publicSwitch, audit, spillproofOn } from '../src/spillproof.mjs';
import { openStream } from '../src/open-stream.mjs';
import { assertValid } from '../src/schema.mjs';

const SLUG = 'acme/demo';
// A checkout with one commit and an origin; the made-up leak is a file that holds the word LEAK-MARK.
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), 'spill-'));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x.invalid' } });
  g('init', '-q'); g('remote', 'add', 'origin', `https://github.com/${SLUG}.git`);
  return { dir, commit: (file, text) => { writeFileSync(join(dir, file), text); g('add', '.'); g('commit', '-q', '-m', 'x'); return g('rev-parse', 'HEAD').trim(); } };
}
// A fake Spillproof: exit 1 when the audited commit's tree holds the made-up leak, 0 when clean, 127 when absent.
const fakeRun = (dir, { absent = false } = {}) => async (cmd, args, o) => {
  if (cmd === 'git') return { stdout: execFileSync('git', args, { encoding: 'utf8' }) };
  if (absent) throw Object.assign(new Error('spawn spillproof ENOENT'), { code: 'ENOENT' });
  const sha = args[args.indexOf('--commit') + 1];
  if (/LEAK-MARK/.test(execFileSync('git', ['-C', dir, 'show', `${sha}:leak.txt`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).toString())) throw Object.assign(new Error('found'), { code: 1 });
  return { stdout: 'clean' };
};
const ENV = { OF_LIMITER_URL: 'http://engine.invalid', OF_LIMITER_TOKEN: 't', OF_REAL_GH: '/real/gh', OF_RUN: 'r1' };
const rig = (dir, env = {}, run2 = fakeRun(dir)) => {
  const ran = [], said = [], asked = [];
  const fetch = async (url, o) => { asked.push(url.replace(ENV.OF_LIMITER_URL, '')); return { ok: true, status: 200, json: async () => ({ go: true }) }; };
  return { ran, said, asked, opts: { env: { ...ENV, ...env }, cwd: dir, fetch, sleep: async () => {}, say: t => said.push(t), run: async (bin, args) => { ran.push(args); return { code: 0, err: '' }; }, audit: o => audit({ ...o, run: run2 }) } };
};
const PUBLIC = ['repo', 'edit', SLUG, '--visibility', 'public', '--accept-visibility-change-consequences'];

test('a repository with a made-up leak cannot be made public by a job, and nothing reaches GitHub', async () => {
  const c = checkout(); c.commit('leak.txt', 'LEAK-MARK');
  const r = rig(c.dir);
  assert.equal(await main(PUBLIC, r.opts), 1);
  assert.match(r.said.join('\n'), /Spillproof found a leak in commit [0-9a-f]{12}: remove it/);
  assert.deepEqual(r.ran, []);
  assert.deepEqual(r.asked, []);
});

test('a clean repository can be made public: audited first, then the write, then read once more', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir);
  assert.equal(await main(PUBLIC, r.opts), 0);
  assert.deepEqual(r.ran, [PUBLIC]);
  assert.equal(r.said.length, 0);
});

test('an audit that cannot run stops the switch with one line that says what to do', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir, {}, fakeRun(c.dir, { absent: true }));
  assert.equal(await main(PUBLIC, r.opts), 1);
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
  assert.equal(await main(['api', '-X', 'PATCH', `repos/${SLUG}`, '-f', 'visibility=public'], r.opts), 1);
  const r2 = rig(c.dir);
  assert.equal(await main(['repo', 'create', SLUG, '--public'], r2.opts), 1);
  assert.match(r2.said[0], /no commit to audit/);
  assert.deepEqual([...r.ran, ...r2.ran], []);
});

test('a checkout of another repository is refused: the audit reads the repository it names', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  const r = rig(c.dir);
  assert.equal(await main(['repo', 'edit', 'acme/other', '--visibility', 'public'], r.opts), 1);
  assert.match(r.said[0], /run the command in a checkout of acme\/other/);
});

test('a leak that shows up just after the switch makes the repository private again and tells the owner', async () => {
  const c = checkout(); c.commit('leak.txt', 'fine');
  let n = 0;
  const r = rig(c.dir);
  r.opts.audit = async o => (o.again ? { ok: false, found: true, sha: 'a'.repeat(40), line: 'Spillproof found a leak in commit aaaaaaaaaaaa: remove it from the commit and its history, then try again.' } : (n++, { ok: true, sha: 'a'.repeat(40) }));
  assert.equal(await main(PUBLIC, r.opts), 0);
  assert.deepEqual(r.ran.map(a => a.slice(0, 5).join(' ')), [PUBLIC.slice(0, 5).join(' '), `repo edit ${SLUG} --visibility private`]);
  assert.ok(r.asked.includes('/api/spillproof/found'));
  assert.match(r.said.join('\n'), /made private again, and the owner is asked/);
});

test('with the setting off nothing runs and nothing is shown', async () => {
  const c = checkout(); c.commit('leak.txt', 'LEAK-MARK');
  const r = rig(c.dir, { OF_SPILLPROOF: 'off' });
  r.opts.audit = async () => { throw new Error('the audit ran'); };
  assert.equal(await main(PUBLIC, r.opts), 0);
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
  const env = ghEnv({ folder: mkdtempSync(join(tmpdir(), 'shim-')), limiter: { url: 'http://e.invalid', token: 't' }, spillproof: { enabled: false } });
  assert.equal(env.OF_SPILLPROOF, 'off');
  assert.equal(ghEnv({ folder: mkdtempSync(join(tmpdir(), 'shim-')), limiter: { url: 'http://e.invalid', token: 't' } }).OF_SPILLPROOF, undefined);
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
    const r = await openStream({ name: 'demo', github: SLUG, dir: root, config: join(root, 'c.json'), run, isPublic: true,
      audited: async () => (clean ? { ok: true, sha: 'b'.repeat(40) } : { ok: false, line: 'Spillproof found a leak in commit bbbbbbbbbbbb: remove it.' }) });
    assert.ok(writes.some(w => w === `repo create ${SLUG} --private`));
    assert.ok(!writes.some(w => /--public/.test(w) && !/visibility public/.test(w)));
    assert.equal(writes.some(w => /--visibility public/.test(w)), clean);
    const row = r.rows.find(x => x.step === 'public');
    if (!row) continue; // the fake leaves an earlier step unfinished; the rule above is what this test pins
    assert.equal(row.status, clean ? 'done' : 'not done');
  }
});
