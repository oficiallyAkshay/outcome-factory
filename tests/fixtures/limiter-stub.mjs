// A stand-in for the engine's limiter, answered at once from a process of its own: the guards run under spawnSync and execFileSync,
// which block the process of the test. Every write takes its turn here (adapters/agent/write-turn.mjs, agentLimit).
import { spawn } from 'node:child_process';

const CODE = `const h = require('node:http'); const s = h.createServer((q, r) => { q.resume(); q.on('end', () => { r.setHeader('content-type', 'application/json'); r.end(q.url.endsWith('/turn') ? '{"go":true}' : '{"ok":true}'); }); }); s.listen(0, '127.0.0.1', () => console.log(s.address().port));`;

// Returns { env, stop }: the two variables a session gets from the engine, and the end of the stand-in.
export async function startLimiter() {
  const child = spawn(process.execPath, ['-e', CODE], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise(r => child.stdout.once('data', d => r(String(d).trim())));
  child.stdout.destroy(); child.unref();
  return { env: { OF_LIMITER_URL: `http://127.0.0.1:${port}`, OF_LIMITER_TOKEN: 'test-token' }, stop: () => child.kill() };
}
