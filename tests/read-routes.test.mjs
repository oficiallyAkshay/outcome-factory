import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { FROM_DATABASE, WITH_ENGINE, unplaced, stale, readRoutesOf } from '../src/read-routes.mjs';
import { readFacts, writeFacts } from '../src/engine-facts.mjs';

const listen = async srv => { srv.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); return `http://127.0.0.1:${srv.address().port}`; };

test('every read route of the API is in the list that answers from the database or the list that stays with the engine, each with its reason', async () => {
  const srv = createApi(open(), {});
  assert.deepEqual(unplaced(srv.routes), [], 'a read route in neither group');
  assert.deepEqual(stale(srv.routes), [], 'a listed route the API no longer has');
  assert.equal(FROM_DATABASE.filter(p => Object.hasOwn(WITH_ENGINE, p)).length, 0, 'a route is in one group only');
  for (const [p, why] of Object.entries(WITH_ENGINE)) assert.match(why, /^it \w+/, `${p} names its reason`);
  assert.ok(readRoutesOf(srv.routes).length > 30);
  // The check is real: a made-up route would be reported.
  assert.deepEqual(unplaced([...srv.routes, { method: 'GET', path: '/api/made-up' }]), ['/api/made-up']);
});

test('the engine facts record writes only a change, and a Set is kept as a list', () => {
  const db = open();
  assert.equal(writeFacts(db, { paused: true, layout: { values: new Set(['a']) } }), true);
  assert.equal(writeFacts(db, { paused: true }), false);
  assert.deepEqual(readFacts(db), { paused: true, layout: { values: ['a'] } });
});

// A stream answers with frames and never ends: its first frame is the answer compared.
const answer = async (base, path) => {
  const ac = new AbortController();
  const res = await fetch(`${base}${path}`, { signal: ac.signal });
  if (path.startsWith('/api/stream')) {
    const reader = res.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
    ac.abort();
    return { status: res.status, body: first.replace(/retry:.*\n/g, '') };
  }
  const text = await res.text();
  ac.abort();
  let body = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
};
const noClock = v => JSON.parse(JSON.stringify(v, (k, x) => (k === 'at' || k === 'now' ? undefined : x)));

test('the API opened on the database alone, with no controller, answers each route that reads from the database as the engine does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-reads-'));
  const file = join(dir, 'outcome-factory.json');
  const cfg = { slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] };
  writeFileSync(file, JSON.stringify({ ...cfg, adapters: { agent: {} } }));
  const db = open();
  db.upsertTicket({ id: 'ABC-0', source: 't', job: 'review', repo: 'web-app', title: 'An outcome' });
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'build', repo: 'web-app', intent: 'open', parent: 'ABC-0', outcome: 'ABC-0' });
  db.setHeat({ total: 1, reason: 'hot', machines: ['this Mac'] });
  const meters = { thermal: { state: 'cool' }, machine: { cpu: 0.25 } };
  const updates = { status: async () => ({ version: '0.3.0', latest: '0.3.1', available: true, auto: false }), run: async () => ({}), setAuto: () => false };
  const engine = createApi(db, { ...JSON.parse(JSON.stringify(cfg)), configFile: file, paused: () => true, updates, machine: { read: async () => meters, configure() {}, remote: async () => null },
    agent: { remoteSlots: { slots: 2, repos: ['web-app'], home: false }, setRemote() {}, complete: async () => '' } });
  const alone = createApi(db, {});
  const [a, b] = [await listen(engine), await listen(alone)];
  const sample = { '/api/tickets/:id': '/api/tickets/ABC-1', '/api/tickets/:id/lines/:line/proof': '/api/tickets/ABC-1/lines/1/proof', '/api/tickets/:id/why': '/api/tickets/ABC-1/why', '/api/tickets/:id/proofs': '/api/tickets/ABC-0/proofs', '/api/tickets/:id/ci': '/api/tickets/ABC-1/ci',
    '/api/blobs/:hash': `/api/blobs/${'0'.repeat(64)}`, '/api/questions/:ticket/chat': '/api/questions/ABC-1/chat', '/api/questions/:ticket/:round/page': '/api/questions/ABC-1/1/page', '/api/questions/:ticket/:round/preview': '/api/questions/ABC-1/1/preview',
    '/api/chats/:kind/:id': '/api/chats/question/ABC-1', '/api/runs/:id': '/api/runs/none', '/api/streams/:id/layout': '/api/streams/web/layout', '/api/outcomes/:id/lines': '/api/outcomes/ABC-0/lines', '/api/metrics': '/api/metrics?ticket=ABC-1' };
  try {
    await answer(a, '/api/version'); // the engine writes its record before it answers
    for (const route of FROM_DATABASE) {
      const path = sample[route] ?? route;
      assert.ok(!path.includes(':'), `${route} has a sample`);
      const [x, y] = [await answer(a, path), await answer(b, path)];
      if (route === '/api/meters') await answer(a, '/api/meters'); // the reading the engine took is in the record
      assert.deepEqual(noClock(y), noClock(x), `${route}: the database alone answers as the engine`);
    }
    // The facts really moved: paused, the heat, the other machine's slots and the update state show in the database-alone answers.
    assert.match((await answer(b, '/api/tickets/ABC-1/why')).body.why, /paused/);
    assert.deepEqual((await answer(b, '/api/meters')).body, meters);
    assert.equal((await answer(b, '/api/update')).body.latest, '0.3.1');
    assert.equal((await answer(b, '/api/config/slots')).body.used['production-mac'], 2);
    assert.equal((await answer(b, '/api/lanes')).body.heat.machines[0], 'this Mac');
  } finally { engine.close(); alone.close(); engine.closeAllConnections?.(); alone.closeAllConnections?.(); rmSync(dir, { recursive: true, force: true }); }
});
