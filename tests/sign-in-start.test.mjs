// The sign-in check at the start of a run (src/sign-in-live.mjs, adapters/agent/cli.mjs): 3 tickets that name one signed-out stand-in app start no
// agent and make one question; a good look closes it and they start; a ticket that names no app starts as before; the planted case runs each hour
// from the engine's timers. Stand-in app, made-up cookies and a fake clock only; the one server of the planted case is closed in the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { liveSignIn, signInTasks, plantedSignOut, PLANT_NAME } from '../src/sign-in-live.mjs';
import { periodic } from '../src/intake.mjs';
import { SIGNOUTS_FILE, importOrThrow } from '../src/sign-in.mjs';
import { importCookies } from '../src/cookie-import.mjs';
import { answer } from '../src/questions.mjs';

const result = text => `${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0, usage: {} })}\n`;
const BODY = apps => (apps ? `Do the work.\n\`\`\`browser\n${JSON.stringify({ apps })}\n\`\`\`\n` : 'Do the work.');
const BROWSER = { apps: { example: { address: 'http://127.0.0.1:1/check', signedIn: 'MARK-IN' } } };

function rig(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sign-in-start-'));
  const db = open(':memory:');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { t: 1_800_000_000_000 }, app = { signedIn: false }, imports = [];
  const signIn = liveSignIn({ db, browser: BROWSER, stateDir: dir, now: () => clock.t,
    load: async () => ({ status: 200, text: app.signedIn ? 'hello MARK-IN' : 'Sign in please' }),
    reimport: async a => { imports.push(a); }, google: null });
  let starts = 0;
  const agent = cliAgent({ run: async () => { starts++; return result('RESULT: {"status":"done","result":"ok"}'); }, browser: BROWSER }, { signIn });
  const tickets = ['T-1', 'T-2', 'T-3'].map(id => ({ id, title: id, body: BODY(['example']) }));
  for (const [i, tk] of tickets.entries()) { db.upsertTicket({ id: tk.id, source: 't', job: 'build' }); db.startRun({ id: `r${i}`, ticket: tk.id, job: 'build' }); }
  const go = (tk, i) => agent.run({ db, run: `r${i}`, step: { id: 'make' }, index: 'i.md', ticket: tk, outputs: {} }).then(() => null, e => e);
  return { dir, db, clock, app, imports, signIn, tickets, go, starts: () => starts };
}

test('3 tickets that name one signed-out app start no agent and make one question; after the login works all 3 start with no failed try', async t => {
  const r = rig(t);
  const out = await Promise.all(r.tickets.map(r.go));
  assert.ok(out.every(e => e?.signedOut), out.map(e => e?.message).join('; '));
  assert.equal(r.starts(), 0, 'no agent started');
  assert.equal(r.db.openQuestionIds().length, 1, 'one question for the 3 tickets');
  for (let i = 0; i < 3; i++) assert.equal(r.db.step(`r${i}`, 'make').state, 'waiting', 'the step waits, it did not fail');
  assert.equal(r.imports.length, 1, 'one new import for the 3 tickets');
  // The owner signs in; the engine's look finds it and closes the question by itself.
  r.app.signedIn = true;
  const [closed] = await r.signIn.tick();
  assert.deepEqual({ app: closed.app, closed: closed.closed }, { app: 'example', closed: 3 });
  assert.equal(r.db.openQuestionIds().length, 0);
  const again = await Promise.all(r.tickets.map(r.go));
  assert.deepEqual(again, [null, null, null]);
  assert.equal(r.starts(), 3, 'all 3 start');
  const line = JSON.parse(readFileSync(join(r.dir, SIGNOUTS_FILE), 'utf8').trim());
  assert.equal(line.restarted, 3); assert.equal(line.failed, 0);
});

test('an engine restart keeps the wait and the hourly look: a new check takes the open question up again and closes it', async t => {
  const r = rig(t);
  await Promise.all(r.tickets.map(r.go));
  const fresh = liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, load: async () => ({ status: 200, text: r.app.signedIn ? 'MARK-IN' : 'no' }), reimport: async () => {} });
  assert.deepEqual(await fresh.tick(), [], 'still signed out: the question stays open');
  assert.equal(r.db.openQuestionIds().length, 1);
  r.app.signedIn = true;
  r.clock.t += 3_600_000;
  assert.equal((await fresh.tick())[0].closed, 1);
  assert.equal(r.db.openQuestionIds().length, 0);
});

