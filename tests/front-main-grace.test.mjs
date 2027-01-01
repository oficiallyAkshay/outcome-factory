// A front process whose engine is gone keeps its port for a short grace (the window's reads get an answer, not a refused connection) and ends
// at once when an engine answers again on the socket; a second front waits for the port instead of failing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, request } from 'node:http';

const MAIN = fileURLToPath(new URL('../src/front-main.mjs', import.meta.url));
const TOKEN = 'grace-token';
const start = (dir, port = 0) => {
  const child = fork(MAIN, [], { execArgv: [], env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST'))), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const bound = new Promise((ok, no) => { child.on('message', m => m.bound ? ok(m.bound) : m.failed && no(new Error(m.failed))); child.once('exit', () => no(new Error('exited'))); });
  bound.catch(() => {});
  child.send({ socket: join(dir, 'e.sock'), token: TOKEN, db: null, web: null, port });
  return { child, bound };
};
const get = port => new Promise(ok => { const r = request({ host: '127.0.0.1', port, path: '/api/version', headers: { authorization: `Bearer ${TOKEN}` } }, a => { a.resume(); ok(a.statusCode); }); r.on('error', () => ok(0)); r.end(); });
const within = (p, ms, fallback) => { let t; return Promise.race([p, new Promise((ok, no) => { t = setTimeout(() => fallback === undefined ? no(new Error('too late')) : ok(fallback), ms); })]).finally(() => clearTimeout(t)); };
const pause = ms => within(new Promise(() => {}), ms, null);
const exited = c => new Promise(ok => c.exitCode !== null ? ok() : c.once('exit', ok));

test('the front answers after its engine is gone and ends when an engine answers again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-grace-'));
  const { child, bound } = start(dir);
  const port = await bound;
  child.disconnect();
  await pause(600);
  assert.ok(child.exitCode === null, 'the front is still up in its grace');
  assert.ok(await get(port) > 0, 'the port answers');
  const engine = createServer((q, s) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end('{"version":"x"}'); });
  await new Promise(ok => engine.listen(join(dir, 'e.sock'), ok));
  await within(exited(child), 4000);
  engine.close(); rmSync(dir, { recursive: true, force: true });
});

test('a new front waits for the port the old one still holds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-grace-'));
  const a = start(dir), port = await a.bound;
  a.child.disconnect();
  const b = start(dir, port);
  const engine = createServer((q, s) => { s.writeHead(200); s.end('{}'); });
  await new Promise(ok => engine.listen(join(dir, 'e.sock'), ok));
  assert.equal(await within(b.bound, 7000, 'late'), port);
  await exited(a.child);
  b.child.kill(); engine.close(); rmSync(dir, { recursive: true, force: true });
});
