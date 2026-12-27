// The phone address: `phone on | off | status` and the three routes, against a fake Tailscale command that keeps its Serve and
// Funnel entries in a file. A machine with entries of other services keeps each of them as it was.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import * as phone from '../src/phone.mjs';

const FAKE = `#!/usr/bin/env node
const fs = require('node:fs');
const f = process.env.OF_FAKE_TS, st = JSON.parse(fs.readFileSync(f, 'utf8')), a = process.argv.slice(2);
const save = () => fs.writeFileSync(f, JSON.stringify(st));
const key = p => st.host + ':' + p;
if (a[0] === 'status') { console.log(JSON.stringify({ BackendState: st.backend, Self: { DNSName: st.host + '.', UserID: 7 }, User: { 7: { LoginName: st.login } } })); }
else if (a[0] === 'serve' && a[1] === 'status') { console.log(JSON.stringify(st.serve)); }
else if (a[0] === 'serve' && a[1] === '--bg') {
  const p = a[2].split('=')[1], s = st.serve; s.TCP ??= {}; s.Web ??= {};
  s.TCP[p] = { HTTPS: true }; s.Web[key(p)] = { Handlers: { '/': { Proxy: a[3] } } }; save();
} else if (a[0] === 'serve' && a[2] === 'off') {
  const p = a[1].split('=')[1], s = st.serve; delete s.TCP?.[p]; delete s.Web?.[key(p)]; delete s.AllowFunnel?.[key(p)]; save();
} else { console.error('unknown'); process.exit(2); }
`;

const HOST = 'box.tailnet.example';
const OTHER = { TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
  Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } }, [`${HOST}:8443`]: { Handlers: { '/docs': { Proxy: 'http://127.0.0.1:9000' } } } },
  AllowFunnel: { [`${HOST}:443`]: true } };

// setup() points the engine at a made-up tailscale; the process is put back after each test, as the shared test process requires.
const was = { state: process.env.OF_FAKE_TS, bin: process.env.OF_TAILSCALE };
const put = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
afterEach(() => { put('OF_FAKE_TS', was.state); put('OF_TAILSCALE', was.bin); });

function setup({ serve = OTHER, backend = 'Running', proxy, port = 7420 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'of-phone-'));
  const bin = join(dir, 'tailscale'), state = join(dir, 'state.json'), file = join(dir, 'outcome-factory.json');
  writeFileSync(bin, FAKE); chmodSync(bin, 0o755);
  writeFileSync(state, JSON.stringify({ backend, host: HOST, login: 'me@github', serve: structuredClone(serve) }));
  writeFileSync(file, JSON.stringify({ port, ...(proxy && { proxy }) }));
  process.env.OF_FAKE_TS = state; process.env.OF_TAILSCALE = bin;
  const args = { run: phone.tailscale(), file, enginePort: port };
  return { args, file, dir, serve: () => JSON.parse(readFileSync(state, 'utf8')).serve, proxy: () => JSON.parse(readFileSync(file, 'utf8')).proxy };
}
const without = (serve, port) => { const s = structuredClone(serve); delete s.TCP?.[port]; delete s.Web?.[`${HOST}:${port}`]; delete s.AllowFunnel?.[`${HOST}:${port}`]; return s; };

test('phone on, status and off leave every other Serve and Funnel entry as it was', async () => {
  const t = setup({ proxy: { logins: ['other@github'] } });
  const r = await phone.on(t.args);
  assert.equal(r.port, 10000, 'ports 443 and 8443 hold other entries, so the next free one is ours');
  assert.equal(r.address, `https://${HOST}:10000`);
  assert.deepEqual(without(t.serve(), 10000), OTHER, 'the other entries are unchanged after on');
  assert.deepEqual(t.proxy().logins, ['other@github', 'me@github']);
  assert.equal(t.proxy().origin, `https://${HOST}:10000`);

  const s = await phone.status(t.args);
  assert.equal(s.open, true); assert.equal(s.public, false);
  assert.equal(s.address, `https://${HOST}:10000`);
  assert.ok(s.say.some(l => l.includes('me@github')));

  const off = await phone.off(t.args);
  assert.equal(off.closed, true);
  assert.deepEqual(t.serve(), OTHER, 'the other entries are unchanged after off, and ours is gone');
  assert.deepEqual(t.proxy(), { logins: ['other@github'] }, 'only the login that on added is removed');
  assert.equal((await phone.status(t.args)).open, false);
  assert.equal((await phone.off(t.args)).closed, false, 'a second off has nothing to do');
});

test('phone on twice keeps one entry on the same port, and a login that was already allowed stays after off', async () => {
  const t = setup({ serve: {}, proxy: { logins: ['Me@GitHub'] } });
  assert.equal((await phone.on(t.args)).port, 8443);
  assert.equal((await phone.on(t.args)).port, 8443);
  assert.equal(Object.keys(t.serve().Web).length, 1);
  await phone.off(t.args);
  assert.deepEqual(t.proxy(), { logins: ['Me@GitHub'] });
  assert.deepEqual(t.serve().Web ?? {}, {});
});

test('phone off leaves an entry on its port that it did not make', async () => {
  const t = setup({ serve: {} });
  await phone.on(t.args);
  const st = JSON.parse(readFileSync(process.env.OF_FAKE_TS, 'utf8'));
  st.serve.Web[`${HOST}:8443`].Handlers['/'].Proxy = 'http://127.0.0.1:9999'; // another service took the port over
  writeFileSync(process.env.OF_FAKE_TS, JSON.stringify(st));
  const off = await phone.off(t.args);
  assert.match(off.say, /did not make/);
  assert.equal(t.serve().Web[`${HOST}:8443`].Handlers['/'].Proxy, 'http://127.0.0.1:9999');
});