test('a ticket that names no app starts as before and the check loads nothing', async t => {
  const r = rig(t);
  let loads = 0;
  const signIn = liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, load: async () => { loads++; return { status: 200, text: 'no' }; }, reimport: async () => {} });
  let starts = 0;
  const agent = cliAgent({ run: async () => { starts++; return result('RESULT: {"status":"done","result":"ok"}'); }, browser: BROWSER }, { signIn });
  const tk = { id: 'T-9', title: 'x', body: BODY(null) };
  r.db.upsertTicket({ id: 'T-9', source: 't', job: 'build' }); r.db.startRun({ id: 'r9', ticket: 'T-9', job: 'build' });
  await agent.run({ db: r.db, run: 'r9', step: { id: 'make' }, index: 'i.md', ticket: tk, outputs: {} });
  assert.equal(starts, 1); assert.equal(loads, 0);
});

test('an app that is down makes an alarm and a later try, never a question', async t => {
  const r = rig(t);
  const down = liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, load: async () => ({ status: 503, text: '' }), reimport: async () => {} });
  const e = await down.start({ run: 'r0', step: { id: 'make' }, ticket: r.tickets[0] });
  assert.equal(e.kind, 'transient'); assert.ok(!e.signedOut);
  assert.equal(r.db.openQuestionIds().length, 0);
  assert.ok(r.db.alarms().some(a => a.key === 'engine:sign-in:example'));
});

test('the planted case runs each hour on the engine timers with a fake clock and writes its line in browser-signouts.jsonl', async t => {
  const r = rig(t);
  const clock = { t: 1_800_000_000_000 };
  const tasks = signInTasks({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => clock.t });
  const due = periodic(tasks, { now: () => clock.t, db: r.db });
  assert.deepEqual(await due(), [], 'not before its first time');
  clock.t += 120_000;
  assert.deepEqual(await due(), ['signInPlant']);
  const file = join(r.dir, SIGNOUTS_FILE);
  const read = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  for (let i = 0; i < 50 && !read().length; i++) await new Promise(ok => setTimeout(ok, 20));
  assert.equal(read().length, 1);
  clock.t += 3_600_000;
  assert.deepEqual(await due(), ['signInPlant'], 'again an hour later');
  for (let i = 0; i < 50 && read().length < 2; i++) await new Promise(ok => setTimeout(ok, 20));
  const [a, b] = read();
  assert.deepEqual([a, b].map(x => [x.planted, x.app, x.tickets, x.questions, x.restarted, x.failed]), [[true, PLANT_NAME, 3, 0, 3, 0], [true, PLANT_NAME, 3, 1, 3, 0]]);
  assert.equal(r.db.openQuestionIds().length, 0, 'never shown to the owner');
  // With no app in the settings the timer is off.
  assert.equal(signInTasks({ db: r.db, browser: {}, stateDir: r.dir }).signInPlant.hours(), 0);
  assert.equal((await plantedSignOut({ dir: r.dir, now: () => clock.t, n: 2 })).length, 3);
});

test('a good import or a signed-in look clears the sign-in alarms an earlier failure raised', async t => {
  for (const [key, message, how] of [['engine:sign-in:example', 'the import did not finish', 'import'], ['engine:sign-in-access:example', 'Full Disk Access was refused', 'import'], ['engine:sign-in:example', 'x', 'look']]) {
    const r = rig(t);
    let fail = true, signedIn = false;
    const gate = liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, google: null,
      load: async () => ({ status: 200, text: signedIn ? 'hello MARK-IN' : 'Sign in please' }),
      reimport: async () => { if (fail) throw new Error(message); signedIn = true; } });
    await gate.start({ run: 'r0', step: { id: 'make' }, ticket: r.tickets[0] });
    assert.ok(r.db.alarms().some(a => a.key === key), `${key} raised`);
    fail = false; r.clock.t += 3 * 3600_000;
    if (how === 'look') signedIn = true;
    await gate.start({ run: 'r1', step: { id: 'make' }, ticket: r.tickets[1] });
    assert.ok(!r.db.alarms().some(a => a.key === key), `${key} cleared`);
  }
});

