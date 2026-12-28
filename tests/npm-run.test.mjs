// The engine action that sets up npm for a package (src/npm-run.mjs): sign in, claim the name, add the trusted publisher, start the release.
// The npm here is a stand-in that behaves as the installed npm does with no terminal: a web login prints "Login at:" and an address, and a
// request for a one-time code only fails, with no address. The packages, repositories and tokens in this test are made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { runSetup, stopSetup, sweepTemp, scrub, TMP_PREFIX, STEPS } from '../src/npm-run.mjs';
import { pickMachine, MIN_NPM, localMachine } from '../src/npm-machine.mjs';
import { record, noteAsked, recordsOf, npmCard, advanceSteps } from '../src/npm-setup.mjs';
import { npmCli, ADDRESS } from '../adapters/npm.mjs';

const PKG = 'acme-widgets', FIELDS = { package: PKG, repo: 'acme/widgets', workflow: 'release.yml', environment: 'npm' };
const TOKEN = ['npm', 'ZZ9y8x7w6v5u4t3s2r1q'].join('_'), URL = 'https://www.npmjs.com/login?next=/login/cli/made-up-id';
const GOOD = { name: 'host-1', on: true, browser: true, npm: '11.12.0', remote: false };

// The stand-in npm. `owners`: who owns the name (null: nobody). `trust`: the trusted publishers it lists. `fail`: { step: message }.
function standIn({ owners = null, trust = [], fail = {}, hang = null, version = '11.12.0' } = {}) {
  const calls = [], state = { owners, trust: [...trust] }, cfg = { fail: { ...fail }, version };
  const note = (name, ...a) => { calls.push([name, ...a]); };
  return {
    calls, state, cfg,
    version: async () => cfg.version,
    async login({ userconfig, onUrl, signal }) {
      note('login');
      writeFileSync(userconfig, `//registry.npmjs.org/:_authToken=${TOKEN}\n`);
      if (cfg.fail['sign-in']) throw new Error(cfg.fail['sign-in']);
      onUrl(URL);
      if (hang === 'login') await new Promise((_, no) => signal.addEventListener('abort', () => no(new Error('aborted'))));
    },
    async whoami() { note('whoami'); return 'maker'; },
    async owners() { note('owners'); return state.owners ? { found: true, maintainers: state.owners } : { found: false }; },
    async publish({ dir, access }) {
      note('publish', access, readdirSync(dir).sort().join(','));
      if (cfg.fail.claim) throw new Error(cfg.fail.claim);
      state.published = { pkg: JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')), readme: readFileSync(join(dir, 'README.md'), 'utf8') };
      state.owners = ['maker'];
    },
    async trustList() { note('trustList'); return [...state.trust]; },
    async trustRevoke(_p, id) { note('trustRevoke', id); state.trust = state.trust.filter(t => t.id !== id); },
    async trustAdd(_p, f) { note('trustAdd', f.repo, f.workflow, f.environment); if (cfg.fail.trust) throw new Error(cfg.fail.trust); state.trust.push({ id: 'new', ...f, expired: false, publish: true }); },
  };
}
// The GitHub hub of a ticket: `appear` says how many polls show no run first; `conclusion` the run's result.
function hubs({ start = null, appear = 0, conclusion = null } = {}) {
  const log = [];
  return { log, github: t => {
    let polls = 0;
    return {
      async runWorkflow(file) { log.push(['start', t, file]); if (start) throw new Error(start); },
      async workflowRuns() { polls++; return polls > appear ? [{ url: `https://github.com/acme/widgets/actions/runs/${t}`, status: conclusion ? 'completed' : 'in_progress', conclusion }] : []; },
    };
  } };
}
function world({ tickets = ['T-1'], npm = standIn(), hub = hubs(), machines = [GOOD], seed = true } = {}) {
  const db = open(':memory:'), tmpRoot = mkdtempSync(join(tmpdir(), 'npm-run-test-'));
  for (const id of tickets) db.upsertTicket({ id, source: 'local', title: id, job: 'build', repo: 'widgets' });
  if (seed) {
    record(db, tickets[0], PKG, { state: 'running', startedAt: db.now(), fields: FIELDS });
    for (const id of tickets) noteAsked(db, id, PKG);
  }
  const logs = [];
  return { db, npm, hub, tmpRoot, logs, deps: { npm, github: hub.github, machines: async () => machines, tmpRoot, log: m => logs.push(m), sleep: async () => {}, wait: { tries: 3, ms: 0 } } };
}
const tempLeft = root => readdirSync(root).filter(n => n.startsWith(TMP_PREFIX));
const everything = w => JSON.stringify([w.db.keyed('npm-setup:'), w.db.entries('T-1', 'instruction'), w.db.entries('T-1', 'note'), w.logs]);
const last = (w, pkg = PKG) => recordsOf(w.db, pkg).at(-1);

test('all steps run in order and each waiting ticket starts its release with no answer from the owner', async () => {
  const w = world({ tickets: ['T-1', 'T-2'] });
  const r = await runSetup(w.db, PKG, w.deps);
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(w.npm.calls.map(c => c[0]), ['login', 'whoami', 'owners', 'publish', 'trustList', 'trustAdd']);
  assert.deepEqual(w.hub.log.map(l => l[1]), ['T-1', 'T-2'], 'one run for each ticket that shares the card');
  const rec = last(w);
  assert.equal(rec.state, 'set-up');
  for (const s of ['check', 'sign-in', 'claim', 'trust', 'release']) assert.ok(rec.steps[s]?.done, s);
  assert.deepEqual(STEPS, ['check', 'sign-in', 'claim', 'trust', 'release']);
  for (const t of ['T-1', 'T-2']) assert.ok(w.db.entries(t, 'instruction').some(x => /release run started: https:\/\/github\.com\/acme\/widgets\/actions\/runs\//.test(x.body.text)), t);
  assert.equal(w.db.openQuestion('T-1'), null, 'no question to the owner');
});

test('the claim publishes an empty placeholder at the lowest version with public access and nothing else', async () => {
  const w = world();
  await runSetup(w.db, PKG, w.deps);
  const pub = w.npm.calls.find(c => c[0] === 'publish');
  assert.deepEqual(pub.slice(1), ['public', 'README.md,package.json']);
  assert.deepEqual(w.npm.state.published.pkg, { name: PKG, version: '0.0.0', description: 'Placeholder that holds the name.' });
  assert.equal(w.npm.state.published.readme.trim().split('\n').filter(Boolean).length, 2, 'a heading and one line');
  const scoped = world();
  scoped.db.upsertTicket({ id: 'T-9', source: 'local', title: 'T-9', job: 'build', repo: 'widgets' });
  record(scoped.db, 'T-9', '@acme/widgets', { state: 'running', startedAt: 1, fields: { ...FIELDS, package: '@acme/widgets' } });
  noteAsked(scoped.db, 'T-9', '@acme/widgets');
  await runSetup(scoped.db, '@acme/widgets', scoped.deps);
  assert.equal(scoped.npm.calls.find(c => c[0] === 'publish')[1], 'public', 'a scoped name needs public access');
});

test('a step already true is skipped: a name of the account and a trusted publisher that matches', async () => {
  const w = world({ npm: standIn({ owners: ['maker'], trust: [{ id: 'a', repo: 'acme/widgets', workflow: 'release.yml', environment: 'npm', expired: false, publish: true }] }) });
  await runSetup(w.db, PKG, w.deps);
  assert.ok(!w.npm.calls.some(c => ['publish', 'trustAdd', 'trustRevoke'].includes(c[0])), JSON.stringify(w.npm.calls));
  assert.ok(last(w).steps.claim.skipped && last(w).steps.trust.skipped);
});

test('a name that belongs to someone else stops before any publish', async () => {
  const w = world({ npm: standIn({ owners: ['someone-else'] }) });
  const r = await runSetup(w.db, PKG, w.deps);
  assert.equal(r.failed.step, 'claim');
  assert.match(r.failed.reason, /belongs to someone else/);
  assert.ok(!w.npm.calls.some(c => c[0] === 'publish'));
  assert.ok(!w.npm.calls.some(c => c[0] === 'trustAdd'));
  assert.equal(last(w).state, 'failed');
});

test('an expired trusted publisher is removed and added again, never skipped', async () => {
  const expired = { id: 'old', repo: 'acme/widgets', workflow: 'release.yml', environment: 'npm', expired: true, publish: true };
  const w = world({ npm: standIn({ owners: ['maker'], trust: [expired] }) });
  await runSetup(w.db, PKG, w.deps);
  assert.deepEqual(w.npm.calls.filter(c => c[0].startsWith('trust') && c[0] !== 'trustList').map(c => c[0]), ['trustRevoke', 'trustAdd']);
  assert.deepEqual(w.npm.state.trust.map(t => t.id), ['new']);
  assert.ok(!last(w).steps.trust.skipped);
  // a publisher without the permission to publish does not count as matching either
  const noPublish = world({ npm: standIn({ owners: ['maker'], trust: [{ ...expired, id: 'p', expired: false, publish: false }] }) });
  await runSetup(noPublish.db, PKG, noPublish.deps);
  assert.ok(noPublish.npm.calls.some(c => c[0] === 'trustAdd'));
});

for (const [step, how, reason] of [
  ['check', { version: '10.9.9' }, new RegExp(`npm ${MIN_NPM.replaceAll('.', '\\.')} or newer is needed.*10\\.9\\.9`)],
  ['sign-in', { fail: { 'sign-in': 'the web login ended' } }, /no approval address|web login ended/],
  ['claim', { fail: { claim: 'E403 you may not publish' } }, /E403/],
  ['trust', { owners: ['maker'], fail: { trust: 'E403 trust refused' } }, /trust refused/],
]) {
  test(`a failure at ${step} names its reason, and Try again starts from that step and repeats no finished one`, async () => {
    const w = world({ npm: standIn(how) });
    const first = await runSetup(w.db, PKG, w.deps);
    assert.equal(first.failed.step, step);
    assert.match(first.failed.reason, reason);
    assert.equal(last(w).state, 'failed');
    assert.equal(last(w).failed.step, step);
    const done = Object.keys(last(w).steps).filter(s => last(w).steps[s].done);
    assert.ok(!done.includes(step), 'the failed step is not marked done');
    // fix the cause, then try again on the same records
    w.npm.cfg.fail = {}; w.npm.cfg.version = '11.12.0';
    const before = w.npm.calls.length;
    const again = await runSetup(w.db, PKG, w.deps);
    assert.deepEqual(again, { ok: true });
    const names = w.npm.calls.slice(before).map(c => c[0]);
    for (const s2 of done) { const call = { claim: 'publish', trust: 'trustAdd' }[s2]; if (call) assert.ok(!names.includes(call), `${s2} was repeated`); }
    if (step === 'trust') assert.ok(!names.includes('publish'));
    assert.equal(last(w).state, 'set-up');
    assert.equal(last(w).failed, undefined, 'the failure is cleared');
  });
}

test('Try again after a failed trust step does not publish the placeholder again', async () => {
  const w = world({ npm: standIn({ fail: { trust: 'E500 npm is down' } }) });
  assert.equal((await runSetup(w.db, PKG, w.deps)).failed.step, 'trust');
  assert.equal(w.npm.calls.filter(c => c[0] === 'publish').length, 1);
  const npm2 = standIn({ owners: ['maker'] }); // the name is the account's now
  npm2.state.owners = ['maker'];
  const r = await runSetup(w.db, PKG, { ...w.deps, npm: npm2 });
  assert.deepEqual(r, { ok: true });
  assert.ok(!npm2.calls.some(c => c[0] === 'publish'), 'the claim is done and is not repeated');
  assert.ok(!npm2.calls.some(c => c[0] === 'owners'));
  assert.deepEqual(npm2.calls.map(c => c[0]), ['login', 'trustList', 'trustAdd']);
});

test('Start the release fails with its reason when no run appears, the run fails or the workflow does not start; Try again starts it again', async () => {
  for (const [hub, re] of [[hubs({ appear: 99 }), /no run of release\.yml appeared for T-1/], [hubs({ conclusion: 'failure' }), /failed \(failure\)/], [hubs({ start: 'HTTP 422 no workflow_dispatch' }), /did not start for T-1.*422/]]) {
    const w = world({ hub, npm: standIn({ owners: ['maker'], trust: [{ id: 'a', ...FIELDS, expired: false, publish: true }] }) });
    const r = await runSetup(w.db, PKG, w.deps);
    assert.equal(r.failed.step, 'release');
    assert.match(r.failed.reason, re);
    assert.equal(last(w).state, 'failed');
    assert.ok(last(w).steps.trust.done, 'the finished steps are kept');
    assert.ok(!last(w).steps.release?.done);
    const ok = hubs();
    const again = await runSetup(w.db, PKG, { ...w.deps, github: ok.github });
    assert.deepEqual(again, { ok: true });
    assert.deepEqual(ok.log.map(l => l[0]), ['start']);
    assert.ok(last(w).steps.release.done);
  }
});

test('Try again of the release repeats no ticket that already has its run', async () => {
  const w = world({ tickets: ['T-1', 'T-2'], npm: standIn({ owners: ['maker'], trust: [{ id: 'a', ...FIELDS, expired: false, publish: true }] }) });
  const github = t => (t === 'T-2' ? hubs({ start: 'HTTP 500' }) : w.hub).github(t);
  assert.equal((await runSetup(w.db, PKG, { ...w.deps, github })).failed.step, 'release');
  assert.deepEqual(w.hub.log.map(l => l[1]), ['T-1']);
  const ok = hubs();
  await runSetup(w.db, PKG, { ...w.deps, github: ok.github });
  assert.deepEqual(ok.log.map(l => l[1]), ['T-2'], 'only the ticket with no run');
});

test('the temporary sign-in is gone after success, failure, Stop and an engine restart, and no log or record holds it', async () => {
  const ok = world();
  await runSetup(ok.db, PKG, ok.deps);
  assert.deepEqual(tempLeft(ok.tmpRoot), [], 'success');
  const bad = world({ npm: standIn({ fail: { claim: `E403 bad token _authToken=${TOKEN}` } }) });
  const r = await runSetup(bad.db, PKG, bad.deps);
  assert.deepEqual(tempLeft(bad.tmpRoot), [], 'failure');
  assert.ok(!r.failed.reason.includes(TOKEN), 'the reason holds no token');
  for (const w of [ok, bad]) assert.ok(!everything(w).includes(TOKEN) && !everything(w).includes(w.tmpRoot), 'no log, record, note or instruction holds it');

  const slow = world({ npm: standIn({ hang: 'login' }) });
  const running = runSetup(slow.db, PKG, slow.deps);
  for (let i = 0; i < 50 && !existsSync(slow.tmpRoot) || !tempLeft(slow.tmpRoot).length; i++) await new Promise(r2 => setTimeout(r2, 5));
  assert.equal(tempLeft(slow.tmpRoot).length, 1, 'the file exists while the setup runs');
  assert.equal(stopSetup(PKG), true);
  const stopped = await running;
  assert.match(stopped.failed.reason, /stopped/);
  assert.deepEqual(tempLeft(slow.tmpRoot), [], 'stop');
  assert.equal(last(slow).state, 'failed');
  assert.ok(last(slow).steps.check.done, 'the finished steps are kept');
  assert.equal(stopSetup(PKG), false, 'nothing runs now');

  // an engine that died part way left the folder: the next start removes it
  const left = join(ok.tmpRoot, `${TMP_PREFIX}dead`);
  mkdirSync(left); writeFileSync(join(left, 'npmrc'), `_authToken=${TOKEN}`);
  mkdirSync(join(ok.tmpRoot, 'other-folder'));
  assert.deepEqual(sweepTemp(ok.tmpRoot), [`${TMP_PREFIX}dead`]);
  assert.deepEqual(readdirSync(ok.tmpRoot), ['other-folder']);
});

test('a setup that says running at an engine start is run again from its first step not done, and the sign-in file of the dead engine goes', async t => {
  const w = world({ npm: standIn({ owners: ['maker'], trust: [{ id: 'a', ...FIELDS, expired: false, publish: true }] }) });
  const dead = join(w.tmpRoot, `${TMP_PREFIX}dead`);
  mkdirSync(dead); writeFileSync(join(dead, 'npmrc'), `_authToken=${TOKEN}`);
  const api = createApi(w.db, { token: 'k', npmSetup: w.deps });
  t.after(() => api.close());
  for (let i = 0; i < 100 && last(w).state !== 'set-up'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(last(w).state, 'set-up');
  assert.ok(!existsSync(dead));
  assert.deepEqual(tempLeft(w.tmpRoot), []);
});

test('a build\'s own token cannot start or stop a setup, and the owner\'s press runs it', async t => {
  const w = world();
  advanceSteps(w.db, PKG, { state: 'failed', failed: { step: 'check', reason: 'made-up' } }); // a failed setup waits for the press; a running one is resumed at a start
  const api = createApi(w.db, { token: 'k', npmSetup: w.deps, caller: async req => (req.headers['x-of-run'] ? { run: req.headers['x-of-run'], by: 'header' } : null) });
  await new Promise(ok => api.listen(0, '127.0.0.1', ok));
  t.after(() => api.close());
  const post = (path, headers = {}) => fetch(`http://127.0.0.1:${api.address().port}/api/npm-setup/${path}`, { method: 'POST', headers: { authorization: 'Bearer k', ...headers }, body: JSON.stringify({ package: PKG }) });
  for (const path of ['run', 'stop', 'start']) {
    const res = await post(path, { 'x-of-run': 'T-1#1' });
    assert.equal(res.status, 403, path);
    assert.match((await res.json()).error ?? '', /only the owner/);
  }
  assert.equal(w.npm.calls.length, 0, 'nothing ran');
  assert.equal(last(w).state, 'failed');
  const res = await post('run');
  assert.equal(res.status, 202);
  for (let i = 0; i < 100 && last(w).state !== 'set-up'; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(last(w).state, 'set-up');
});

test('a machine that is off, has no browser, has an old npm or is a remote build machine is not picked, and the reason is given when none is left', () => {
  const list = [{ ...GOOD, name: 'off-one', on: false }, { ...GOOD, name: 'no-browser', browser: false }, { ...GOOD, name: 'old-npm', npm: '10.9.9' }, { ...GOOD, name: 'remote-one', remote: true }];
  const none = pickMachine(list);
  assert.equal(none.machine, undefined);
  for (const re of [/off-one is off/, /no-browser has no browser/, /old-npm has npm 10\.9\.9.*11\.10\.0 or newer/, /remote-one is a remote build machine/]) assert.match(none.none, re);
  assert.deepEqual(pickMachine([...list, GOOD]), { machine: 'host-1' });
  assert.match(pickMachine([]).none, /none is listed/);
  assert.equal(pickMachine([{ ...GOOD, npm: '11.10.0' }]).machine, 'host-1');
  assert.equal(pickMachine([{ ...GOOD, npm: '12.0.0' }]).machine, 'host-1');
  assert.equal(pickMachine([{ ...GOOD, npm: '11.9.9' }]).machine, undefined);
  // the card gives the app the machine's name, or the reason
  assert.equal(npmCard(FIELDS, pickMachine([GOOD])).machine, 'host-1');
  assert.match(npmCard(FIELDS, pickMachine(list)).noMachine, /No machine can run the npm setup/);
  // a run on a list with no machine fails at the first step, before any npm call
});

test('a setup with no machine that can run it stops at the first step with the reason and runs no npm', async () => {
  const w = world({ machines: [{ ...GOOD, remote: true }] });
  const r = await runSetup(w.db, PKG, w.deps);
  assert.equal(r.failed.step, 'check');
  assert.match(r.failed.reason, /remote build machine/);
  assert.equal(w.npm.calls.length, 0);
});

test('one setup runs at a time for a package', async () => {
  const w = world({ npm: standIn({ hang: 'login' }) });
  const first = runSetup(w.db, PKG, w.deps);
  assert.deepEqual(await runSetup(w.db, PKG, w.deps), { busy: true });
  stopSetup(PKG);
  await first;
});

test('the approval address npm printed is kept for the app, and cleared once approved', async () => {
  const w = world();
  const seen = [];
  const npm = Object.assign(standIn(), { login: async ({ onUrl, userconfig }) => { writeFileSync(userconfig, 'x'); onUrl(URL); seen.push(last(w).approve); } });
  await runSetup(w.db, PKG, { ...w.deps, npm });
  assert.deepEqual(seen, [URL]);
  assert.equal(last(w).approve, undefined);
});

test('the real npm command line reads the address as the installed npm prints it, and a request for a code gives none', async () => {
  const out = `Login at:\n${URL}\nPress ENTER to open in the browser...\n`;
  assert.equal(ADDRESS.exec(out)[1], URL);
  assert.equal(ADDRESS.exec('npm error code EOTP\nnpm error This operation requires a one-time password from your authenticator.'), null);
  const seen = [];
  const cli = npmCli({ run: async (bin, args, o) => { seen.push(args); if (args[0] === 'login') { o.onStdout('Login at:\n'); o.onStdout(`${URL}\n`); } return ''; } });
  await cli.login({ userconfig: '/tmp/x', signal: null, onUrl: u => seen.push(u) });
  assert.ok(seen.includes(URL));
  assert.deepEqual(seen[0], ['login', '--auth-type=web', '--userconfig', '/tmp/x']);
  assert.equal(seen.filter(x => x === URL).length, 1, 'told once');
  const cli2 = npmCli({ run: async () => { throw new Error('npm error code E404'); } });
  assert.deepEqual(await cli2.owners('nope', {}), { found: false });
  const cli3 = npmCli({ run: async (_b, args) => (args[0] === 'view' ? JSON.stringify(['maker <maker-at-made-up>', { name: 'other' }]) : '') });
  assert.deepEqual(await cli3.owners('x', {}), { found: true, maintainers: ['maker', 'other'] });
  // the sign-in step with no address fails with that reason
  const w = world({ npm: Object.assign(standIn(), { login: async () => { throw new Error('npm error code EOTP: this operation requires a one-time password'); } }) });
  const r = await runSetup(w.db, PKG, w.deps);
  assert.match(r.failed.reason, /npm gave no approval address/);
});

test('scrub removes a token, a one-time code and the named paths', () => {
  const s = scrub(`failed _authToken=${TOKEN} and otp: 123456 at /tmp/x/npmrc`, ['/tmp/x/npmrc']);
  assert.ok(!s.includes(TOKEN) && !s.includes('123456') && !s.includes('/tmp/x'));
});

test('the real npm command line runs each call with the one settings file and reads the trusted publishers', async () => {
  const seen = [];
  const run = async (_bin, args, o) => {
    seen.push({ args, cwd: o.cwd });
    if (args[0] === 'trust' && args[1] === 'list') return JSON.stringify([{ id: 'a', repository: 'acme/widgets', file: 'release.yml', environment: 'npm', expired: true, permission: 'publish' }, { id: 'b', repo: 'acme/other', workflow: 'x.yml' }]);
    return args[0] === '--version' ? '11.12.0\n' : args[0] === 'whoami' ? 'maker\n' : '';
  };
  const cli = npmCli({ run }), o = { userconfig: '/tmp/made-up/npmrc' };
  assert.equal(await cli.version(), '11.12.0');
  assert.equal(await cli.whoami(o), 'maker');
  await cli.publish({ dir: '/tmp/made-up/pkg', access: 'public', ...o });
  assert.deepEqual(await cli.trustList(PKG, o), [
    { id: 'a', repo: 'acme/widgets', workflow: 'release.yml', environment: 'npm', expired: true, publish: true },
    { id: 'b', repo: 'acme/other', workflow: 'x.yml', environment: '', expired: false, publish: true }]);
  await cli.trustRevoke(PKG, 'a', o);
  await cli.trustAdd(PKG, FIELDS, o);
  await cli.trustAdd(PKG, { ...FIELDS, environment: '' }, o);
  const line = i => seen[i].args.join(' ');
  assert.match(line(2), /^publish --access public --userconfig \/tmp\/made-up\/npmrc$/);
  assert.equal(seen[2].cwd, '/tmp/made-up/pkg');
  assert.match(line(4), /^trust revoke acme-widgets --id a --userconfig/);
  assert.match(line(5), /^trust github acme-widgets --repository acme\/widgets --file release\.yml --environment npm --allow-publish --yes --userconfig/);
  assert.doesNotMatch(line(6), /--environment/);
  assert.ok(seen.slice(2).every(s => s.args.includes('--userconfig')), 'every npm call uses the one settings file');
  const error = npmCli({ run: async () => { throw new Error('npm error code E500'); } });
  await assert.rejects(error.owners('x', {}), /E500/);
});

test('this machine is read for the picker: a Mac or a display has a browser, and an npm that cannot be read has no version', async () => {
  assert.deepEqual(await localMachine({ version: async () => '11.12.0' }, { name: 'host-2', platform: 'darwin', display: undefined }), { name: 'host-2', on: true, browser: true, npm: '11.12.0', remote: false });
  const bare = await localMachine({ version: async () => { throw new Error('no npm'); } }, { name: 'host-3', platform: 'linux', display: undefined });
  assert.deepEqual([bare.browser, bare.npm], [false, null]);
  assert.equal((await localMachine({ version: async () => '11.12.0' }, { platform: 'linux', display: ':0' })).browser, true);
});

// ---- the press on the card of a ticket's question, and what the question shows (body.npm)
import { ask as askQuestion } from '../src/questions.mjs';
async function cardWorld(opts = {}) {
  const w = world({ ...opts, seed: false });
  w.db.addEntry({ ticket: 'T-1', kind: 'instruction', key: 'seed', body: { text: 'x' } });
  askQuestion(w.db, 'T-1', { classes: ['accounts', 'other'], need: { kind: 'step', step: 'make' }, evidence: ['the release checks passed'], ...npmCard(FIELDS, pickMachine(opts.machines ?? [GOOD])) });
  w.api = createApi(w.db, { token: 'k', npmSetup: w.deps, caller: async req => (req.headers['x-of-run'] ? { run: req.headers['x-of-run'], by: 'header' } : null) });
  await new Promise(ok => w.api.listen(0, '127.0.0.1', ok));
  w.post = (path = '') => fetch(`http://127.0.0.1:${w.api.address().port}/api/tickets/T-1/npm${path}`, { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{}' });
  w.card = () => w.db.openQuestion('T-1').body.npm;
  w.until = async f => { for (let i = 0; i < 200 && !f(); i++) await new Promise(r => setTimeout(r, 10)); };
  return w;
}
const states = c => c.steps.map(s => s.state).join(',');

test('the press runs the setup and the question shows each step running, then done, the approval address, and the release run', async t => {
  const w = await cardWorld();
  t.after(() => w.api.close());
  const seen = [];
  const login = w.npm.login;
  w.npm.login = async o => login({ ...o, onUrl: u => { o.onUrl(u); seen.push(w.card()); } });
  assert.equal(w.card().state, undefined, 'no state before the press');
  assert.equal((await w.post()).status, 202);
  await w.until(() => w.card().state === 'done');
  const c = w.card();
  assert.equal(c.state, 'done');
  assert.deepEqual(c.steps.map(s => s.label), ['Signed in to npm', 'Claim the name', 'Add the trusted publisher', 'Start the release']);
  assert.equal(states(c), 'done,done,done,done');
  assert.match(c.run, /actions\/runs\/T-1/);
  assert.equal(c.package, PKG);
  assert.equal(seen[0].state, 'running');
  assert.equal(seen[0].url, URL, 'the address shows while npm waits');
  assert.equal(states(seen[0]), 'running,waiting,waiting,waiting');
  assert.equal(c.url, undefined, 'no address once approved');
  assert.equal(c.canRun, true);
});

test('a failed trusted publisher shows its reason, keeps two steps done, and the second press starts there', async t => {
  const w = await cardWorld({ npm: standIn({ fail: { trust: 'E403 trust refused' } }) });
  t.after(() => w.api.close());
  await w.post();
  await w.until(() => w.card().state === 'failed');
  let c = w.card();
  assert.equal(states(c), 'done,done,failed,waiting');
  assert.equal(c.steps[2].reason, c.error);
  assert.match(c.error, /trust refused/);
  w.npm.cfg.fail = {};
  const before = w.npm.calls.length;
  assert.equal((await w.post()).status, 202);
  await w.until(() => w.card().state === 'done');
  const again = w.npm.calls.slice(before).map(x => x[0]);
  assert.ok(!again.includes('publish') && !again.includes('owners'), 'the name is not claimed again');
  assert.equal(states(w.card()), 'done,done,done,done');
});

test('no machine with a browser gives canRun false and the reason, and no npm process starts', async t => {
  const w = await cardWorld({ machines: [{ ...GOOD, browser: false }] });
  t.after(() => w.api.close());
  assert.equal(w.card().state, undefined);
  await w.post();
  await w.until(() => w.card().state === 'failed');
  const c = w.card();
  assert.equal(c.canRun, false);
  assert.match(c.why, /has no browser/);
  assert.equal(w.npm.calls.length, 0);
});

test('Stop during the run ends the npm process and keeps the finished steps', async t => {
  const w = await cardWorld({ npm: standIn({ owners: ['maker'], hang: 'login' }) });
  t.after(() => w.api.close());
  await w.post();
  await w.until(() => w.card().url);
  assert.equal(w.card().steps[0].state, 'running');
  const res = await w.post('/stop');
  assert.deepEqual(await res.json(), { package: PKG, stopped: true });
  await w.until(() => w.card().state === 'failed');
  assert.match(w.card().error, /stopped/);
  assert.ok(last(w).steps.check.done, 'the finished step stays');
  assert.deepEqual(tempLeft(w.tmpRoot), []);
  assert.equal((await w.post('/stop')).status, 200);
});

test('a build session cannot press the card, and a ticket with no card gets 404', async t => {
  const w = await cardWorld();
  t.after(() => w.api.close());
  const url = p => `http://127.0.0.1:${w.api.address().port}${p}`;
  const res = await fetch(url('/api/tickets/T-1/npm'), { method: 'POST', headers: { authorization: 'Bearer k', 'x-of-run': 'T-1#1' }, body: '{}' });
  assert.equal(res.status, 403);
  assert.equal((await fetch(url('/api/tickets/T-9/npm'), { method: 'POST', headers: { authorization: 'Bearer k' }, body: '{}' })).status, 404);
  assert.equal(w.npm.calls.length, 0);
});
