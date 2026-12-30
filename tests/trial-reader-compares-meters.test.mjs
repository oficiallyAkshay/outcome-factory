import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROUTES } from '../src/trial-reader.mjs';

test('the reader replay compares every route of the window, the meters included', () => {
  for (const r of ['/api/tickets', '/api/questions', '/api/runs', '/api/stats', '/api/meters', '/api/cells']) assert.ok(ROUTES.includes(r), r);
});

test('the replay holds the machine readings still, so two reads of the meters route agree', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { serveCopy } = await import('../src/trial-reader.mjs');
  const { request } = await import('node:http');
  const dir = mkdtempSync(join(tmpdir(), 'trial-meters-'));
  const s = await serveCopy(join(dir, 'b.db'), [{ id: 'main', catchAll: true, slots: 1 }]);
  const read = () => new Promise((ok, no) => request({ socketPath: s.sock, path: '/api/meters', headers: { host: '127.0.0.1', authorization: 'Bearer trial' } }, r => { let t = ''; r.on('data', c => { t += c; }); r.on('end', () => ok(JSON.parse(t))); }).on('error', no).end());
  try {
    const a = await read(); await new Promise(r => setTimeout(r, 300)); const b = await read();
    assert.deepEqual(a, b); assert.equal(a.machine?.cpu?.busy ?? a.cpu?.busy ?? 0, 0);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});