// ---- a run that can still go to the other Mac is not asked about first ----
test('with another Mac to try, a run that cannot be signed in here goes there and nobody is asked', async t => {
  for (const [name, load, reimport] of [
    ['signed out', async () => ({ status: 200, text: 'Sign in please' }), async () => {}],
    ['a code page', async () => ({ status: 200, text: 'Enter the code we sent you' }), async () => {}],
    ['no keychain', async () => ({ status: 200, text: 'Sign in please' }), async () => { throw Object.assign(new Error('no key'), { refused: true }); }],
    ['a failed import', async () => ({ status: 200, text: 'Sign in please' }), async () => { throw new Error('the import did not finish'); }],
  ]) {
    const r = rig(t);
    const signIn = liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, load, reimport, google: null });
    const away = new Error('to the other Mac');
    const got = await Promise.all(r.tickets.map((tk, i) => signIn.start({ run: `r${i}`, step: { id: 'make' }, ticket: tk, elsewhere: () => away })));
    assert.deepEqual(got, [away, away, away], name);
    assert.equal(r.db.openQuestionIds().length, 0, `${name}: nobody is asked`);
  }
});

test('with another Mac to try, a run that is signed in here, or repaired here, stays; with none left the one question is asked', async t => {
  const r = rig(t);
  const elsewhere = () => new Error('to the other Mac');
  r.app.signedIn = true;
  assert.equal(await r.signIn.start({ run: 'r0', step: { id: 'make' }, ticket: r.tickets[0], elsewhere }), null);
  const fixed = rig(t);
  const signIn = liveSignIn({ db: fixed.db, browser: BROWSER, stateDir: fixed.dir, now: () => fixed.clock.t, load: async () => ({ status: 200, text: fixed.app.signedIn ? 'MARK-IN' : 'Sign in please' }), reimport: async () => { fixed.app.signedIn = true; }, google: null });
  assert.equal(await signIn.start({ run: 'r0', step: { id: 'make' }, ticket: fixed.tickets[0], elsewhere }), null);
  const out = rig(t);
  const asked = await out.signIn.start({ run: 'r0', step: { id: 'make' }, ticket: out.tickets[0] });
  assert.ok(asked.signedOut);
  assert.equal(out.db.openQuestionIds().length, 1);
});

// ---- the job's own browser is refused after the check of this Mac let the run start ----
const JOB_BROWSER = { app: '/apps/Chrome', port: 9446, apps: { example: { address: 'http://127.0.0.1:1/check', signedIn: 'MARK-IN' } } };
// The shared browser of the check shows the app as `shared`; the job's own browser shows `job()`.
function jobRig(t, { job = () => 'Sign in please', reimport = async () => {}, shared = 'MARK-IN' } = {}) {
  const r = rig(t);
  const browser = { ...JOB_BROWSER, profileDir: join(r.dir, 'browser', 'signed-in') };
  const signIn = liveSignIn({ db: r.db, browser, stateDir: r.dir, now: () => r.clock.t, load: async () => ({ status: 200, text: shared }), reimport: async () => {}, google: null });
  const browserDeps = {
    places: { dir: join(r.dir, 'places') }, startedEnv: async () => ({ OF_BROWSER_CDP: 'http://127.0.0.1:9446/key' }), lookAt: async () => ({}),
    load: async () => ({ status: 200, text: job() }), reimport,
    google: async () => ({ ok: false, why: 'failed', reason: 'the button did nothing' }),
    password: async () => ({ ok: false, why: 'captcha', reason: 'the site shows a captcha' }),
  };
  let starts = 0;
  const agent = cliAgent({ run: async () => { starts++; return result('RESULT: {"status":"done","result":"ok"}'); }, browser }, { signIn, browserDeps, stateDir: r.dir });
  const go = (tk, i) => agent.run({ db: r.db, run: `r${i}`, step: { id: 'make' }, index: 'i.md', ticket: tk, outputs: {} }).then(() => null, e => e);
  return { ...r, signIn, go, starts: () => starts };
}

