// What decides that a machine has a browser, and what the agent is told (each job that names an app starts its own browser). Stand-in job command,
// stand-in cell service and made-up state: no real Chrome, cookie, keychain or account.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { needsNote, remoteOf, PLACE } from '../adapters/agent/remote.mjs';
import { cellMark } from '../adapters/hosts.mjs';
import { failedAt } from '../adapters/agent/cells.mjs';
import { browserReady } from '../src/browser-ready.mjs';
import { runHealth, readClosed } from '../src/browser-health.mjs';
import { createService } from '../cell/receiver/index.mjs';
import { liveSignIn } from '../src/sign-in-live.mjs';
import { noHooks } from './fixtures/no-hooks.mjs';

noHooks({ before, after });
const tmp = () => mkdtempSync(join(tmpdir(), 'of-browser-first-'));
const sh = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
const BODY = 'Open the shop.\n```browser\n{"apps":["shop"]}\n```\n';
const APPS = { shop: { address: 'http://127.0.0.1:4100/', signedIn: 'Welcome back' } };

test('a job that names an app is never told that a place lacks the signed-in browser; a job that names none keeps the way to ask', () => {
  const far = remoteOf({ cmd: ['x'], slots: 1 });
  for (const place of ['other', 'cells', 'here']) assert.doesNotMatch(needsNote(far, place, true), /signed-in-browser/, place);
  assert.match(needsNote(far, 'other', true), /"needs": a list of short names, for example \["desktop-app"\]/);
  assert.match(needsNote(far, 'other'), /this one lacks: signed-in-browser/);
});

// A job command that writes what it was given and, on a cell (--host), refuses the browser as the cell service does.
function world() {
  const root = tmp(), origin = join(root, 'origin.git'), repo = join(root, 'repo'), log = join(root, 'log'), cmd = join(root, 'runner.mjs');
  writeFileSync(log, '');
  sh(root, 'init', '-q', '--bare', '-b', 'main', origin);
  sh(root, 'clone', '-q', origin, repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'first'); sh(repo, 'push', '-q', 'origin', 'HEAD:main');
  writeFileSync(cmd, `import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2), prompt = readFileSync(0, 'utf8'), host = args.includes('--host');
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ host, prompt, browser: JSON.parse(process.env.OF_BROWSER_JOB ?? 'null') }) + '\\n');
if (host) { process.stderr.write('[cell] job failed: browser-down: no worker browser is set up on this Mac\\n'); process.exit(1); }
process.stdout.write('RESULT: {"status":"done","result":"nothing to add","leftOut":[],"commit":null}\\n');
`);
  return { root, repo, cmd: [process.execPath, cmd], said: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) };
}
function rig({ place, body = BODY, signIn, live, job, remote = {} } = {}) {
  const w = world(), db = open(':memory:', { now: () => 1e12 });
  const browser = { apps: APPS, ...(job && { app: '/apps/Chrome', port: 9447, profileDir: join(w.root, 'browser', 'signed-in') }) };
  if (live) signIn = liveSignIn({ db, browser, stateDir: w.root, load: async () => ({ status: 200, text: live() }), reimport: async () => {}, google: null, password: null });
  const browserDeps = job && { places: { dir: join(w.root, 'places') }, startedEnv: async () => ({ OF_BROWSER_CDP: 'http://127.0.0.1:9447/key' }), lookAt: async () => ({}),
    load: async () => ({ status: 200, text: job() }), reimport: async () => {}, google: async () => ({ ok: false, why: 'none' }), password: async () => ({ ok: false, why: 'none' }) };
  db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', repo: 'r', title: 'Look at the shop', body });
  assert.ok(db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'x', owner: 'me' }));
  if (place) db.kv(`${PLACE}T-1#1`, place);
  const here = [];
  const local = async (cmd, args, o) => {
    if (cmd !== 'git') { here.push(cmd); return 'RESULT: {"status":"done","result":"ran here"}\n'; }
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=noreply@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: o?.cwd, encoding: 'utf8' });
  };
  const agent = cliAgent({ repo: w.repo, worktrees: join(w.root, 'wt'), base: 'origin/main', run: local, git: local, output: 'text', timeout: 600, remoteSlots: { cmd: w.cmd, slots: 1, repos: ['r'], ...remote }, browser }, { signIn, ...(job && { browserDeps, stateDir: w.root }) });
  const go = () => agent.run({ db, run: 'T-1#1', step: { id: 's1' }, ticket: db.ticket('T-1'), outputs: {} });
  return { w, db, go, here };
}

