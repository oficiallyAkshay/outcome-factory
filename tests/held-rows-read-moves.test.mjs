// A full read that is the first to see a clock time fall due works out the moved rows, and the stream sends them at once: a window
// (and the reader's held board) must not stay different from that read until the next catch-up, 10 seconds later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });

test('held-rows: rows a read found moved by the clock reach a window before the next catch-up', async () => {
  let t = 1_000_000;
  const db = open(':memory:', { now: () => t, log: () => {} });
  db.upsertTicket(T('G-1', { job: 'review', body: 'Goal.\n\n## Done when\n\n- one thing' }));
  db.readLines('G-1', ['one thing']);
  db.upsertTicket(T('A-1', { parent: 'G-1', outcome: 'G-1', line: 1 }));
  db.upsertTicket(T('A-2', { parent: 'G-1', outcome: 'G-1', line: 1, blockers: ['A-1'] }));
  const srv = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, stream: { catchupMs: 600_000 }, changes: { on: () => true } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, full = async () => (await fetch(`${base}/api/tickets?limit=1000`)).json();
  const held = new Map((await full()).map(r => [r.id, r]));
  const ac = new AbortController(), reader = (await fetch(`${base}/api/stream`, { signal: ac.signal })).body.getReader();
  let buf = '';
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buf += new TextDecoder().decode(value);
        const parts = buf.split('\n\n'); buf = parts.pop();
        for (const p of parts) if (/^event: ticket$/m.test(p)) { const d = JSON.parse(/^data: (.+)$/m.exec(p)[1]); held.set(d.id, d); }
      }
    } catch { /* aborted */ }
  })();
  try {
    await new Promise(r => setTimeout(r, 100));
    db.setCapacityUntil(t + 60_000);
    await full();
    await new Promise(r => setTimeout(r, 300));
    t += 61_000; // the wait ended: no write, so no change number moves; the rows move only when a read works them out again
    const real = Date.now; let skew = 0; Date.now = () => real() + skew; skew = 31_000; // past the memo's life, so the next read builds the list again
    try {
      const want = await full();
      await new Promise(r => setTimeout(r, 400));
      const wrong = want.filter(r => JSON.stringify(r) !== JSON.stringify(held.get(r.id))).map(r => r.id);
      assert.deepEqual(wrong, [], 'every row the read worked out again has been sent to the window');
    } finally { Date.now = real; }
  } finally { ac.abort(); await new Promise(r => srv.close(r)); }
});
