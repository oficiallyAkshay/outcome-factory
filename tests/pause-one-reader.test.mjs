import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const cfg = { slots: 2, lanes: [{ id: 'rest', catchAll: true, slots: 2 }] };
async function setup(opts = {}) {
  const file = join(mkdtempSync(join(tmpdir(), 'of-pause-')), 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(cfg));
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 't', job: 'build', intent: 'open' });
  const srv = createApi(db, { ...cfg, configFile: file, ...opts }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, base, file, db };
}
const post = (base, body) => fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const why = async base => (await (await fetch(`${base}/api/tickets/P-1/why`)).json()).why;

test('the pause button reaches the controller at once, even when the full config reload would fail', async () => {
  const seen = [];
  let held = false; // the controller's pause
  const { srv, base } = await setup({ paused: () => held, onSettings: s => { held = s.paused; seen.push(s.paused); } });
  try {
    assert.equal((await post(base, { paused: true })).status, 200);
    assert.deepEqual(seen, [true], 'the controller is told by the route, not only by a reload');
    assert.match(await why(base), /paused/);
    assert.equal((await post(base, { paused: false })).status, 200);
    assert.deepEqual(seen, [true, false]);
    assert.doesNotMatch(await why(base), /paused/);
  } finally { srv.close(); }
});

test('the API takes the pause and the guard from the controller, not from a file the watcher has not accepted', async () => {
  let held = false;
  const { srv, base, file, db } = await setup({ paused: () => held });
  try {
    writeFileSync(file, JSON.stringify({ ...cfg, paused: true })); // an edit the engine has not loaded
    assert.deepEqual((await (await fetch(`${base}/api/next`)).json()).map(x => x.ticket), ['P-1']);
    writeFileSync(file, '{ "slots": '); // half written
    assert.equal((await fetch(`${base}/api/tickets`)).status, 200);
    assert.equal((await fetch(`${base}/api/tickets/P-1/why`)).status, 200);
    held = true; // a reload the controller accepted
    assert.deepEqual(await (await fetch(`${base}/api/next`)).json(), []);
    held = false;
    db.meta('guard_reason', 'busy: load 9');
    assert.deepEqual(await (await fetch(`${base}/api/next`)).json(), [], 'a busy machine starts nothing, and the API says so');
    assert.match(await why(base), /busy/);
  } finally { srv.close(); }
});