test('phone on refuses a port that Funnel has open, and never picks one', async () => {
  const funnel = { TCP: { 8443: { HTTPS: true } }, Web: { [`${HOST}:8443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9000' } } } }, AllowFunnel: { [`${HOST}:8443`]: true } };
  const t = setup({ serve: funnel });
  await assert.rejects(phone.on({ ...t.args, port: 8443 }), /Funnel has https port 8443 open/);
  assert.equal((await phone.on(t.args)).port, 10000, 'with no port named, the one Funnel has open is skipped');
  assert.deepEqual(JSON.parse(readFileSync(t.file, 'utf8')).proxy.phone.port, 10000);
  const all = setup({ serve: { AllowFunnel: { [`${HOST}:8443`]: true, [`${HOST}:10000`]: true, [`${HOST}:443`]: true } } });
  await assert.rejects(phone.on(all.args), /no https port is free/);
  assert.equal(all.proxy(), undefined, 'a refused on writes no setting');
});

test('phone on refuses a port that holds an entry it did not make', async () => {
  const t = setup();
  await assert.rejects(phone.on({ ...t.args, port: 8443 }), /another Serve entry/);
  await assert.rejects(phone.on({ ...t.args, port: 9090 }), /takes https on/);
  assert.deepEqual(t.serve(), OTHER);
});

test('with no Tailscale, or signed out, the command says which step is missing', async () => {
  const t = setup({ backend: 'NeedsLogin' });
  await assert.rejects(phone.on(t.args), /signed out/);
  assert.match((await phone.status(t.args)).fault, /signed out/);
  process.env.OF_TAILSCALE = join(t.dir, 'nothing-here');
  await assert.rejects(phone.on(t.args), /not installed/);
  assert.match((await phone.status(t.args)).say[0], /not installed/);
  assert.equal(t.proxy(), undefined);
});

test('status says first that Funnel makes the engine public, whoever made the entry', async () => {
  const exposed = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: 'http://localhost:7420' } } } }, AllowFunnel: { [`${HOST}:443`]: true } };
  const t = setup({ serve: exposed });
  const s = await phone.status(t.args);
  assert.equal(s.public, true);
  assert.match(s.say[0], /^PUBLIC: Funnel/);
  const quiet = setup();
  assert.equal((await phone.status(quiet.args)).public, false, 'Funnel on another service is not ours to name');
});

test('Funnel turned on for the engine raises an alarm, and turning it off clears it', async () => {
  const t = setup({ serve: {} });
  const db = open();
  await phone.on(t.args);
  await phone.watch(db, t.args);
  assert.equal(db.alarms().length, 0);
  const st = JSON.parse(readFileSync(process.env.OF_FAKE_TS, 'utf8'));
  st.serve.AllowFunnel = { [`${HOST}:8443`]: true };
  writeFileSync(process.env.OF_FAKE_TS, JSON.stringify(st));
  await phone.watch(db, t.args);
  const a = db.alarms().find(x => x.key === 'engine:phone-public');
  assert.ok(a, 'an alarm is raised');
  assert.match(a.text, /Funnel/); assert.match(a.text, /8443/);
  st.serve.AllowFunnel = {};
  writeFileSync(process.env.OF_FAKE_TS, JSON.stringify(st));
  await phone.watch(db, t.args);
  assert.equal(db.alarms().find(x => x.key === 'engine:phone-public'), undefined);
  const other = setup({ serve: { ...OTHER } }), db2 = open();
  await phone.watch(db2, other.args);
  assert.equal(db2.alarms().length, 0, 'Funnel on another service raises nothing');
});

test('the routes do the same three things', async () => {
  const t = setup({ serve: OTHER });
  const srv = createApi(open(), { token: 't', configFile: t.file, tailscaleRun: t.args.run }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, h = { authorization: 'Bearer t', 'content-type': 'application/json' };
  const call = (path, method, body) => fetch(base + path, { method, headers: h, ...(body && { body: JSON.stringify(body) }) });
  // The engine listens on a port of its own: the entry the route makes points there.
  const on = await call('/api/phone/on', 'POST', {});
  assert.equal(on.status, 200);
  const made = await on.json();
  assert.equal(made.port, 10000);
  assert.equal(made.restart, true);
  assert.ok(t.serve().Web[`${HOST}:10000`].Handlers['/'].Proxy.endsWith(`:${srv.address().port}`));
  const s = await (await call('/api/phone', 'GET')).json();
  assert.equal(s.open, true); assert.equal(s.address, made.address);
  assert.equal((await call('/api/phone/on', 'POST', { port: 443 })).status, 409, 'a refusal is a 409 with its reason');
  const off = await call('/api/phone/off', 'POST', {});
  assert.equal((await off.json()).closed, true);
  assert.deepEqual(t.serve(), OTHER);
  srv.close();
});

test('phone on writes through the checked editor: a config the schema refuses is left as it was', async () => {
  const t = setup({ serve: {} });
  writeFileSync(t.file, JSON.stringify({ port: 'x' })); // a bad file: the write must not turn it into a saved one
  const before = readFileSync(t.file, 'utf8');
  await assert.rejects(phone.on(t.args), { status: 400 });
  assert.equal(readFileSync(t.file, 'utf8'), before);
});