test('a run placed on a cell gets the browser field, is refused there, and goes to the next place with no failed try and no question', async () => {
  const checked = [];
  const r = rig({ place: cellMark('c1'), signIn: { start: async o => { checked.push(o); return null; } } });
  r.db.kvJson('burst:cell:c1', { id: 'c1', state: 'up', url: 'https://c1.example.invalid', run: 'T-1#1' });
  const e = await r.go().catch(x => x);
  const [job] = r.w.said();
  assert.equal(job.host, true);
  assert.equal(job.browser?.run, 'T-1#1', 'the cell is sent the field, so it refuses before an agent runs');
  assert.equal(job.browser.apps, undefined, 'a cell gets no app settings');
  assert.doesNotMatch(job.prompt, /signed-in-browser/);
  assert.deepEqual([e.kind, e.lacks], ['transient', true], e.message);
  assert.deepEqual(failedAt(r.db, 'T-1#1').map(f => f.at), ['cells']);
  assert.equal(r.db.kv(`${PLACE}T-1#1`), null);
  assert.equal(r.db.openQuestion('T-1'), null);
  assert.equal(checked.length, 0, 'the engine Mac does not look, or ask, for a run placed away');
});

test('a run on the other Mac that names an app is not told it lacks the browser', async () => {
  const r = rig({ place: 'remote' });
  await r.go().catch(() => {});
  const [job] = r.w.said();
  assert.equal(job.browser.apps.shop.signedIn, 'Welcome back');
  assert.doesNotMatch(job.prompt, /signed-in-browser/);
});

const otherHasBrowser = db => db.sheetPut({ machine: 'other Mac', hash: 'h', body: JSON.stringify({ os: 'mac', repos: ['r'], minutes: 120, browser: true, board: false, rewrite: false, vault: false, build: 'r1' }), sent: true });

test('signed out on the engine Mac, the run goes to the other Mac first; once that one refused it, the engine Mac asks', async () => {
  const asked = [];
  // A stand-in for the check of this Mac (src/sign-in-live.mjs): signed out, it gives `elsewhere` when there is one, else its question.
  const signIn = { start: async ({ elsewhere }) => { if (elsewhere) return elsewhere(); asked.push(1); return Object.assign(new Error('asked'), { signedOut: true }); } };
  const r = rig({ signIn });
  otherHasBrowser(r.db);
  const e = await r.go().catch(x => x);
  assert.deepEqual([e.kind, e.remote, e.lacks, asked.length], ['transient', true, true, 0], e.message);
  assert.deepEqual(failedAt(r.db, 'T-1#1'), [], 'this Mac is not failed for the run');
  assert.equal(r.here.length, 0, 'no agent ran');

  r.db.kvJson('failedat:T-1#1', [{ at: 'other', why: 'browser-signed-out: shop' }]);
  const again = await r.go().catch(x => x);
  assert.deepEqual([again.signedOut, asked.length], [true, 1]);
});

// The real check of this Mac and, in the second case, the real refusal of the job's own browser.
for (const [name, opts] of [
  ['signed out at the check of this Mac', { live: () => 'Sign in please' }],
  ['signed out only in the browser of the job', { live: () => 'Welcome back', job: () => 'Sign in please' }],
]) {
  test(`${name}: the real check sends the run to the other Mac first, and asks once that one refused it`, async () => {
    const r = rig(opts);
    otherHasBrowser(r.db);
    const e = await r.go().catch(x => x);
    assert.deepEqual([e.kind, e.remote, e.lacks], ['transient', true, true], e.message);
    assert.equal(r.db.openQuestion('T-1'), null, 'nobody is asked yet');
    assert.equal(r.here.length, 0, 'no agent ran');

    r.db.kvJson('failedat:T-1#1', [{ at: 'other', why: 'browser-signed-out: shop' }]);
    const again = await r.go().catch(x => x);
    assert.equal(again.signedOut, true, again.message);
    assert.equal(r.db.openQuestion('T-1').body.cause.key, 'shop');
  });
}

test('with no browser on the other Mac, the engine Mac asks as before', async () => {
  const seen = [];
  const r = rig({ signIn: { start: async o => { seen.push('elsewhere' in o); return Object.assign(new Error('asked'), { signedOut: true }); } } });
  await r.go().catch(() => {});
  assert.deepEqual(seen, [false]);
});

