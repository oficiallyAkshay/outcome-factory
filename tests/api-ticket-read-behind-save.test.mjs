// A read of one ticket that names a save (x-saved, sent by the front) is refused with 503 while this database view is behind that save, so the
// front asks the engine and the window never reads a ticket under the change number of its own save.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('a ticket read behind the named save is refused, and one that has seen it is answered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-behind-')), db = open(join(dir, 'board.db')), api = createApi(db, { token: 't' });
  const srv = createServer((q, s) => api.emit('request', q, s));
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  try {
    db.upsertTicket({ id: 'T-1', source: 't' });
    const change = Number(db.meta('change')), get = saved => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/T-1`, { headers: { authorization: 'Bearer t', ...(saved !== undefined && { 'x-saved': String(saved) }) } });
    assert.equal((await get()).status, 200);
    assert.equal((await get(change)).status, 200);
    assert.equal((await get(change + 5)).status, 503);
  } finally { srv.close(); api.close(); srv.closeAllConnections?.(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});
