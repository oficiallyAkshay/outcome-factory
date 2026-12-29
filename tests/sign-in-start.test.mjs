// The sign-in check at the start of a run (src/sign-in-live.mjs, adapters/agent/cli.mjs): 3 tickets that name one signed-out stand-in app start no
// agent and make one question; a good look closes it and they start; a ticket that names no app starts as before; the planted case runs each hour
// from the engine's timers. Stand-in app, made-up cookies and a fake clock only; the one server of the planted case is closed in the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { liveSignIn, signInTasks, plantedSignOut, PLANT_NAME } from '../src/sign-in-live.mjs';
import { periodic } from '../src/intake.mjs';
import { SIGNOUTS_FILE } from '../src/sign-in.mjs';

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
