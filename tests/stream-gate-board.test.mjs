// A change of the gate (the guard reason, the capacity wait) moves the reason of every waiting row with no change to a
// row. With the `changes` memory change off, the stream carries no row, so it must send `board`: a window that holds the board from the
// stream (and the reader's sample) would keep the old reasons until some other change came.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function watch(db, changes) {
  const srv = createApi(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, stream: { catchupMs: 30 }, ...(changes ? { changes } : {}) }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`, ac = new AbortController(), events = [];
  const reader = (await fetch(`${base}/api/stream`, { signal: ac.signal })).body.getReader();
  let buf = '';
  const pump = (async () => { try { for (;;) { const { value, done } = await reader.read(); if (done) return; buf += new TextDecoder().decode(value); const parts = buf.split('\n\n'); buf = parts.pop(); for (const p of parts) { const e = /^event: (.+)$/m.exec(p)?.[1]; if (e) events.push(e); } } } catch { /* aborted */ } })();
  return { base, events, close: async () => { ac.abort(); await pump; await new Promise(r => srv.close(r)); } };
}
const rows = async base => (await fetch(`${base}/api/tickets?limit=1000`)).json();

for (const [name, change] of [['the guard reason', db => db.setGuardReason('held for a test')], ['the capacity wait', db => db.setCapacityUntil(Date.now() + 60_000)]]) {
  test(`stream: ${name} moves the reasons of waiting rows, and the stream sends board when the changes mode is off`, async () => {
    const db = open(':memory:', { log: () => {} });
    db.upsertTicket(T('W-1'));
    const w = await watch(db);
    try {
      await sleep(150);
      const before = (await rows(w.base)).find(r => r.id === 'W-1').explain;
      w.events.length = 0;
      change(db);
      await sleep(300);
      const after = (await rows(w.base)).find(r => r.id === 'W-1').explain;
      assert.notEqual(after, before, 'the reason of the waiting row moved');
      assert.ok(w.events.includes('board') || w.events.includes('reset'), `the stream sent ${JSON.stringify(w.events)} and no board`);
    } finally { await w.close(); db.close(); }
  });
}