test('a Mac has the browser when it can start one: the routine check and a failed import keep no job away', () => {
  const state = (imp, extra = {}) => {
    const d = tmp();
    if (imp) writeFileSync(join(d, 'browser-imports.jsonl'), `${JSON.stringify(imp)}\n`);
    for (const [f, v] of Object.entries(extra)) writeFileSync(join(d, f), JSON.stringify(v));
    return d;
  };
  const chrome = () => '/stand-in/chrome', ready = d => browserReady({ stateDir: d, chrome });
  assert.deepEqual(ready(state({ ok: true })), { ok: true, why: null }, 'no routine check has run');
  assert.deepEqual(ready(state({ ok: true }, { 'browser-health.json': { prev: ['tabs'] }, 'browser-closed.json': { why: 'one-browser: 2 worker browsers run' } })), { ok: true, why: null });
  assert.deepEqual(ready(state({ ok: false, prompt: false })), { ok: true, why: null });
  assert.match(ready(state({ ok: false, prompt: true })).why, /keychain approval/);
  assert.match(ready(state(null)).why, /no import/);
});

test('the browser a job started for itself is no second worker browser for the routine check', async () => {
  const base = tmp(), folder = join(base, 'browser'), stateDir = join(base, 'state');
  mkdirSync(folder, { recursive: true }); mkdirSync(stateDir);
  writeFileSync(join(stateDir, 'browser-imports.jsonl'), `${JSON.stringify({ ok: true })}\n`);
  const ps = [join(folder, 'worker'), join(folder, 'jobs', 'T-1', 'worker')].map((d, i) => ({ pid: 4000 + i, command: `/stand-in/Chrome --user-data-dir=${d} --remote-debugging-port=${9333 + i}` }));
  const r = await runHealth({ browser: { app: 'Stand-in Chrome', profileDir: join(folder, 'signed-in'), port: 9333 }, stateDir, platform: 'darwin', list: () => ps });
  assert.deepEqual(r.parts.filter(p => !p.ok), []);
  assert.equal(readClosed(stateDir), null);
  rmSync(base, { recursive: true, force: true });
});

// The cell's job service with a stand-in browser, checkout and account picker.
async function service(t, { browserJob, checkout }) {
  const dir = tmp(), agent = join(dir, 'agent.cjs'), ran = join(dir, 'ran'), order = [];
  writeFileSync(agent, `require('fs').writeFileSync(${JSON.stringify(ran)}, 'x'); process.stdout.write(JSON.stringify({ result: 'ok' }));`);
  const work = join(dir, 'work'); mkdirSync(work);
  const checkouts = { prepare: async () => { order.push('checkout'); return checkout ?? { dir: work, env: {}, brief: '', finish: async () => ({}) }; } };
  const s = createService({ config: { stateDir: join(dir, 'state'), scratch: join(dir, 'scratch'), slots: 1, service: { repos: { app: 'acme/app' } } }, token: 'test-token-value', checkouts,
    keys: { all: async () => { order.push('keys'); return {}; } }, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: dir }, command: [process.execPath, agent], browserJob: o => browserJob(o, order) });
  await new Promise(r => s.server.listen(0, '127.0.0.1', r));
  t.after(async () => { s.stopAll(); await s.drain(); await s.close(); rmSync(dir, { recursive: true, force: true }); });
  const res = await fetch(`http://127.0.0.1:${s.server.address().port}/run`, { method: 'POST', headers: { authorization: 'Bearer test-token-value', 'x-protocol-version': '1' },
    body: JSON.stringify({ protocol: 1, kind: 'judgment', prompt: 'p', repo: 'app', branch: 'work', browser: { run: 'r1', body: BODY } }) });
  return { answer: await res.json(), order, ran: () => existsSync(ran) };
}

test('a machine with no browser refuses before any key, checkout or agent', async t => {
  const s = await service(t, { browserJob: async (_o, order) => { order.push('browser'); return { ok: false, code: 'browser-down', reason: 'no worker browser is set up on this Mac' }; } });
  assert.match(s.answer.reason, /^browser-down: /, JSON.stringify(s.answer));
  assert.deepEqual(s.order, ['browser']);
  assert.equal(s.ran(), false);
});

test('a checkout that fails ends the browser the job started', async t => {
  const s = await service(t, { checkout: { error: 'no such branch' }, browserJob: async (_o, order) => { order.push('browser'); return { ok: true, env: {}, finish: async () => { order.push('ended'); return []; } }; } });
  assert.deepEqual(s.order, ['browser', 'checkout', 'ended'], JSON.stringify(s.answer));
  assert.equal(s.ran(), false);
});
