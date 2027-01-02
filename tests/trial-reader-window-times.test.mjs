// The reader trial's copy takes the front process's window-time reports: the route never answers 409, so the trial's own logs stay clear of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { serveCopy } from '../src/trial-reader.mjs';

const post = (socketPath, path, body) => new Promise((ok, no) => {
  const data = Buffer.from(JSON.stringify(body));
  const req = request({ socketPath, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: 'Bearer trial' } }, res => { res.resume(); res.on('end', () => ok(res.statusCode)); });
  req.on('error', no); req.end(data);
});

test('the trial copy answers a window-times report with 200, not 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wt-'));
  const file = join(dir, 'work.db');
  open(file, { log: () => {} }).close();
  const s = await serveCopy(file, [{ id: 'main', catchAll: true, slots: 1 }]);
  try {
    assert.equal(await post(s.sock, '/api/window-times', { rows: [{ at: Date.now(), kind: 'read', ms: 5, ok: true, what: 'tickets' }] }), 200);
  } finally { await s.close(); rmSync(dir, { recursive: true, force: true }); }
});
