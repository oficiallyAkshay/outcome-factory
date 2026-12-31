import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMeters } from '../src/meters.mjs';
import { loadConfig } from '../src/config.mjs';
import { validate } from '../src/schema.mjs';
import { cswapUnits } from '../adapters/accounts/cswap.mjs';
import { createApi } from '../src/api.mjs';
import { open } from '../src/db.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'of-meters-'));

// A machine whose processor is 25% busy between two counter reads, with a clock the test moves.
function fake({ config = {}, outputs = {}, load = 3, free = 8e9, guard } = {}) {
  const clock = { t: Date.parse('2026-01-10T12:00:00Z') };
  const calls = [];
  let read = 0;
  const sys = {
    cpus: () => { const k = read++; return [0, 1, 2, 3].map(() => ({ times: { user: 100 + k * 25, nice: 0, sys: 0, idle: 100 + k * 75, irq: 0 } })); },
    loadavg: () => [load, 2, 1], totalmem: () => 16e9, homedir: () => '/nowhere',
  };
  const run = async (cmd, args) => {
    calls.push(cmd);
    if (cmd === 'ps') return ' 80.0 2048 /usr/bin/builder\n 20.0 1024 /opt/x/builder\n 4.0 9000 /Applications/Editor.app/Contents/MacOS/Editor\n';
    const out = outputs[cmd];
    if (typeof out === 'function') return out(args);
    if (out === undefined) throw new Error('secret-key-123 at https://private.example');
    return out;
  };
  const meters = createMeters({ config, guard, sys, run, platform: { freeBytes: async () => free }, statfs: () => ({ blocks: 1000, bavail: 87, bsize: 4096 }), now: () => clock.t, sleep: async () => {}, base: dir() });
  return { meters, calls, clock };
}

test('the config loads with the meters key, and an unknown meter or a source with no command or file is refused', () => {
  const d = dir();
  mkdirSync(join(d, 'runbooks'));
  const file = join(d, 'outcome-factory.json');
  const meters = { thermal: { file: 'verdict', maxAgeSec: 60 }, units: { command: ['cswap', 'list', '--json'], everySec: 120 }, credit: { command: ['credit'] } };
  writeFileSync(file, JSON.stringify({ meters }));
  assert.deepEqual(loadConfig(file).meters, meters);
  for (const bad of [{ disk: { file: 'x' } }, { units: {} }, { units: { file: 'x', command: ['y'] } }, { credit: { command: [] } }, { credit: { command: ['x'], everySec: 1 } }])
    assert.ok(validate('config', { meters: bad }).length, JSON.stringify(bad));
});

test('the machine meters give processor, load, memory, disk, programs and the guard\'s hot or cool, with no source', async () => {
  const { meters } = fake({});
  const m = await meters.read();
  assert.deepEqual([m.host.cores, m.cpu.busy, m.load.one, m.memory.free, m.disk.free / m.disk.total], [4, 25, 3, 8e9, 0.087]);
  assert.deepEqual(m.procs.cpu[0], { name: 'builder', n: 2, pct: 25 });
  assert.equal(m.procs.memory[0].name, 'Editor');
  assert.deepEqual([m.thermal.state, m.thermal.exact, m.thermal.from], ['cool', false, 'engine']);
  assert.ok(!('units' in m) && !('credit' in m));
  assert.equal((await fake({ load: 40 }).meters.read()).thermal.state, 'hot');
  assert.equal((await fake({ load: 3, guard: { maxLoad: 0.5 } }).meters.read()).thermal.state, 'hot');
});

test('a source is read once per period, and no reader means no read', async () => {
  const { meters, calls, clock } = fake({ config: { credit: { command: ['credit'], everySec: 600 } }, outputs: { credit: '{"keys":[{"label":"1","usd":100.5},{"label":"2","usd":0}]}' } });
  assert.deepEqual(calls, []);
  assert.equal((await meters.read()).credit.usd, 100.5);
  for (let i = 0; i < 5; i++) { clock.t += 60_000; await meters.read(); }
  assert.equal(calls.filter(c => c === 'credit').length, 1);
  clock.t += 600_000;
  await meters.read();
  assert.equal(calls.filter(c => c === 'credit').length, 2);
});

