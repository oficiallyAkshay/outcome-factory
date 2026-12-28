// The sign-in check before a run (src/sign-in.mjs): a stand-in app on 127.0.0.1 that can end its login, a made-up cookie file that holds a good
// or an ended login, a fake clock and 3 waiting tickets. No browser, no keychain, no real site: the pure cases always run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importCookies, deriveKey } from '../src/cookie-import.mjs';
import { createGate, judge, appendKept, importOrThrow, FRESH_MS, HOUR_MS, RUNS_FILE, SIGNOUTS_FILE, KEEP_LINES } from '../src/sign-in.mjs';

const roots = [];
const root = () => { const d = mkdtempSync(join(tmpdir(), 'sign-in-')); roots.push(d); return d; };
after(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });

// The stand-in app: /check shows the mark only for the cookie `sid` it holds as good; `mode` can make it fail with a server error.
async function standIn(t) {
  const app = { good: 'v1', mode: 'ok', loads: 0, jar: '', endLogin() { app.good = `ended-${Math.random().toString(16).slice(2)}`; } };
  const server = createServer((req, res) => {
    app.loads++;
    const sid = /(?:^|; )sid=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
    if (app.mode === 'error') { res.statusCode = 500; return res.end('boom'); }
    res.end(sid === app.good ? 'welcome MARK-IN' : 'Sign in please');
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  t.after(async () => { server.closeAllConnections(); await new Promise(ok => server.close(ok)); });
  app.port = server.address().port;
  app.load = () => new Promise(done => {
    const r = request({ host: '127.0.0.1', port: app.port, path: '/check', agent: false, headers: { cookie: app.jar ? `sid=${app.jar}` : '' } }, res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => done({ status: res.statusCode, text: t })); });
    r.on('error', e => done({ error: e.message })); r.end();
  });
  return app;
}

// A made-up cookie file in the shape of Chrome's: one cookie `sid` of 127.0.0.1, encrypted with a made-up password.
const PASSWORD = ['made', 'up', 'pass'].join('-');
function cookieFile(dir, value) {
  const file = join(dir, 'Default', 'Network', 'Cookies');
  mkdirSync(join(dir, 'Default', 'Network'), { recursive: true });
  rmSync(file, { force: true });
  const c = createCipheriv('aes-128-cbc', deriveKey(PASSWORD), Buffer.alloc(16, 0x20));
  const enc = Buffer.concat([Buffer.from('v10'), c.update(Buffer.concat([createHash('sha256').update('127.0.0.1').digest(), Buffer.from(value)])), c.final()]);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)').run('127.0.0.1', 'sid', '', enc, '/', 0, 0, 0, 1);
  db.close();
}

