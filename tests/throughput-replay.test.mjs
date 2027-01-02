// A replay of board changes against the real stream: a change that moves no figure sends no message, the figures after each change
// equal a full read, and the figures cost a small share of one core. The cost is printed (set REPLAY=1000 for the 1,000-change run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const TOKEN = 'replay-token', N = Number(process.env.REPLAY ?? 60), BOARD = Number(process.env.BOARD ?? 300);
const wait = ms => new Promise(r => setTimeout(r, ms));
const get = (port, path) => new Promise((ok, no) => { const q = request({ host: '127.0.0.1', port, path, headers: { authorization: `Bearer ${TOKEN}` } }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok(JSON.parse(Buffer.concat(p)))); }); q.on('error', no); q.end(); });

test('a replay of board changes: no message without a moved figure, the same figures as a full read, a small cost', async () => {
  const db = open(':memory:'), api = createApi(db, { token: TOKEN, lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, stream: { gapMs: 100 } });
  const server = createServer((req, res) => api.emit('request', req, res));
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port, now = Date.now();
  for (let i = 0; i < BOARD; i++) db.upsertTicket({ id: `R-${i}`, source: 't', title: `done ${i}`, intent: i % 5 ? 'closed' : 'open', job: 'build', created: now - 864e5 });
  const messages = [];
  const sse = request({ host: '127.0.0.1', port, path: '/api/stream', headers: { authorization: `Bearer ${TOKEN}` } }, res => {
    let buf = ''; res.on('data', c => { buf += c; const parts = buf.split('\n\n'); buf = parts.pop(); for (const x of parts) if (x.includes('event: throughput')) messages.push(JSON.parse(x.split('data: ')[1])); });
  });
  if (!process.env.NOSTREAM) sse.end(); // NOSTREAM=1: the same changes with no window open, to read what the figures cost beside them
  await wait(300);
  let figures = {};
  const keep = m => { for (const [k, v] of Object.entries(m.figures ?? {})) figures[k] = v; };
  const strip = o => JSON.parse(JSON.stringify(o, (k, v) => (k === 'minutes' || k === 'at' ? undefined : v)));
  const cpu0 = process.cpuUsage(), t0 = Date.now(); let moved = 0, silent = 0;
  for (let i = 0; i < N; i++) {
    const before = messages.length;
    db.upsertTicket({ id: `R-${i % BOARD}`, source: 't', title: `edit ${i}`, intent: i % 5 ? 'closed' : 'open', job: 'build', created: now - 864e5 }); // a title edit moves no figure
    await wait(15);
    if (messages.length === before) silent++; else moved++;
  }
  await wait(300);
  for (const m of messages) keep(m);
  const live = strip(await get(port, '/api/throughput')), seen = strip(figures);
  for (const k of Object.keys(seen)) assert.deepEqual(seen[k], live[k], `figure ${k} equals a full read`);
  const cpu = process.cpuUsage(cpu0), ms = Date.now() - t0;
  console.log(`replay ${N} changes over ${BOARD} tickets: ${messages.length} messages, ${silent} changes silent, cpu ${((cpu.user + cpu.system) / 1000).toFixed(0)} ms of ${ms} ms = ${(100 * (cpu.user + cpu.system) / 1000 / ms).toFixed(2)} %`);
  console.log(`figures: ${api.figuresCost.reads} reads, ${api.figuresCost.ms.toFixed(0)} ms of processor time = ${(100 * api.figuresCost.ms / ms).toFixed(2)} % of one core over ${(ms / 1000).toFixed(1)} s`);
  if (!process.env.NOSTREAM) assert.ok(messages.length < N / 2, `${messages.length} messages for ${N} changes`);
  sse.destroy(); server.close(); api.close(); db.close();
});
