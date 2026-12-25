import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliAgent } from '../adapters/agent/cli.mjs';
import { browserVars } from '../adapters/agent/browser-turn.mjs';

// The CHROME of a run is a launcher that waits for one of a few places on the machine (adapters/agent/browser-turn.mjs). Every
// browser here is a small sh script: no real browser starts.
const root = mkdtempSync(join(tmpdir(), "of-turn it's-"));
const until = async (what, ok, ms = 60_000) => { const end = Date.now() + ms; while (!ok()) { assert.ok(Date.now() < end, `timed out: ${what}`); await new Promise(r => setTimeout(r, 50)); } };
const script = (name, body) => { const f = join(root, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); return f; };
const start = (file, args = [], opts = {}) => {
  const c = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
  const r = { c, pid: c.pid, out: '', err: '' };
  c.stdout?.on('data', d => { r.out += d; }); c.stderr?.on('data', d => { r.err += d; });
  r.done = new Promise((res, rej) => { c.on('error', rej); c.on('close', (code, signal) => res({ code, signal })); });
  return r;
};
const turnFor = async (real, opts = {}) => {
  const { browserTurn } = await import('../adapters/agent/browser-turn.mjs');
  const base = mkdtempSync(join(root, 'm-'));
  const dir = join(base, 'places');
  return { dir, file: browserTurn(real, { folder: join(base, 'bin'), dir, ...opts }) };
};

test('a run\'s CHROME holds 14 starts together to 3 at once, and each keeps its process, arguments and exit code', async () => {
  const log = join(root, 'log');
  // The browser logs its start and its end; the most that were open at once is counted from the log.
  const fake = script('fake browser', `echo "+ $$" >> '${log.replace(/'/g, `'\\''`)}'; sleep 1; echo "- $$" >> '${log.replace(/'/g, `'\\''`)}'; echo "$$|$1|$2"; exit "$3"`);
  const keep = process.env.OF_RUN_TMP_ROOT;
  process.env.OF_RUN_TMP_ROOT = mkdtempSync(join(root, 'tmp-'));
  try {
    const show = 'console.log("RESULT: " + JSON.stringify({status:"done",result:process.env.CHROME}))';
    const chrome = (await cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', show], environment: { CHROME: fake } }, { scratch: join(root, 'scratch') }).run({ index: 'i.md', ticket: { id: 'T-1', title: 't', body: '' }, outputs: {} })).result;
    const all = Array.from({ length: 14 }, (_, i) => start(chrome, ['--a b', '*', String(i)]));
    const ends = await Promise.all(all.map(x => x.done));
    let open = 0, most = 0;
    for (const l of readFileSync(log, 'utf8').trim().split('\n')) { open += l[0] === '+' ? 1 : -1; most = Math.max(most, open); }
    assert.ok(most <= 3, `${most} browsers ran at once`);
    assert.equal(most, 3, 'the places are used');
    assert.equal(open, 0);
    ends.forEach((e, i) => { assert.equal(e.code, i); assert.equal(all[i].out, `${all[i].pid}|--a b|*\n`); assert.equal(all[i].err, ''); });
    assert.notEqual(chrome, fake);
  } finally { keep === undefined ? delete process.env.OF_RUN_TMP_ROOT : (process.env.OF_RUN_TMP_ROOT = keep); }
});