test('a failed source says a fixed sentence, never what the command printed; a good value is kept for three periods', async () => {
  let ok = true;
  const { meters, clock } = fake({ config: { credit: { command: ['credit'], everySec: 100 } }, outputs: { credit: () => { if (!ok) throw new Error('secret-key-123'); return '{"usd":5}'; } } });
  await meters.read();
  ok = false;
  clock.t += 101_000;
  await meters.read();
  await new Promise(r => setImmediate(r));
  assert.deepEqual([(await meters.read()).credit.usd, (await meters.read()).credit.stale], [5, true]);
  clock.t += 301_000;
  await meters.read();
  await new Promise(r => setImmediate(r));
  assert.deepEqual((await meters.read()).credit, { error: 'the command failed' });
  const none = await fake({ config: { units: { command: ['missing'] } } }).meters.read();
  assert.ok(!JSON.stringify(none).includes('secret-key'));
});

test('units from cswap count one hundred per login, keep an unread one in the total and leave out one that needs a login', async () => {
  const now = Date.parse('2026-01-10T12:00:00Z');
  const list = { accounts: [
    { number: 1, usageStatus: 'unavailable', email: 'a-noreply@example.com' },
    { number: 2, usageStatus: 'ok', email: 'b-noreply@example.com', organizationName: 'Org', usage: { sevenDay: { pct: 95, resetsAt: '2026-01-12T00:00:00Z' } } },
    { number: 3, usageStatus: 'ok', usage: { sevenDay: { pct: 60, resetsAt: '2026-01-09T00:00:00Z' } } },
    { number: 4, usageStatus: 'relogin_required' },
  ] };
  const u = cswapUnits(list, now);
  assert.deepEqual([u.left, u.total, u.used, u.unread], [105, 300, 95, 100]);
  assert.deepEqual(u.out, [{ label: '4', why: 'needs a login' }]);
  const { meters } = fake({ config: { units: { command: ['cswap'] } }, outputs: { cswap: JSON.stringify(list) } });
  const said = JSON.stringify((await meters.read()).units);
  assert.ok(!said.includes('@') && !said.includes('Org'), said);
});

test('a thermal file gives hot or cool, the engine keeps the time, and an old file is not believed', async () => {
  const d = dir();
  const file = join(d, 'verdict');
  writeFileSync(file, 'cool\n');
  const { meters, clock } = fake({ config: { thermal: { file, maxAgeSec: 60, everySec: 5 } } });
  clock.t = Date.now();
  const first = (await meters.read()).thermal;
  assert.deepEqual([first.state, first.exact, first.from], ['cool', false, 'source']);
  writeFileSync(file, 'hot\n');
  clock.t += 6000;
  await meters.read();
  await new Promise(r => setImmediate(r));
  const next = (await meters.read()).thermal;
  assert.deepEqual([next.state, next.exact, next.since], ['hot', true, clock.t]);
  utimesSync(file, new Date(clock.t - 3600_000), new Date(clock.t - 3600_000));
  clock.t += 20_000;
  await meters.read();
  await new Promise(r => setImmediate(r));
  clock.t += 20_000;
  assert.deepEqual((await meters.read()).thermal, { error: 'the file is old' });
});

