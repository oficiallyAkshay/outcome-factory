// The demo workspace (scripts/demo.mjs): one command makes a made-up board in a clean folder and serves it, the engine
// starts no work on it while it runs, and its seed text holds nothing the leak scan refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { KEY_SHAPES } from '../src/screen.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = join(root, 'scripts/demo.mjs');
const freePort = () => new Promise(ok => { const s = createServer().listen(0, () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const STAGES = { 'G-1': 'done', 'G-1-1': 'done', 'G-1-2': 'done', 'G-1-3': 'done', 'G-2-1': 'done', 'G-2-2': 'running', 'G-2-3': 'waiting',
  'G-3-1': 'done', 'G-3-2': 'done', 'G-3-3': 'running', 'G-4': 'waiting' };

test('one command serves the demo board from a clean folder, and the engine starts no work on it', { timeout: 60_000 }, async () => {
  const dir = join(mkdtempSync(join(tmpdir(), 'of-demo-test-')), 'demo');
  const port = await freePort();
  const child = spawn(process.execPath, ['--no-warnings', script, dir, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const ended = new Promise(ok => child.once('exit', ok));
  const get = async path => (await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: 'Bearer demo' } })).json();
  try {
    for (let i = 0; !/api on /.test(out); i++) {
      assert.ok(i < 300, `the engine did not start:\n${out}`);
      await new Promise(ok => setTimeout(ok, 100));
    }
    const runs = async () => get('/api/runs');
    const first = (await runs()).map(r => `${r.id} ${r.state}`).sort();
    // Ticks run at boot and on every write; a few seconds is several of them.
    await new Promise(ok => setTimeout(ok, 4000));
    const list = await get('/api/tickets');
    for (const [id, stage] of Object.entries(STAGES)) assert.equal(list.find(t => t.id === id)?.stage, stage, `${id}\n${out}`);
    assert.deepEqual((await runs()).map(r => `${r.id} ${r.state}`).sort(), first, `no run started, ended or moved\n${out}`);
    assert.equal(first.length, 13);
    assert.deepEqual((await get('/api/questions?state=open')).map(q => q.ticket).sort(), ['G-2-3', 'G-4'], 'the two seeded questions are open');
  } finally {
    child.kill('SIGTERM');
    await ended;
  }
});

test('the demo seed holds no address or key shape the leak scan refuses', () => {
  const text = readFileSync(script, 'utf8');
  for (const p of [/[\w.+-]+@[\w-]+\.[\w.]+/, ...KEY_SHAPES]) assert.doesNotMatch(text, p);
});
