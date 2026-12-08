import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}

test('the API answers a known path with the wrong method with 405', async () => {
  const { srv, base } = await serve(open());
  const r = await fetch(`${base}/api/tickets`, { method: 'DELETE' });
  assert.equal(r.status, 405);
  assert.equal((await fetch(`${base}/api/nothing`)).status, 404);
  srv.close();
});

test('the API pages lists with limit and offset and gives the total', async () => {
  const db = open();
  for (let i = 0; i < 5; i++) db.upsertTicket({ id: `T-${i}`, source: 't', rank: 10 - i });
  const { srv, base } = await serve(db);
  const r = await fetch(`${base}/api/tickets?limit=2&offset=1`);
  assert.equal(r.headers.get('x-total-count'), '5');
  assert.deepEqual((await r.json()).map(t => t.id), ['T-1', 'T-2']);
  assert.equal((await fetch(`${base}/api/tickets?limit=-1`)).status, 400);
  for (let i = 0; i < 3; i++) db.startRun({ id: `r${i}`, ticket: 'T-0', job: 'build' });
  const runs = await fetch(`${base}/api/runs?limit=1`);
  assert.equal(runs.headers.get('x-total-count'), '3');
  assert.equal((await runs.json()).length, 1);
  srv.close();
});

test('the API allows a local front end by CORS and refuses other origins', async () => {
  const { srv, base } = await serve(open());
  const pre = await fetch(`${base}/api/events`, { method: 'OPTIONS', headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.match(pre.headers.get('access-control-allow-headers'), /authorization/i);
  const far = await fetch(`${base}/api/tickets`, { headers: { origin: 'https://evil.example' } });
  assert.equal(far.headers.get('access-control-allow-origin'), null);
  srv.close();
  const other = await serve(open(), { cors: ['https://ui.example'] });
  const ok = await fetch(`${other.base}/api/tickets`, { headers: { origin: 'https://ui.example' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://ui.example');
  other.srv.close();
});

test('a write from a foreign origin is refused before its handler runs, with no token set', async () => {
  const db = open();
  const { srv, base } = await serve(db, { token: undefined });
  const evil = { origin: 'https://evil.example', 'content-type': 'text/plain' };
  const ev = JSON.stringify({ key: 'x', source: 't', type: 'ticket.upsert', payload: { id: 'X-1', job: 'build', title: 't' } });
  assert.equal((await fetch(`${base}/api/events`, { method: 'POST', headers: evil, body: ev })).status, 403);
  assert.equal((await fetch(`${base}/api/goals`, { method: 'POST', headers: evil, body: JSON.stringify({ text: 'x' }) })).status, 403);
  assert.equal(db.pendingEvents().length, 0);
  assert.equal((await fetch(`${base}/api/events`, { method: 'POST', headers: { origin: 'http://localhost:5173' }, body: ev })).status, 200);
  assert.equal(db.pendingEvents().length, 1);
  srv.close();
});

test('a note from the UI becomes a note event on the ticket', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  const { srv, base } = await serve(db, { token: 's' });
  const post = (id, body, auth = 'Bearer s') => fetch(`${base}/api/tickets/${id}/notes`, { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(body) });
  assert.equal((await post('A-1', { text: 'hi' }, 'Bearer x')).status, 401);
  assert.equal((await post('A-1', {})).status, 400);
  assert.equal((await post('NO', { text: 'hi' })).status, 404);
  const r = await post('A-1', { text: 'use the blue one' });
  assert.equal(r.status, 201);
  const ev = db.pendingEvents();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, 'note');
  assert.equal(ev[0].ticket, 'A-1');
  assert.equal(ev[0].payload.text, 'use the blue one');
  assert.equal((await r.json()).key, ev[0].key);
  srv.close();
});

test('stats give stage counts, slots per lane, and claim-to-done times', async () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'A', source: 't', stage: 'done' });
  db.upsertTicket({ id: 'B', source: 't', stage: 'done' });
  db.upsertTicket({ id: 'C', source: 't' });
  for (let i = 0; i < 10; i++) { t = i * 1000; db.startRun({ id: `d${i}`, ticket: 'A', job: 'build', lane: 'main' }); t += (i + 1) * 10; db.endRun(`d${i}`, 'done'); }
  db.startRun({ id: 'live', ticket: 'C', job: 'build', lane: 'main' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', max: 2 }, { id: 'audits', max: 1 }], slots: 3 });
  const s = await (await fetch(`${base}/api/stats`)).json();
  assert.deepEqual(s.stages, { done: 2, new: 1 });
  assert.deepEqual(s.lanes, [{ id: 'main', used: 1, max: 2 }, { id: 'audits', used: 0, max: 1 }]);
  assert.deepEqual(s.slots, { used: 1, total: 3 });
  assert.deepEqual(s.claim_to_done.last5.ms, [100, 90, 80, 70, 60]);
  assert.equal(s.claim_to_done.last5.avg_ms, 80);
  assert.equal(s.claim_to_done.prev5.avg_ms, 30);
  srv.close();
});

test('the stream sends ticket, run and step changes as server-sent events', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'OLD', source: 't' });
  const { srv, base } = await serve(db, { streamEvery: 20 });
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/event-stream/);
  const reader = r.body.getReader();
  const seen = [];
  let buf = '';
  const want = ['ticket', 'run', 'step'];
  setTimeout(() => {
    db.upsertTicket({ id: 'NEW', source: 't' });
    db.startRun({ id: 'r1', ticket: 'NEW', job: 'build' });
    db.setStep('r1', 's1', 'running');
  }, 50);
  while (!want.every(k => seen.some(e => e.event === k))) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const parts = buf.split('\n\n'); buf = parts.pop();
    for (const p of parts) {
      const ev = /^event: (.+)$/m.exec(p)?.[1];
      const data = /^data: (.+)$/m.exec(p)?.[1];
      if (ev) seen.push({ event: ev, data: JSON.parse(data) });
    }
  }
  ac.abort();
  assert.ok(!seen.some(e => e.event === 'ticket' && e.data.id === 'OLD'), 'old rows are not replayed');
  assert.equal(seen.find(e => e.event === 'ticket').data.id, 'NEW');
  assert.equal(seen.find(e => e.event === 'run').data.id, 'r1');
  assert.equal(seen.find(e => e.event === 'step').data.id, 's1');
  await new Promise(r => srv.close(r));
});

test('docs/openapi.json describes exactly the routes the API serves', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  assert.equal(spec.openapi, '3.1.0');
  const documented = Object.entries(spec.paths).flatMap(([p, ops]) =>
    Object.keys(ops).filter(m => ['get', 'post', 'put', 'patch', 'delete'].includes(m)).map(m => `${m.toUpperCase()} ${p}`)).sort();
  const served = createApi(open()).routes.map(r => `${r.method} ${r.path.replace(/:(\w+)/g, '{$1}')}`).sort();
  assert.deepEqual(documented, served);
});