for (const [name, job, said] of [['signed out', () => 'Sign in please', /1Password: the site shows a captcha/], ['a code page', () => 'Enter the code we sent you', /asks for a code or a captcha/]]) {
  test(`a job whose own browser is ${name} raises the one question of the app, names what each step answered, and counts no failed try`, async t => {
    const r = jobRig(t, { job });
    const first = await r.go(r.tickets[0], 0);
    assert.equal(first.signedOut, true, first.message);
    assert.ok(!first.browserDown, 'not a retried fault');
    const second = await r.go(r.tickets[1], 1);
    assert.equal(second.signedOut, true, second.message);
    assert.equal(r.db.openQuestionIds().length, 1, 'one question; the second ticket joins it');
    const q = r.db.openQuestion('T-1');
    assert.equal(q.body.cause.key, 'example');
    assert.match(q.body.evidence.join('\n'), said);
    assert.equal(r.db.step('r0', 'make').state, 'waiting');
    assert.equal(r.db.step('r1', 'make').state, 'waiting');
    assert.equal(r.starts(), 0);
    // The shared browser shows the app signed in: that is no proof for the job's browser, so only the owner's answer closes it.
    await r.signIn.tick();
    r.clock.t += 2 * 3600_000;
    await r.signIn.tick();
    assert.equal(r.db.openQuestionIds().length, 1, 'the look of the shared browser does not close it');
  });
}

test('a job whose keychain refused raises the keychain question; a job browser that is down stays a retry', async t => {
  const key = jobRig(t, { reimport: async () => { throw Object.assign(new Error('no key'), { refused: true }); } });
  const e = await key.go(key.tickets[0], 0);
  assert.equal(e.signedOut, true, e.message);
  assert.equal(key.db.openQuestion('T-1').body.cause.key, 'keychain');
  const down = jobRig(t, { job: () => { throw new Error('no page'); } });
  const d = await down.go(down.tickets[0], 0);
  assert.deepEqual([d.kind, d.browserDown, !!d.signedOut], ['transient', true, false], d.message);
  assert.equal(down.db.openQuestionIds().length, 0);
});

test('a job refused as signed out with another Mac still to try is sent there, not asked', async t => {
  const r = jobRig(t);
  const e = r.signIn.refused({ run: 'r0', step: { id: 'make' }, ticket: r.tickets[0], app: 'example', code: 'browser-signed-out', reason: 'x', elsewhere: () => new Error('to the other Mac') });
  assert.equal(e.message, 'to the other Mac');
  assert.equal(r.db.openQuestionIds().length, 0);
});

test('the owner\'s answer to the keychain question lets the next import ask the keychain once more, also after an engine restart', async t => {
  const r = rig(t);
  const chrome = join(r.dir, 'owner-chrome');
  mkdirSync(join(chrome, 'Default', 'Network'), { recursive: true });
  writeFileSync(join(chrome, 'Default', 'Network', 'Cookies'), '');
  let asked = 0;
  const keyProvider = async () => { asked++; throw Object.assign(new Error('denied'), { refused: true }); };
  const made = () => liveSignIn({ db: r.db, browser: BROWSER, stateDir: r.dir, now: () => r.clock.t, load: async () => ({ status: 200, text: 'Sign in please' }), google: null, password: null,
    reimport: () => importOrThrow(importCookies, { profileDir: chrome, keyProvider, relay: { send: async () => ({ success: true }) }, only: ['127.0.0.1'], stateDir: r.dir, browsersDir: r.dir }) });
  const start = (signIn, i) => signIn.start({ run: `r${i}`, step: { id: 'make' }, ticket: r.tickets[i] });
  const approve = () => {
    const [ticket] = r.db.openQuestionIds(), q = r.db.openQuestion(ticket);
    assert.equal(q.body.cause.key, 'keychain');
    assert.equal(answer(r.db, ticket, { round: q.round, choice: 'I have approved it', by: 'owner' }), true);
  };
  const signIn = made();
  assert.equal((await start(signIn, 0)).signedOut, true);
  assert.equal(asked, 1);
  approve();
  await signIn.tick();
  assert.equal(asked, 2, 'the import after the answer reads the keychain, inside the hour of the refusal');
  assert.equal((await start(signIn, 1)).signedOut, true);
  assert.equal(asked, 2, 'refused again: the hour holds');
  approve();
  await start(made(), 2);
  assert.equal(asked, 3, 'a new engine reads the answer too');
});