// A gate over one stand-in app, with the real cookie import reading the made-up file, a fake clock and a recorder for the questions.
async function rig(t, over = {}) {
  const dir = root(), chrome = join(dir, 'chrome'), state = join(dir, 'state');
  const app = await standIn(t);
  app.jar = 'v1'; cookieFile(chrome, 'v1');
  const clock = { t: 1_800_000_000_000 }, asked = [], alarms = [], closed = [], imports = [];
  let key = () => PASSWORD;
  const gate = createGate({
    apps: { example: { signedIn: 'MARK-IN' } }, dir: state, now: () => clock.t,
    load: () => app.load(),
    reimport: () => importOrThrow(importCookies, { profileDir: chrome, keyProvider: () => key(), relay: { send: async (_m, p) => { app.jar = p.value; imports.push(p.name); return { success: true }; } }, only: ['127.0.0.1'], stateDir: state, now: () => clock.t }),
    raise: o => { const joined = asked.some(a => a.cause.key === o.cause.key); asked.push({ ...o, joined }); return { joined }; },
    close: o => closed.push(o), alarm: (k, text) => alarms.push([k, text]), ...over,
  });
  return { dir, chrome, state, app, clock, asked, alarms, closed, imports, gate, setKey: f => { key = f; }, lines: f => (existsSync(join(state, f)) ? readFileSync(join(state, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) };
}
const T3 = ['S-1', 'S-2', 'S-3'];

test('judge: the mark is signed in, no mark is signed out, a server error or no answer is down, a code page is left alone', () => {
  assert.equal(judge({ status: 200, text: 'hi MARK-IN' }, 'MARK-IN'), 'in');
  assert.equal(judge({ status: 200, text: 'Sign in' }, 'MARK-IN'), 'out');
  assert.equal(judge({ status: 401, text: '' }, 'MARK-IN'), 'out');
  assert.equal(judge({ status: 500, text: '' }, 'MARK-IN'), 'down');
  assert.equal(judge({ status: 404, text: '' }, 'MARK-IN'), 'down');
  assert.equal(judge({ error: 'refused' }, 'MARK-IN'), 'down');
  assert.equal(judge({ status: 200, text: 'Enter the code we sent you' }, 'MARK-IN'), 'challenge');
});

test('a good result counts for 30 minutes: 10 runs load the check page once, and a run after 30 minutes loads it again', async t => {
  const r = await rig(t);
  for (let i = 0; i < 10; i++) assert.deepEqual(await r.gate.before('example', `S-${i}`), { go: true });
  assert.equal(r.app.loads, 1);
  r.clock.t += FRESH_MS + 1;
  assert.equal((await r.gate.before('example', 'S-x')).go, true);
  assert.equal(r.app.loads, 2);
});

test('a login that a new import repairs makes no question, and 3 waiting tickets all go with one line of the case', async t => {
  const r = await rig(t);
  await r.gate.before('example', 'S-0');
  r.clock.t += FRESH_MS + 1;
  r.app.endLogin(); cookieFile(r.chrome, r.app.good); // the owner's Chrome still holds a good login
  const out = await Promise.all(T3.map(t => r.gate.before('example', t)));
  assert.ok(out.every(o => o.go), JSON.stringify(out));
  assert.equal(r.asked.length, 0, 'no question');
  assert.equal(r.lines(RUNS_FILE).length, 0);
  assert.equal(r.imports.length, 1, 'one import for the 3 tickets');
  assert.deepEqual(r.lines(SIGNOUTS_FILE).map(({ at, ...x }) => x), [{ app: 'example', planted: false, tickets: 3, questions: 0, restarted: 3, failed: 0 }]);
});

test('still signed out after the import: one question for 3 tickets, one line in browser-runs at once, and a good look closes it with all 3 restarted', async t => {
  const r = await rig(t);
  await r.gate.before('example', 'S-0');
  r.clock.t += FRESH_MS + 1;
  r.app.endLogin(); // the owner is signed out in his own Chrome too: the cookie file holds the old login
  const out = await Promise.all(T3.map(t => r.gate.before('example', t)));
  assert.ok(out.every(o => !o.go && o.why === 'asked'), JSON.stringify(out));
  assert.equal(r.asked.filter(a => !a.joined).length, 1, 'one new question, the others join it');
  assert.deepEqual([...new Set(r.asked.map(a => a.cause.key))], ['example']);
  assert.equal(r.asked.length, 3);
  const runs = r.lines(RUNS_FILE);
  assert.equal(runs.length, 1, 'one line when the question is raised');
  const { at, ...line } = runs[0];
  assert.ok(Number.isFinite(at));
  assert.deepEqual(line, { run: null, ticket: line.ticket, app: 'example', opened: false, asked: true });
  assert.ok(T3.includes(line.ticket));
  // Nothing is closed before the login works; an hour later it is looked at again and still signed out.
  r.clock.t += HOUR_MS;
  assert.equal(await r.gate.poll('example'), null);
  assert.equal(r.closed.length, 0);
  // The owner signs in; his answer looks at once and closes the question.
  cookieFile(r.chrome, r.app.good);
  assert.deepEqual(await r.gate.poll('example', { force: true }), { closed: 3 });
  assert.equal(r.closed.length, 1);
  assert.deepEqual(r.lines(SIGNOUTS_FILE).map(({ at: _a, ...x }) => x), [{ app: 'example', planted: false, tickets: 3, questions: 1, restarted: 3, failed: 0 }]);
  assert.equal((await r.gate.before('example', 'S-4')).go, true);
});

test('a server error of the app makes no question: an alarm, no ask, and the run tries again later', async t => {
  const r = await rig(t);
  r.app.mode = 'error';
  const out = await Promise.all(T3.map(t => r.gate.before('example', t)));
  assert.ok(out.every(o => !o.go && o.why === 'down'));
  assert.equal(r.asked.length, 0);
  assert.equal(r.alarms[0][0], 'engine:sign-in:example');
  assert.equal(r.lines(RUNS_FILE).length, 0);
  r.app.mode = 'ok';
  assert.equal((await r.gate.before('example', 'S-1')).go, true, 'a later try works');
});

test('a page that asks for a code is left alone: the run goes on and nothing is imported or asked', async t => {
  const r = await rig(t, { load: async () => ({ status: 200, text: 'Enter the code we sent to your phone' }) });
  assert.equal((await r.gate.before('example', 'S-1')).go, true);
  assert.equal(r.asked.length + r.imports.length, 0);
});

test('one app signed out does not hold the tickets of another app', async t => {
  const r = await rig(t, { apps: { example: { signedIn: 'MARK-IN' }, other: { signedIn: 'OTHER-IN' } } });
  const load = r.app.load; let other = true;
  const gate = createGate({ apps: { example: { signedIn: 'MARK-IN' }, other: { signedIn: 'OTHER-IN' } }, dir: r.state, now: () => r.clock.t, load: a => (a === 'other' ? (other ? { status: 200, text: 'OTHER-IN' } : { status: 200, text: 'no' }) : load()), reimport: async () => {}, raise: o => { r.asked.push(o); return { joined: false }; } });
  r.app.endLogin();
  assert.equal((await gate.before('example', 'S-1')).go, false);
  assert.equal((await gate.before('other', 'S-2')).go, true);
  other = false;
});

test('the keychain refusing the read is one question of its own, asked once for all sites', async t => {
  const r = await rig(t, { apps: { example: { signedIn: 'MARK-IN' } } });
  r.setKey(() => { throw Object.assign(new Error('the keychain did not give the key'), { refused: true }); });
  r.app.endLogin();
  const out = await Promise.all(T3.map(t => r.gate.before('example', t)));
  assert.ok(out.every(o => !o.go) && out[0].why === 'keychain', JSON.stringify(out));
  assert.deepEqual([...new Set(r.asked.map(a => a.cause))].map(c => JSON.stringify(c)), [JSON.stringify({ kind: 'sign-in', key: 'keychain' })]);
  assert.equal(r.lines(RUNS_FILE).length, 1);
});

test('a site that signs out again within an hour of each import, 3 times, is marked cannot-be-shared: imports stop and the owner is asked once with that fact', async t => {
  const r = await rig(t);
  await r.gate.before('example', 'S-0');
  for (let i = 0; i < 3; i++) {
    r.clock.t += FRESH_MS + 1;
    r.app.endLogin(); cookieFile(r.chrome, r.app.good);
    const o = await r.gate.before('example', `S-${i}`);
    if (i < 3) assert.equal(o.go, true, `repaired ${i}`);
  }
  assert.equal(r.imports.length, 3);
  r.clock.t += FRESH_MS + 1;
  r.app.endLogin(); cookieFile(r.chrome, r.app.good);
  const o = await r.gate.before('example', 'S-9');
  assert.deepEqual([o.go, o.why], [false, 'cannot-be-shared']);
  assert.equal(r.imports.length, 3, 'no new import');
  assert.equal(r.asked.length, 1);
  assert.equal(r.asked[0].cannotShare, true);
  assert.equal((await r.gate.before('example', 'S-10')).go, false);
  assert.equal(r.asked.filter(a => !a.joined).length, 1, 'asked once; a later ticket joins');
  assert.equal(r.imports.length, 3);
});

test('"no" or "skip" holds the tickets of the app with that reason, and nothing asks again', async t => {
  const r = await rig(t);
  await r.gate.before('example', 'S-0');
  r.clock.t += FRESH_MS + 1; r.app.endLogin();
  await Promise.all(T3.map(t => r.gate.before('example', t)));
  assert.deepEqual(await r.gate.poll('example', { no: true }), { held: 3 });
  assert.deepEqual(await r.gate.before('example', 'S-7'), { go: false, why: 'held' });
  assert.equal(r.asked.length, 3);
  assert.equal(r.lines(RUNS_FILE).length, 1);
  assert.equal(r.lines(SIGNOUTS_FILE).length, 1);
});

test('the planted case each hour: repaired once, unrepaired the next time, its planted question closed by the engine, lines marked planted with an app not in the settings', async t => {
  const r = await rig(t);
  const standin = await standIn(t); standin.jar = 'v1';
  const plant = { name: 'planted-stand-in', mark: 'MARK-IN', tickets: ['P-1', 'P-2', 'P-3'], repairs: false, endLogin: () => standin.endLogin(), reimport: async () => { if (plant.repairs) standin.jar = standin.good; }, restore: () => { standin.jar = standin.good; } };
  const gate = createGate({ apps: {}, dir: r.state, now: () => r.clock.t, load: () => standin.load(), reimport: async () => { throw new Error('never'); }, raise: o => { r.asked.push(o); return { joined: r.asked.length > 1 }; }, close: o => r.closed.push(o), plant });
  const first = await gate.plantOnce(0);
  assert.ok(first.every(o => o.go));
  assert.equal(r.asked.length, 0);
  const second = await gate.plantOnce(1);
  assert.ok(second.every(o => !o.go));
  assert.ok(r.asked.length >= 1 && r.asked.every(a => a.planted === true));
  assert.equal(r.closed.length, 1);
  assert.equal(r.closed[0].planted, true);
  const lines = r.lines(SIGNOUTS_FILE);
  assert.equal(lines.length, 2);
  assert.ok(lines.every(l => l.planted === true && l.app === 'planted-stand-in' && l.tickets === 3 && l.failed === 0));
  assert.deepEqual(lines.map(l => [l.questions, l.restarted]), [[0, 3], [1, 3]]);
});

test('appendKept keeps the newest 1,000 lines', () => {
  const file = join(root(), 'x.jsonl');
  for (let i = 0; i < KEEP_LINES + 5; i++) appendKept(file, { i });
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, KEEP_LINES);
  assert.equal(JSON.parse(lines[0]).i, 5);
});

test('a refused cookie read keeps its owner-class alarm key through the live alarm wrapper', async () => {
  const { signInAlarm } = await import('../src/sign-in-live.mjs');
  const keys = [];
  const db = { alarm: o => keys.push(o.key) };
  signInAlarm(db, 'engine:sign-in-access:demo-app', 'x');
  signInAlarm(db, 'engine:sign-in:demo-app', 'y');
  assert.deepEqual(keys, ['engine:sign-in-access:demo-app', 'engine:sign-in:demo-app']);
});