test('GET /api/meters answers the readings and needs the token', async () => {
  const machine = { configure() {}, read: async () => ({ cpu: { busy: 7 } }) };
  const srv = createApi(open(), { token: 'test-token', machine }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const url = `http://127.0.0.1:${srv.address().port}/api/meters`;
  assert.equal((await fetch(url)).status, 401);
  assert.deepEqual(await (await fetch(url, { headers: { authorization: 'Bearer test-token' } })).json(), { cpu: { busy: 7 } });
  srv.close();
});

test('the other machine: its source gives cores, load, busy share and memory as `remote`, and nothing else it prints', async () => {
  const out = '{"cores":10,"load":3.25,"busy":41.6,"memory":{"total":16000000000,"free":6000000000},"host":"private-name","note":"secret"}';
  const { meters, calls, clock } = fake({ config: { remote: { command: ['far'] } }, outputs: { far: out } });
  const first = (await meters.read()).remote;
  assert.deepEqual(first, { host: { cores: 10 }, cpu: { busy: 42 }, load: { one: 3.25 }, memory: { total: 16e9, free: 6e9 }, asOf: clock.t });
  clock.t += 5000;
  await meters.read();
  assert.equal(calls.filter(c => c === 'far').length, 1, 'read at most every 15 seconds');
  clock.t += 11_000;
  await meters.read();
  assert.equal(calls.filter(c => c === 'far').length, 2);
  assert.ok(!('remote' in await fake().meters.read()), 'no source, no remote');
  assert.deepEqual((await fake({ config: { remote: { command: ['far'] } }, outputs: { far: '{"cores":10,"load":1,"memory":{"total":1,"free":1}}' } }).meters.read()).remote.cpu, null, 'busy is optional');
  assert.deepEqual((await fake({ config: { remote: { command: ['far'] } }, outputs: { far: '{"load":1}' } }).meters.read()).remote, { error: 'the output has no machine numbers' });
  assert.deepEqual((await fake({ config: { remote: { command: ['gone'] } } }).meters.read()).remote, { error: 'the command failed' });
});

test('a streaming source: one command gives a new reading with each line, stops with no reader, and a dead one says so', async () => {
  const clock = { t: 1_000_000 }, starts = [];
  const run = (cmd, args, o) => (cmd !== 'far' ? Promise.resolve('') : new Promise((ok, no) => { starts.push({ say: o.onStdout }); o.signal.addEventListener('abort', () => no(new Error('aborted'))); }));
  const meters = createMeters({ config: { remote: { command: ['far'], stream: true } }, run, now: () => clock.t, sleep: async () => {}, platform: { freeBytes: async () => 1 } });
  const remote = async () => (await meters.read()).remote, line = load => `{"cores":10,"load":${load},"memory":{"total":2,"free":1}}\n`;
  assert.deepEqual(await remote(), { reading: true });
  starts[0].say(line(1)); assert.equal((await remote()).load.one, 1);
  clock.t += 1000; starts[0].say(line(2).slice(0, 9)); starts[0].say(line(2).slice(9)); // a line may come in pieces
  const next = await remote();
  assert.deepEqual([next.load.one, next.asOf, starts.length], [2, clock.t, 1]);
  clock.t += 12_000; assert.equal((await remote()).stale, true, 'a quiet stream is told as old');
  clock.t += 31_000; starts[0].say(line(3)); await new Promise(r => setImmediate(r)); // nobody asked: stopped
  assert.equal((await remote()).error, 'the command failed');
  assert.equal(starts.length, 2, 'and the next reader starts it again');
});

test('the other machine: its name, disk, hot or cool and longer loads are carried when its source gives them, and a wrong one is left out', async () => {
  const read = async more => (await fake({ config: { remote: { command: ['far'] } }, outputs: { far: JSON.stringify({ cores: 10, load: 1, memory: { total: 2, free: 1 }, ...more }) } }).meters.read()).remote;
  const full = await read({ name: 'Build machine', load5: 2, load15: 3, disk: { total: 100, free: 40, mount: '/private' }, thermal: 'hot' });
  assert.deepEqual([full.name, full.load, full.disk, full.thermal.state], ['Build machine', { one: 1, five: 2, fifteen: 3 }, { total: 100, free: 40 }, 'hot']);
  const wrong = await read({ name: 'a@b', disk: { total: 0, free: 0 }, thermal: 'warm', load5: 'x' });
  for (const k of ['name', 'disk', 'thermal']) assert.ok(!(k in wrong), k);
  assert.deepEqual(wrong.load, { one: 1 });
});

test('the other machine: since when it is hot or cool, exact once a change was seen, whoever reads the meter', async () => {
  let word = 'cool', ok = true;
  const far = () => { if (!ok) throw new Error('down'); return JSON.stringify({ cores: 10, load: 1, memory: { total: 2, free: 1 }, thermal: word }); };
  const { meters, clock } = fake({ config: { remote: { command: ['far'] } }, outputs: { far } });
  const start = clock.t, next = async (ms, read = async () => (await meters.read()).remote) => { clock.t += ms; await read(); await new Promise(r => setImmediate(r)); return (await read()).thermal; };
  assert.deepEqual((await meters.read()).remote.thermal, { state: 'cool', since: start, exact: false }, 'the first look: at least since now');
  assert.deepEqual(await next(16_000, () => meters.remote()), { state: 'cool', since: start, exact: false }, 'the guard of the remote slots keeps the watch too');
  word = 'hot';
  const hot = clock.t + 16_000;
  assert.deepEqual(await next(16_000), { state: 'hot', since: hot, exact: true }, 'a change that was seen');
  assert.deepEqual(await next(16_000), { state: 'hot', since: hot, exact: true });
  ok = false;
  assert.deepEqual(await next(16_000), { state: 'hot', since: hot, exact: true }, 'an old reading keeps its time');
  ok = true;
  const back = clock.t + 200_000;
  assert.deepEqual(await next(200_000), { state: 'hot', since: back, exact: false }, 'after a gap a change may have been missed');
});