test('the browser that Puppeteer reads takes a turn too, from the same places', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-browser-vars-'));
  try {
    const got = browserVars({ CHROME: '/b/chrome', PUPPETEER_EXECUTABLE_PATH: '/b/chrome', OTHER: 'x' }, root);
    assert.equal(got.CHROME.startsWith(root), true);
    assert.equal(got.PUPPETEER_EXECUTABLE_PATH, got.CHROME, 'one browser, one launcher, one count');
    assert.equal(got.OTHER, 'x');
    assert.equal('CHROME' in browserVars({ PUPPETEER_EXECUTABLE_PATH: '/b/chrome' }, root), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('with no CHROME in the settings a run gets none', async () => {
  const show = 'console.log("RESULT: " + JSON.stringify({status:"done",result:String(process.env.CHROME)}))';
  const out = await cliAgent({ preset: 'codex', cmd: process.execPath, args: ['-e', show], environment: { OTHER: '1' } }, { scratch: join(root, 'scratch') }).run({ index: 'i.md', ticket: { id: 'T-1', title: 't', body: '' }, outputs: {} });
  assert.equal(out.result, 'undefined');
});

test('starts at the same moment never share one place, also when a killed holder left it', async () => {
  const lock = join(root, 'only');
  // mkdir fails when another browser is open: exit 9 is a shared place.
  const fake = script('alone', `mkdir "$1" || exit 9; sleep 0.05; rmdir "$1"`);
  const { file, dir } = await turnFor(fake, { places: 1 });
  mkdirSync(dir, { recursive: true });
  symlinkSync('999999999 long ago', join(dir, '1.1'));
  const ends = await Promise.all(Array.from({ length: 8 }, () => start(file, [lock]).done));
  assert.deepEqual(ends.map(e => e.code), Array(8).fill(0));
  assert.ok(readdirSync(dir).length <= 4, 'old turns are removed');
});

test('a holder ended by kill -9 frees its place, and a later process with its id does not hold it', async () => {
  const fake = script('stays', 'echo up; exec sleep 60');
  const { file, dir } = await turnFor(fake, { places: 1 });
  const first = start(file);
  await until('the first is up', () => first.out);
  const second = start(file);
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(second.out, '', 'the second waits');
  first.c.kill('SIGKILL');
  assert.equal((await first.done).signal, 'SIGKILL');
  await until('the second is up', () => second.out);
  second.c.kill('SIGTERM');
  assert.equal((await second.done).signal, 'SIGTERM', 'a signal reaches the browser itself');
  // This test's own process is alive, with another start time than the place says.
  symlinkSync(`${process.pid} another time`, join(dir, '1.9'));
  const third = start(file);
  await until('the third is up', () => third.out);
  assert.equal(readlinkSync(join(dir, '1.10')).split(' ')[0], String(third.pid));
  third.c.kill('SIGKILL'); await third.done;
});

test('stdin and the debugging pipe (fd 3 and 4) reach the browser', async () => {
  const fake = script('pipes', 'read a; read b <&3; echo "$b" >&4; echo "$a"; echo oops >&2');
  const { file } = await turnFor(fake);
  const x = start(file, ['--remote-debugging-pipe'], { stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  let four = ''; x.c.stdio[4].on('data', d => { four += d; });
  x.c.stdio[3].write('ask\n'); x.c.stdin.write('in\n');
  assert.equal((await x.done).code, 0);
  assert.deepEqual([x.out, four, x.err], ['in\n', 'ask\n', 'oops\n']);
});

test('a start that waits too long goes on without a place and says so', async () => {
  const fake = script('late', 'echo up; [ -z "$1" ] || exec sleep 60');
  const { file } = await turnFor(fake, { places: 1, wait: 2 });
  const holder = start(file, ['hold']);
  await until('the holder is up', () => holder.out);
  const late = start(file);
  assert.equal((await late.done).code, 0);
  assert.equal(late.out, 'up\n');
  assert.match(late.err, /no free place in 2 seconds/);
  assert.equal(holder.c.exitCode, null, 'the holder still runs');
  holder.c.kill('SIGKILL'); await holder.done;
});

test('places that cannot be used never stop a browser', async () => {
  const blocked = join(root, 'a-file'); writeFileSync(blocked, '');
  const { file } = await turnFor(script('any', 'echo up'), { dir: join(blocked, 'places') });
  const x = start(file);
  assert.equal((await x.done).code, 0);
  assert.equal(x.out, 'up\n');
  assert.match(x.err, /cannot be used/);
  assert.ok(existsSync(file));
  // The folder looks writable and no link can be made in it, as on a full disk: the browser starts at once, not after the wait.
  const bin = join(root, 'no-link'); mkdirSync(bin);
  writeFileSync(join(bin, 'ln'), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, 'ln'), 0o755);
  const full = await turnFor(script('any too', 'echo up'), { wait: 5 });
  const y = start(full.file, [], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
  assert.equal((await y.done).code, 0);
  assert.equal(y.out, 'up\n');
  assert.match(y.err, /cannot be used/);
});
