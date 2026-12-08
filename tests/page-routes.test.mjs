import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { integrations } from '../src/integrations.mjs';

async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const post = (base, path, b) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const configFile = (cfg = {}) => {
  const f = join(mkdtempSync(join(tmpdir(), 'of-page-')), 'outcome-factory.json');
  writeFileSync(f, JSON.stringify({ slots: 3, ...cfg }));
  return f;
};

test('GET /api/config returns paused, slots and the configured companions', async () => {
  const file = configFile({ paused: true, companions: { logins: 'claude-swap' } });
  const { srv, base } = await serve(open(), { configFile: file });
  try {
    assert.deepEqual(await (await fetch(`${base}/api/config`)).json(),
      { paused: true, slots: 3, companions: { agent: null, logins: 'claude-swap', cleanup: null, resources: null } });
  } finally { srv.close(); }
});
