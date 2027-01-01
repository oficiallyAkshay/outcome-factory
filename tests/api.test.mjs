import { test } from 'node:test';
import { local } from '../adapters/tracker/local.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { StatementSync } from 'node:sqlite';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';
import { loadConfig } from '../src/config.mjs';
import { createController } from '../src/controller.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// The controller reads the events the doors wrote and applies them; paused, it reads nothing but these commands and starts no run.
const apply = async (db, adapters) => { const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, paused: true, ...(adapters && { adapters }) }); await c.tick(); await c.settle(); };

async function serve(db, opts = {}) {
  const srv = createApi(db, opts).listen(0, '127.0.0.1'); // the address the test calls: a wildcard bind can share its port number with another test file's server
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
  for (let i = 0; i < 3; i++) db.startRun({ id: `r${i}`, ticket: `T-${i}`, job: 'build' }); // one open run per ticket
  const runs = await fetch(`${base}/api/runs?limit=1`);
  assert.equal(runs.headers.get('x-total-count'), '3');
  assert.equal((await runs.json()).length, 1);
  srv.close();
});

test('the first page of GET /api/runs holds a running run before 300 newer ended ones, and paging gives each run once', async () => {
  const db = open();
  for (let i = 0; i < 2; i++) db.upsertTicket({ id: `R-${i}`, source: 't', rank: 1 });
  db.startRun({ id: 'old-running', ticket: 'R-0', job: 'build' });
  const ins = db.raw.prepare(`INSERT INTO runs (id,ticket,job,state,started,ended) VALUES (?,?,?,?,?,?)`);
  const t0 = Date.now() + 10000;
  for (let i = 0; i < 300; i++) ins.run(`ended-${i}`, 'R-1', 'build', 'done', t0 + i, t0 + i);
  const { srv, base } = await serve(db);
  try {
    const first = await (await fetch(`${base}/api/runs?limit=200`)).json();
    assert.equal(first.length, 200);
    assert.equal(first[0].id, 'old-running');
    const seen = [];
    for (let offset = 0; offset < 400; offset += 50) seen.push(...(await (await fetch(`${base}/api/runs?limit=50&offset=${offset}`)).json()).map(r => r.id));
    assert.equal(seen.length, 301);
    assert.equal(new Set(seen).size, 301);
  } finally { srv.close(); }
});

test('the API allows a front end listed in cors, not any local port, and refuses other origins', async () => {
  const { srv, base } = await serve(open(), { cors: ['http://localhost:5173'] });
  assert.equal((await fetch(`${base}/api/tickets`, { headers: { origin: 'http://localhost:3000' } })).headers.get('access-control-allow-origin'), null);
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
  assert.equal((await fetch(`${base}/api/events`, { method: 'POST', headers: { origin: base }, body: ev })).status, 201);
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

test('the dashboard counts slots like the planner: a run that only re-checks its wait holds none', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'W', source: 't', intent: 'open' });
  db.upsertTicket({ id: 'C', source: 't' });
  db.startRun({ id: 'w#1', ticket: 'W', job: 'build', lane: 'main' });
  db.setStep('w#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } });
  db.startRun({ id: 'c#1', ticket: 'C', job: 'build', lane: 'main' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }] });
  try {
    const s = await (await fetch(`${base}/api/stats`)).json();
    assert.deepEqual(s.slots, { used: 1, total: 2, burst: { used: 0, total: 0 } });
    assert.deepEqual(s.lanes, [{ id: 'main', name: 'Main', used: 1, slots: 2 }]);
    assert.equal((await (await fetch(`${base}/api/lanes`)).json()).lanes[0].used, 1);
  } finally { srv.close(); }
});

test('stats give stage counts, slots per lane, and claim-to-done times', async () => {
  let t = 0;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'A', source: 't' });
  db.upsertTicket({ id: 'B', source: 't', intent: 'closed' });
  db.upsertTicket({ id: 'C', source: 't' });
  for (let i = 0; i < 10; i++) { t = i * 1000; db.startRun({ id: `d${i}`, ticket: 'A', job: 'build', lane: 'main' }); t += (i + 1) * 10; db.moveRun(`d${i}`, ['running','waiting'], 'done'); }
  db.upsertTicket({ id: 'A', source: 't', intent: 'closed' });
  db.startRun({ id: 'live', ticket: 'C', job: 'build', lane: 'main' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], pools: [{ id: 'audits', jobs: ['audit'], slots: 1 }] });
  const s = await (await fetch(`${base}/api/stats`)).json();
  assert.deepEqual(s.stages, { done: 2, running: 1 }); // C has a live run, so it is running
  assert.deepEqual(s.lanes, [{ id: 'main', name: 'Main', used: 1, slots: 2 }, { id: 'audits', used: 0, slots: 1 }]);
  assert.deepEqual(s.slots, { used: 1, total: 3, burst: { used: 0, total: 0 } }); // no burst block: Railway has no slots
  assert.deepEqual(s.claim_to_done.last5.ms, [100, 90, 80, 70, 60]);
  assert.equal(s.claim_to_done.last5.avg_ms, 80);
  assert.equal(s.claim_to_done.prev5.avg_ms, 30);
  srv.close();
});

test('stats carry the engine-wide alarms a person must act on, such as a lost Claude login', async () => {
  const db = open(':memory:');
  db.alarm({ key: 'engine:claude-login', text: 'Claude is not signed in.' });
  db.alarm({ key: 'stuck:X', ticket: 'X', text: 'X is stuck' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }] });
  try {
    const s = await (await fetch(`${base}/api/stats`)).json();
    assert.deepEqual(s.alarms, [{ key: 'engine:claude-login', text: 'Claude is not signed in.', todo: 'Sign in to Claude again: run outcome-factory claude login.' }]);
  } finally { srv.close(); }
});

test('stats list an owner alarm that is not keyed engine: with its todo, and no fix alarm', async () => {
  const db = open(':memory:');
  db.alarm({ key: 'capacity', text: 'Every account is spent.' });
  db.alarm({ key: 'stuck:X', ticket: 'X', text: 'X is stuck' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }] });
  try {
    const s = await (await fetch(`${base}/api/stats`)).json();
    assert.deepEqual(s.alarms, [{ key: 'capacity', text: 'Every account is spent.', todo: 'Add an account or credit, or wait: new runs start again at the time the alarm names.' }]);
  } finally { srv.close(); }
});

test('the stream sends ticket, run and step changes as server-sent events', async () => {
  let t = 1000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'OLD', source: 't' });
  const { srv, base } = await serve(db);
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

// Read the stream until `done(text)` is true; returns the text read.
async function readStream(base, headers, done, { act, opts } = {}) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal, headers });
  const reader = r.body.getReader();
  if (act) setTimeout(act, 50);
  let text = '';
  while (!done(text)) {
    const { value, done: end } = await reader.read();
    if (end) break;
    text += new TextDecoder().decode(value);
  }
  ac.abort();
  return text;
}

test('the stream resumes: the event id is the change number; a stale Last-Event-ID replays what it missed and only a number from another database gets a reset', async () => {
  const db = open();
  db.upsertTicket({ id: 'A', source: 't' });
  const { srv, base } = await serve(db);
  const cur = Number(db.raw.prepare("SELECT value FROM meta WHERE key='change'").get().value);
  // a client that is exactly current gets no reset; its next event carries the new change number as its id
  const live = await readStream(base, { 'last-event-id': String(cur) }, t => t.includes('event: ticket'), { act: () => db.upsertTicket({ id: 'B', source: 't' }) });
  assert.ok(!live.includes('event: reset'));
  const next = db.ticket('B').change; // the row's own change number is the message id
  assert.ok(next > cur);
  assert.match(live, new RegExp(`id: ${next}\\nevent: ticket`));
  // a stale id gets the change it missed (the rows keep their own change numbers), with no reset
  const stale = await readStream(base, { 'last-event-id': String(cur) }, t => t.includes('event: ticket'));
  assert.match(stale, new RegExp(`id: ${next}\\nevent: ticket`));
  assert.ok(!stale.includes('event: reset'));
  // a number newer than the database (another database) gets one reset with the current change number
  const future = await readStream(base, { 'last-event-id': String(next + 1000) }, t => t.includes('event: reset'));
  const top = Number(db.raw.prepare("SELECT value FROM meta WHERE key='change'").get().value);
  assert.match(future, new RegExp(`event: reset\\ndata: \\{"change":${top}\\}`));
  // a garbled id is a plain 400 in the one error shape
  const bad = await fetch(`${base}/api/stream`, { headers: { 'last-event-id': 'x' } });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'bad_request');
  await new Promise(r => srv.close(r));
});

test('a reconnect further behind than maxReplay gets a reset, not a replay', async () => {
  const db = open();
  for (const id of ['A', 'B', 'C', 'D']) db.upsertTicket({ id, source: 't' });
  const { srv, base } = await serve(db, { stream: { maxReplay: 2 } });
  try {
    const far = await readStream(base, { 'last-event-id': '0' }, t => t.includes('event: reset'));
    assert.ok(far.includes('event: reset') && !far.includes('event: ticket'), 'a reset and no replayed rows');
    const near = db.ticket('D').change - 1; // only the newest ticket is missed: within the bound
    const ok = await readStream(base, { 'last-event-id': String(near) }, t => t.includes('event: ticket') || t.includes('event: reset'));
    assert.ok(!ok.includes('event: reset') && ok.includes('event: ticket'));
  } finally { await new Promise(r => srv.close(r)); }
});



test('docs/openapi.json describes exactly the routes the API serves', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  assert.equal(spec.openapi, '3.1.0');
  const documented = Object.entries(spec.paths).flatMap(([p, ops]) =>
    Object.keys(ops).filter(m => ['get', 'post', 'put', 'patch', 'delete'].includes(m)).map(m => `${m.toUpperCase()} ${p}`)).sort();
  const served = createApi(open()).routes.map(r => `${r.method} ${r.path.replace(/:(\w+)/g, '{$1}')}`).sort();
  assert.deepEqual(documented, served);
});

test('docs/openapi.json lists the webhook routes /hooks/linear and /hooks/github', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  const served = createApi(open()).routes.map(r => `${r.method} ${r.path}`);
  for (const p of ['/hooks/linear', '/hooks/github']) {
    assert.ok(spec.paths[p]?.post, `${p} is documented`);
    assert.ok(served.includes(`POST ${p}`), `${p} is in the served routes`);
  }
});

const LANES = { lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }], pools: [{ id: 'checks', jobs: ['review'], slots: 1 }] };
const put = (base, path, body) => fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('GET /api/lanes gives the key, each lane and pool, its slots and how many run now', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'review', repo: 'web-app' });
  db.upsertTicket({ id: 'ABC-2', source: 't', job: 'build', parent: 'ABC-1', outcome: 'ABC-1' });
  db.startRun({ id: 'r1', ticket: 'ABC-2', job: 'build', lane: 'web' }); db.setIntent('ABC-2', 'open');
  const { srv, base } = await serve(db, LANES);
  try {
    assert.deepEqual(await (await fetch(`${base}/api/lanes`)).json(), { key: 'repo', total: 4, cap: 4, heat: { machines: [], slots: { local: { settings: 4, total: 4 } } },
      lanes: [{ id: 'web', name: 'Web', values: ['web-app'], slots: 2, used: 1, mode: 'live' }, { id: 'rest', name: 'Rest', values: [], slots: 1, used: 0, mode: 'live', catchAll: true }],
      pools: [{ id: 'checks', jobs: ['review'], slots: 1, used: 0, mode: 'live' }] });
  } finally { srv.close(); }
});

test('PUT /api/lanes refuses a file with a lane by label', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lanes-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ lanes: [{ id: 'ops', slots: 1, rank: 3 }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const { srv, base } = await serve(open(), { ...LANES, configFile: file });
  try {
    const lost = await put(base, '/api/lanes', { key: 'repo', lanes: [{ id: 'ops', values: [], slots: 1 }, { id: 'rest', values: [], slots: 1, catchAll: true }] });
    assert.equal(lost.status, 400);
    assert.match((await lost.json()).error, /lane ops is a lane by label/);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).lanes[0], { id: 'ops', slots: 1, rank: 3 });
  } finally { srv.close(); }
});

test('PUT /api/lanes saves the config file, keeps a lane mode, and refuses a duplicate value or mixed key kinds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lanes-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2, mode: 'off' }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const { srv, base } = await serve(open(), { ...LANES, configFile: file });
  try {
    const body = { key: 'team', lanes: [{ id: 'web', values: ['ABC'], slots: 3 }, { id: 'rest', values: [], slots: 1, catchAll: true }], pools: [{ id: 'checks', jobs: ['review', 'triage'], slots: 2 }] };
    const r = await put(base, '/api/lanes', body);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).key, 'team');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.lanes, [{ id: 'web', key: 'team', values: ['ABC'], slots: 3, mode: 'off' }, { id: 'rest', catchAll: true, slots: 1 }]);
    assert.deepEqual(saved.pools, [{ id: 'checks', jobs: ['review', 'triage'], slots: 2 }]);
    assert.equal(saved.slots, undefined);
    assert.deepEqual((await (await fetch(`${base}/api/lanes`)).json()).lanes.map(l => l.id), ['web', 'rest']);
    const dup = await put(base, '/api/lanes', { key: 'team', lanes: [{ id: 'a', values: ['ABC'], slots: 1 }, { id: 'b', values: ['ABC'], slots: 1 }] });
    assert.equal(dup.status, 400);
    assert.match((await dup.json()).error, /value ABC is in lanes a and b/);
    const mixed = await put(base, '/api/lanes', { key: 'team', lanes: [{ id: 'a', key: 'repo', values: ['web-app'], slots: 1 }] });
    assert.equal(mixed.status, 400);
    assert.match((await mixed.json()).error, /mix key kinds/);
    assert.equal((await put(base, '/api/lanes', { key: 'both', lanes: [] })).status, 400);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).lanes[0].values, ['ABC']); // a refused body writes nothing
  } finally { srv.close(); }
});

test('PUT /api/outcomes/:id/place sets the order; tickets carry lane, order and team', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'review', repo: 'web-app', team: 'ABC' });
  db.upsertTicket({ id: 'ABC-2', source: 't', job: 'build', parent: 'ABC-1', outcome: 'ABC-1', team: 'ABC' });
  const { srv, base } = await serve(db, LANES);
  try {
    const r = await put(base, '/api/outcomes/ABC-1/place', { order: 5 });
    assert.equal(r.status, 200);
    const o = await r.json();
    // order is the position from 0 inside the lane: ABC-1 is alone in web.
    assert.deepEqual([o.id, o.lane, o.order, o.wave], ['ABC-1', 'web', 0, undefined]);
    const ts = await (await fetch(`${base}/api/tickets`)).json();
    const goal = ts.find(t => t.id === 'ABC-1'), kid = ts.find(t => t.id === 'ABC-2');
    assert.deepEqual([goal.lane, goal.order, goal.team, goal.wave], ['web', 0, 'ABC', undefined]);
    assert.equal(goal.explain, 'waits for 1 open child ticket');
    assert.equal(kid.explain, 'starts next in web');
    assert.equal(kid.order, undefined);
    assert.equal(kid.team, 'ABC');
    assert.deepEqual(await (await fetch(`${base}/api/tickets/ABC-2/why`)).json(), { ticket: 'ABC-2', why: 'starts next in web', explain: 'starts next in web' });
    assert.equal((await put(base, '/api/outcomes/ABC-1/place', { order: 1.5 })).status, 400);
    assert.equal((await put(base, '/api/outcomes/ABC-1/place', {})).status, 400);
    assert.equal((await put(base, '/api/outcomes/XYZ-9/place', { order: 0 })).status, 404);
  } finally { srv.close(); }
});

test('a parent ticket in a project outcome can be placed by its own id', async () => {
  const db = open();
  db.upsertTicket({ id: 'P-1', source: 't', job: 'review', outcome: 'Foo', repo: 'web-app' });
  db.upsertTicket({ id: 'P-2', source: 't', job: 'build', parent: 'P-1', outcome: 'Foo', repo: 'web-app' });
  const { srv, base } = await serve(db, LANES);
  try {
    const r = await put(base, '/api/outcomes/P-1/place', { order: 3 });
    assert.equal(r.status, 200);
    assert.equal(db.outcome('Foo').order, 3);
    assert.equal((await put(base, '/api/outcomes/P-2/place', { order: 1 })).status, 404); // a child is not an outcome head
  } finally { srv.close(); }
});

test('order is a 0-based position inside a lane, and a renumbered lane reads back as sent', async () => {
  const db = open();
  for (const id of ['ABC-1', 'ABC-2', 'ABC-3']) db.upsertTicket({ id, source: 't', job: 'review', repo: 'web-app' });
  db.upsertTicket({ id: 'XYZ-1', source: 't', job: 'review', repo: 'docs' }); // no lane names docs: the catch-all
  const { srv, base } = await serve(db, LANES);
  try {
    const orders = async () => Object.fromEntries((await (await fetch(`${base}/api/tickets`)).json()).map(t => [t.id, [t.lane, t.order]]));
    assert.deepEqual(await orders(), { 'ABC-1': ['web', 0], 'ABC-2': ['web', 1], 'ABC-3': ['web', 2], 'XYZ-1': ['rest', 0] });
    // The page moves ABC-3 to the top and renumbers the lane 0, 1, 2.
    for (const [id, order] of [['ABC-3', 0], ['ABC-1', 1], ['ABC-2', 2]]) assert.equal((await put(base, `/api/outcomes/${id}/place`, { order })).status, 200);
    assert.deepEqual(await orders(), { 'ABC-1': ['web', 1], 'ABC-2': ['web', 2], 'ABC-3': ['web', 0], 'XYZ-1': ['rest', 0] });
  } finally { srv.close(); }
});

test('POST /api/tickets/:id/restart makes a stopped ticket ready; 409 when it is not stopped, 404 when unknown', async () => {
  const db = open();
  db.upsertTicket({ id: 'S-1', source: 't', job: 'build' });
  db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build' });
  db.moveRun('S-1#1', ['running','waiting'], 'failed'); db.refreshStage('S-1');
  const { srv, base } = await serve(db);
  const post = id => fetch(`${base}/api/tickets/${id}/restart`, { method: 'POST' });
  const r = await post('S-1');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).stage, 'stopped', 'the reply is the ticket as it stands: the controller reopens it when it reads the event');
  assert.equal(db.pendingEvents().map(e => e.type).join(), 'restart');
  await apply(db);
  assert.equal(db.ticket('S-1').stage, 'ready');
  assert.equal((await post('S-1')).status, 200, 'a retried restart is the same success');
  db.setIntent('S-1', 'closed');
  assert.equal((await post('S-1')).status, 409, 'a done ticket is not restarted');
  assert.equal((await post('NO')).status, 404);
  srv.close();
});

test('a blob is stored once by its content hash and served by /api/blobs/:hash', async () => {
  const db = open();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const hash = db.putBlob(png, 'image/png');
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(db.putBlob(png, 'image/png'), hash);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM blobs').get().n, 1);
  const { srv, base } = await serve(db);
  const r = await fetch(`${base}/api/blobs/${hash}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await r.arrayBuffer()), png);
  assert.equal((await fetch(`${base}/api/blobs/${'0'.repeat(64)}`)).status, 404);
  srv.close();
});

test('a blob link works with a token set and no header, and the blob cannot run as script', async () => {
  const db = open();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5, 6]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const hp = db.putBlob(png, 'image/png'), hs = db.putBlob(svg, 'image/svg+xml');
  const { srv, base } = await serve(db, { token: 'sekret' });
  try {
    assert.equal((await fetch(`${base}/api/tickets`)).status, 401, 'other routes still need the token');
    const r = await fetch(`${base}/api/blobs/${hp}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('content-security-policy'), 'sandbox');
    assert.equal(r.headers.get('content-disposition'), null, 'a png shows inline');
    const s = await fetch(`${base}/api/blobs/${hs}`);
    assert.equal(s.headers.get('content-disposition'), 'attachment', 'an svg downloads');
    assert.equal((await fetch(`${base}/api/blobs/${hp}`, { method: 'POST' })).status, 405);
  } finally { srv.close(); }
});

test('every openapi operation needs the bearer token unless it says security: []', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  assert.deepEqual(spec.security, [{ bearer: [] }]);
  const open = Object.entries(spec.paths).flatMap(([p, ops]) => Object.entries(ops).filter(([, o]) => Array.isArray(o.security) && !o.security.length).map(([m]) => `${m.toUpperCase()} ${p}`)).sort();
  assert.deepEqual(open, ['GET /api/blobs/{hash}', 'GET /api/notes/pictures/{tag}/{name}', 'GET /api/version', 'POST /hooks/github', 'POST /hooks/linear']);
});

test('a typed answer is recorded through the answer route with no agent in between', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', { label: 'Green', description: 'darker' }] });
  const { srv, base } = await serve(db, { token: 's' });
  const post = (id, body) => fetch(`${base}/api/tickets/${id}/answer`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: JSON.stringify(body) });
  assert.equal((await post('NO', { round: 1, choice: 'Blue' })).status, 404);
  assert.equal((await post('A-1', { round: 2, choice: 'Blue' })).status, 409, 'no question in that round');
  assert.equal((await post('A-1', { round: 1, choice: 'Red' })).status, 400, 'a choice the question does not offer');
  assert.equal((await post('A-1', { round: 1 })).status, 400, 'neither a choice nor text');
  const r = await post('A-1', { round: 1, choice: 'Green', text: 'and a thin border' });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { round: 1, added: true });
  assert.equal(db.entries('A-1', 'answer').length, 0, 'the controller writes the answer when it reads the event');
  assert.equal((await post('A-1', { round: 1, choice: 'Green', text: 'and a thin border' })).status, 200, 'a repeat before it is read is a replay');
  assert.equal((await post('A-1', { round: 1, choice: 'Blue' })).status, 409, 'and another answer is a conflict');
  assert.equal(db.pendingEvents().length, 1, 'one event for the round');
  await apply(db);
  const a = db.entries('A-1', 'answer');
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].round, a[0].body.choice, a[0].body.text], [1, 'Green', 'and a thin border']);
  assert.equal(db.pendingEvents().length, 0, 'the event is handled, and no note is left for an agent to read');
  assert.equal(db.openQuestion('A-1'), null);
  const again = await post('A-1', { round: 1, choice: 'Green', text: 'and a thin border' });
  assert.equal(again.status, 200);
  const ab = await again.json();
  assert.deepEqual([ab.round, ab.added, ab.answer.choice, ab.answer.text], [1, false, 'Green', 'and a thin border']);
  const other = await post('A-1', { round: 1, choice: 'Blue' });
  assert.equal(other.status, 409, 'a different answer to an answered round is not dropped in silence');
  assert.equal((await other.json()).code, 'answer_conflict');
  srv.close();
});

test('the version route reports the engine version and the API version that openapi.json describes', async () => {
  const { srv, base } = await serve(open());
  try {
    const v = await (await fetch(`${base}/api/version`)).json();
    assert.equal(v.version, JSON.parse(readFileSync(`${root}package.json`, 'utf8')).version);
    assert.equal(v.api, JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8')).info.version);
  } finally { srv.close(); }
});

test('the app sets a lane mode: POST /api/lanes/:id writes it to the config file and GET /api/lanes shows it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-mode-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify(LANES));
  const { srv, base } = await serve(open(), { ...JSON.parse(JSON.stringify(LANES)), configFile: file });
  const post = (id, body) => fetch(`${base}/api/lanes/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('web', { mode: 'off' })).status, 200);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).lanes[0].mode, 'off');
    const view = await (await fetch(`${base}/api/lanes`)).json();
    assert.deepEqual([...view.lanes, ...view.pools].map(l => `${l.id}:${l.mode}`), ['web:off', 'rest:live', 'checks:live']);
    assert.equal((await post('web', { mode: 'sometimes' })).status, 400);
    assert.equal((await post('nowhere', { mode: 'off' })).status, 404);
  } finally { srv.close(); }
});

test('the app sets a lane\'s slots: POST /api/lanes/:id writes them to the config file, and the scheduler and the stats use them at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-slots-'));
  const file = join(dir, 'outcome-factory.json');
  const cfg = { slots: 6, lanes: [{ id: 'of', slots: 3 }, { id: 'rest', slots: 6 }] };
  writeFileSync(file, JSON.stringify(cfg));
  const db = open();
  db.upsertTicket({ id: 'ABC-0', source: 't', job: 'review', repo: 'web-app', title: 'An outcome', labels: ['stream:rest'] });
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'build', repo: 'web-app', intent: 'open', parent: 'ABC-0', outcome: 'ABC-0' });
  const { srv, base } = await serve(db, { ...JSON.parse(JSON.stringify(cfg)), configFile: file });
  const post = (id, body) => fetch(`${base}/api/lanes/${id}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const next = async () => (await (await fetch(`${base}/api/next`)).json()).map(x => x.ticket);
  const stats = async () => (await (await fetch(`${base}/api/stats`)).json());
  try {
    assert.deepEqual(await next(), ['ABC-1']);
    assert.equal((await post('of', { slots: 6 })).status, 200);
    const r = await post('rest', { slots: 0 });
    assert.equal(r.status, 200);
    const view = await r.json();
    assert.deepEqual([view.total, view.cap, ...view.lanes.map(l => `${l.id}:${l.slots}:${l.mode}`)], [6, 6, 'of:6:live', 'rest:0:live']);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).lanes.map(l => l.slots), [6, 0]);
    assert.deepEqual(await next(), [], 'a lane with 0 slots starts nothing');
    const s = await stats();
    assert.deepEqual([s.slots.total, ...s.lanes.map(l => `${l.id}:${l.slots}`)], [6, 'of:6', 'rest:0']);
    assert.equal((await post('of', { slots: 0 })).status, 200);
    assert.deepEqual([(await stats()).slots.total, (await (await fetch(`${base}/api/lanes`)).json()).cap], [0, 6], 'the field keeps the machine total as its top');
    assert.equal((await post('rest', { slots: 2, mode: 'off' })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).lanes[1], { id: 'rest', slots: 2, mode: 'off' });
    for (const bad of [{ slots: -1 }, { slots: 1.5 }, { slots: '3' }, {}]) assert.equal((await post('rest', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await post('nowhere', { slots: 1 })).status, 404);
  } finally { srv.close(); }
});

test('/api/next and /why follow the controller: a lane that is off or paused starts nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-sched-'));
  const file = join(dir, 'outcome-factory.json');
  const cfg = { slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] };
  writeFileSync(file, JSON.stringify(cfg));
  const db = open();
  db.upsertTicket({ id: 'ABC-0', source: 't', job: 'review', repo: 'web-app', title: 'An outcome' }); // placed work: a loose ticket never starts
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'build', repo: 'web-app', intent: 'open', parent: 'ABC-0', outcome: 'ABC-0' });
  let paused = false; // the controller's pause
  const { srv, base } = await serve(db, { ...JSON.parse(JSON.stringify(cfg)), configFile: file, paused: () => paused });
  const next = async () => (await (await fetch(`${base}/api/next`)).json()).map(x => x.ticket);
  const why = async () => (await (await fetch(`${base}/api/tickets/ABC-1/why`)).json()).why;
  const setLane = mode => fetch(`${base}/api/lanes/web`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
  try {
    assert.deepEqual(await next(), ['ABC-1']);
    assert.match(await why(), /starts next in web/);
    assert.equal((await setLane('off')).status, 200);
    assert.deepEqual(await next(), []);
    assert.match(await why(), /web is off/);
    assert.equal((await setLane('live')).status, 200);
    paused = true;
    assert.deepEqual(await next(), []);
    assert.match(await why(), /paused/);
  } finally { srv.close(); }
});

// The page's calls come from the app repository: its scripts/api-routes.mjs writes tests/fixtures/app-routes.json.
test('every route the app calls is in docs/openapi.json, unless the app marks it pending', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  const shape = p => p.replace(/\{\w+\}/g, '{}');
  const documented = new Set(Object.entries(spec.paths).flatMap(([p, ops]) => Object.keys(ops).map(m => `${m.toUpperCase()} ${shape(p)}`)));
  const { routes } = JSON.parse(readFileSync(`${root}tests/fixtures/app-routes.json`, 'utf8'));
  assert.ok(routes.length > 10);
  assert.deepEqual(routes.filter(r => !r.pending && !documented.has(`${r.method} ${shape(r.path)}`)).map(r => `${r.method} ${r.path}`), []);
});

test('the engine serves the app pages on its own port, fresh on each page load', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pages-'));
  for (const v of ['1', '2']) { mkdirSync(join(dir, v)); writeFileSync(join(dir, v, 'index.html'), `page ${v}`); writeFileSync(join(dir, v, 'app.js'), `js ${v}`); }
  symlinkSync(join(dir, '1'), join(dir, 'current'));
  const { srv, base } = await serve(open(), { web: join(dir, 'current') });
  try {
  const r = await fetch(`${base}/`);
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('cache-control'), await r.text()], [200, 'text/html; charset=utf-8', 'no-cache', 'page 1']);
  // A new page version installed while the engine runs: its scripts wait for the next page load, so one load never mixes two.
  rmSync(join(dir, 'current')); symlinkSync(join(dir, '2'), join(dir, 'current'));
  assert.equal(await (await fetch(`${base}/app.js`)).text(), 'js 1');
  assert.equal(await (await fetch(`${base}/`)).text(), 'page 2');
  assert.equal(await (await fetch(`${base}/app.js`)).text(), 'js 2');
  } finally { srv.close(); }
});

test('the static server answers a folder with 404 and refuses a symlink that leaves the web folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-static-'));
  mkdirSync(join(dir, 'web', 'sub'), { recursive: true }); mkdirSync(join(dir, 'web-old'));
  writeFileSync(join(dir, 'web', 'index.html'), 'in'); writeFileSync(join(dir, 'web-old', 'secret.txt'), 'out');
  symlinkSync(join(dir, 'web-old', 'secret.txt'), join(dir, 'web', 'leak.txt'));
  const { srv, base } = await serve(open(), { web: join(dir, 'web') });
  try {
    assert.equal((await fetch(`${base}/sub`)).status, 404);
    assert.equal((await fetch(`${base}/leak.txt`)).status, 403);
    assert.equal((await fetch(`${base}/nope.txt`)).status, 404);
    assert.equal(await (await fetch(`${base}/`)).text(), 'in');
  } finally { srv.close(); }
});

test('an app-managed engine serves the pages installed beside it by default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-home-'));
  writeFileSync(join(dir, 'c.json'), '{}');
  const was = process.env.OF_ENGINE_HOME;
  try {
    process.env.OF_ENGINE_HOME = join(dir, 'engine');
    assert.equal(loadConfig(join(dir, 'c.json')).web, join(dir, 'web', 'current'));
    writeFileSync(join(dir, 'c.json'), '{"web":"site"}');
    assert.equal(loadConfig(join(dir, 'c.json')).web, join(dir, 'site'));
    delete process.env.OF_ENGINE_HOME;
    writeFileSync(join(dir, 'c.json'), '{}');
    assert.equal(loadConfig(join(dir, 'c.json')).web, null);
  } finally { if (was === undefined) delete process.env.OF_ENGINE_HOME; else process.env.OF_ENGINE_HOME = was; }
});

test('the API answers a request target that is not a valid URL with 400 and does not raise an unhandled rejection', async () => {
  const { connect } = await import('node:net');
  const seen = [];
  const onRej = e => seen.push(e);
  process.on('unhandledRejection', onRej);
  const { srv } = await serve(open());
  const raw = target => new Promise(resolve => {
    const s = connect(srv.address().port, '127.0.0.1', () => s.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let buf = '';
    s.on('data', d => buf += d);
    s.on('close', () => resolve(buf));
    s.on('error', () => resolve(buf));
  });
  for (const t of ['//', '/\\', '/api/tickets/%E0%A4%A']) assert.match(await raw(t), /^HTTP\/1\.1 400 /, t);
  await new Promise(r => setTimeout(r, 50));
  process.off('unhandledRejection', onRej);
  srv.close();
  assert.deepEqual(seen, []);
});

test('with a token set, a read needs it too, and the version probe stays open', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  const { srv, base } = await serve(db, { token: 's' });
  assert.equal((await fetch(`${base}/api/tickets`)).status, 401);
  assert.equal((await fetch(`${base}/api/tickets`, { headers: { authorization: 'Bearer x' } })).status, 401);
  assert.equal((await fetch(`${base}/api/tickets`, { headers: { authorization: 'Bearer s' } })).status, 200);
  assert.equal((await fetch(`${base}/api/version`)).status, 200);
  srv.close();
});

test('a request whose Host is not a loopback name is refused, so DNS rebinding reads nothing', async () => {
  const { srv, base } = await serve(open(), { token: 's' });
  const port = srv.address().port;
  const r = await new Promise(ok => {
    const q = httpRequest({ port, host: '127.0.0.1', path: '/api/tickets', headers: { host: `rebound.example:${port}`, authorization: 'Bearer s' } }, res => { res.resume(); ok(res.statusCode); });
    q.end();
  });
  assert.equal(r, 403);
  assert.equal((await fetch(`${base}/api/tickets`, { headers: { authorization: 'Bearer s' } })).status, 200);
  srv.close();
});

test('a blob link answers on the public address, with no token, while every other route still refuses that address', async () => {
  const db = open(), hash = db.putBlob(Buffer.from('hello'), 'image/png');
  const { srv } = await serve(db, { token: 's' });
  const port = srv.address().port;
  const status = path => new Promise(ok => { const q = httpRequest({ port, host: '127.0.0.1', path, headers: { host: 'abc.example.net' } }, res => { res.resume(); ok(res.statusCode); }); q.end(); });
  assert.equal(await status(`/api/blobs/${hash}`), 200);
  assert.equal(await status('/api/version'), 403);
  srv.close();
});

test('the stream takes the token in the query, since EventSource sends no header', async () => {
  const { srv, base } = await serve(open(), { token: 's' });
  assert.equal((await fetch(`${base}/api/stream`)).status, 401);
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream?token=s`, { signal: ac.signal });
  assert.equal(r.status, 200);
  ac.abort(); srv.close();
});
test('the events door stamps source ui and refuses types only an adapter may send', async () => {
  const db = open();
  db.upsertTicket({ id: 'X', source: 't', job: 'build' });
  const { srv, base } = await serve(db, { token: undefined });
  const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
  assert.equal((await post({ key: 'f1', source: 'linear', type: 'ticket.done', ticket: 'X' })).status, 400);
  assert.equal((await post({ key: 'f2', source: 'linear', type: 'capacity', payload: { state: 'exhausted' } })).status, 400);
  assert.equal(db.pendingEvents().length, 0);
  assert.equal((await post({ key: 'f3', source: 'linear', type: 'note', ticket: 'X', payload: { text: 'hi' } })).status, 201);
  assert.equal(db.pendingEvents()[0].source, 'ui');
  srv.close();
});

test('the API answers a non-object body, an oversize body and a bad path escape with 4xx, never 500', async () => {
  const { srv, base } = await serve(open());
  const post = (body) => fetch(`${base}/api/lanes/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  for (const b of ['null', '[1]', '5', '"s"']) assert.equal((await post(b)).status, 400, b);
  const big = await post('{"a":"' + 'x'.repeat((1 << 20) + 10) + '"}').then(r => r.status, () => 413);
  assert.equal(big, 413);
  assert.equal((await fetch(`${base}/api/tickets/%zz`)).status, 400);
  srv.close();
});

test('a ticket reads the same in the list and the detail: lane is the computed lane', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 'x', title: 't', repo: 'web-app', team: 'ABC', lane: 'stamp' });
  const { srv, base } = await serve(db, LANES);
  try {
    const list = (await (await fetch(`${base}/api/tickets`)).json()).find(t => t.id === 'ABC-1');
    const one = await (await fetch(`${base}/api/tickets/ABC-1`)).json();
    assert.equal(list.lane, 'web');
    for (const k of ['lane', 'order', 'explain']) assert.deepEqual(one[k], list[k], k);
  } finally { srv.close(); }
});

test('the restart and goal replies read as the same ticket view: lane computed, with explain and lines', async () => {
  const db = open();
  db.upsertTicket({ id: 'S-9', source: 't', job: 'build', repo: 'web-app', team: 'ABC', lane: 'stamp' });
  db.startRun({ id: 'S-9#1', ticket: 'S-9', job: 'build' });
  db.moveRun('S-9#1', ['running', 'waiting'], 'failed'); db.refreshStage('S-9');
  const { srv, base } = await serve(db, LANES);
  try {
    const r = await (await fetch(`${base}/api/tickets/S-9/restart`, { method: 'POST' })).json();
    const before = await (await fetch(`${base}/api/tickets`)).json(); // the reply is the ticket as it stands, before the controller reads the event
    const g = await (await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text: 'Add a dark mode' }) })).json();
    await apply(db);
    const after = await (await fetch(`${base}/api/tickets`)).json();
    // A goal the controller has not read yet has no lane or place: its reply has the same fields, the lane and order still to come.
    for (const [name, got, list, same] of [['restart', r, before, ['lane', 'order', 'explain']], ['goal', g, after, []]]) {
      const ref = list.find(t => t.id === got.id);
      for (const k of ['lane', 'explain', 'lines']) assert.ok(k in got, `${name} has ${k}`);
      for (const k of same) assert.deepEqual(got[k], ref[k], `${name} ${k}`);
    }
  } finally { srv.close(); }
});

test('stats and lanes count a run that only re-checks a wait as using no slot, as the planner does', async () => {
  const db = open(':memory:');
  for (const id of ['A', 'B']) {
    db.upsertTicket({ id, source: 't' });
    db.startRun({ id: `r${id}`, ticket: id, job: 'build', lane: 'main' });
  }
  db.raw.prepare(`INSERT INTO steps (run, id, state, at) VALUES ('rA', 'wait', 'waiting', 1)`).run();
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }] });
  const s = await (await fetch(`${base}/api/stats`)).json();
  const l = await (await fetch(`${base}/api/lanes`)).json();
  assert.equal(s.lanes[0].used, 1);
  assert.equal(s.slots.used, 1);
  assert.equal(l.lanes[0].used, 1);
  srv.close();
});

test('a restart, a place and a typed goal wake the controller without adding a row to the event log', async () => {
  const db = open();
  db.upsertTicket({ id: 'W-1', source: 't', job: 'build' });
  db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build' });
  db.moveRun('W-1#1', ['running'], 'failed'); db.refreshStage('W-1');
  const woke = [];
  db.on('event', () => woke.push(1));
  const { srv, base } = await serve(db);
  const events = () => db.raw.prepare('SELECT count(*) n FROM events').get().n;
  const before = events();
  assert.equal((await fetch(`${base}/api/tickets/W-1/restart`, { method: 'POST' })).status, 200);
  assert.equal((await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text: 'Add a dark mode' }) })).status, 201);
  await put(base, '/api/outcomes/W-1/place', { order: 1 });
  assert.ok(woke.length >= 3, 'each write wakes the controller');
  assert.equal(events(), before + 2, "a restart and a goal each add the event that wakes the controller; a place adds none");
  srv.close();
});
// ---- A slow adapter does not hold a request (finding api-health-A7) ----
test('a slow planner answers 504 at its deadline and its adapter is told to stop', async () => {
  let seen;
  const agent = { complete: (p, o) => new Promise((_, no) => { seen = o?.signal; o?.signal?.addEventListener('abort', () => no(new Error('aborted'))); }) };
  const srv = createApi(open(), { agent, jobs: ['build'], limits: { model: 80 } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetch(`${base}/api/planner`, { method: 'POST', body: JSON.stringify({ message: 'x' }) });
  assert.equal(r.status, 504);
  assert.equal((await r.json()).code, 'timeout');
  assert.equal(seen.aborted, true);
  await new Promise(r => srv.close(r));
});

test('a rapid burst on a process route is capped: calls past the in-flight limit answer 429', async () => {
  let started = 0;
  const tools = { list: o => { started++; return new Promise(r => o.signal.addEventListener('abort', () => r([]))); } };
  const srv = createApi(open(), { tools, limits: { process: 300, busy: 2 } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => fetch(`${base}/api/integrations`)));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 200, 429, 429, 429].sort().map((x, i) => x).sort());
  assert.equal(started, 2, 'only the allowed calls start work');
  await new Promise(r => srv.close(r));
});

test('slow model calls do not lock the cheap process routes out with 429', async () => {
  const agent = { complete: (p, o) => new Promise((_, no) => o?.signal?.addEventListener('abort', () => no(new Error('aborted')))) };
  const tools = { list: async () => [] };
  const srv = createApi(open(), { agent, tools, jobs: ['build'], limits: { model: 400, busy: 1 } }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const slow = fetch(`${base}/api/planner`, { method: 'POST', body: JSON.stringify({ message: 'x' }) }).catch(() => {});
  await new Promise(r => setTimeout(r, 100));
  const r = await fetch(`${base}/api/integrations`);
  assert.equal(r.status, 200, 'a model call in flight leaves the process slot free');
  await slow;
  srv.closeAllConnections?.(); await new Promise(r => srv.close(r));
});

test('a client that leaves aborts the work behind an integrations call', async () => {
  let signal;
  const tools = { list: o => { signal = o.signal; return new Promise(() => {}); } };
  const srv = createApi(open(), { tools }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const ac = new AbortController();
  const p = fetch(`http://127.0.0.1:${srv.address().port}/api/integrations`, { signal: ac.signal }).catch(() => {});
  await new Promise(r => setTimeout(r, 100));
  ac.abort(); await p;
  await new Promise(r => setTimeout(r, 100));
  assert.equal(signal.aborted, true);
  srv.closeAllConnections?.(); await new Promise(r => srv.close(r));
});

test('the ticket list and the lane poll run no SQL against tickets until the board changes, then return the new rows', async () => {
  const db = open();
  for (let i = 0; i < 3; i++) db.upsertTicket({ id: `C-${i}`, source: 't', rank: 10 - i });
  const { srv, base } = await serve(db);
  // Every statement the database runs, by its SQL: a read of the tickets table names it.
  const sql = [], real = {};
  for (const m of ['all', 'get', 'iterate']) {
    real[m] = StatementSync.prototype[m];
    StatementSync.prototype[m] = function (...a) { sql.push(this.sourceSQL); return real[m].apply(this, a); };
  }
  const ticketReads = () => sql.filter(q => /\btickets\b/.test(q));
  try {
    const first = await fetch(`${base}/api/tickets?limit=2&offset=1`);
    assert.deepEqual((await first.json()).map(t => t.id), ['C-1', 'C-2']);
    assert.ok(ticketReads().length > 0, 'the first call reads the tickets');
    sql.length = 0;
    const again = await fetch(`${base}/api/tickets`);
    assert.equal(again.headers.get('x-total-count'), '3');
    assert.deepEqual((await again.json()).map(t => t.id), ['C-0', 'C-1', 'C-2']);
    assert.equal((await fetch(`${base}/api/lanes`)).status, 200);
    assert.ok(sql.length > 0, 'the spy sees the statements');
    assert.deepEqual(ticketReads(), [], 'with no board change, no call runs SQL against tickets');
    db.upsertTicket({ id: 'C-9', source: 't', rank: 99 });
    const after = await fetch(`${base}/api/tickets`);
    assert.equal(after.headers.get('x-total-count'), '4');
    assert.equal((await after.json())[0].id, 'C-9');
  } finally {
    for (const m of Object.keys(real)) StatementSync.prototype[m] = real[m];
    srv.close();
  }
});

test('the ticket list returns at most 100 tickets without a limit', async () => {
  const db = open();
  for (let i = 0; i < 150; i++) db.upsertTicket({ id: `P-${String(i).padStart(3, '0')}`, source: 't', rank: i });
  const { srv, base } = await serve(db);
  try {
    const r = await fetch(`${base}/api/tickets`);
    assert.equal((await r.json()).length, 100);
    assert.equal(r.headers.get('x-total-count'), '150');
  } finally { srv.close(); }
});

test('a goal posted twice with the same key makes one goal', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  const post = (body, headers = {}) => fetch(`${base}/api/goals`, { method: 'POST', headers, body: JSON.stringify(body) });
  const a = await post({ text: 'Ship it', key: 'k1' });
  const b = await post({ text: 'Ship it', key: 'k1' });
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal((await b.json()).id, (await a.json()).id);
  const c = await post({ text: 'Other' }, { 'idempotency-key': 'k2' });
  const d = await post({ text: 'Other' }, { 'idempotency-key': 'k2' });
  assert.equal(c.status, 201);
  assert.equal(d.status, 200);
  assert.equal((await d.json()).id, (await c.json()).id);
  await apply(db);
  assert.equal(db.tickets().filter(t => t.id.startsWith('G-')).length, 2);
  srv.close();
});

test('the API refuses bad input at the edge: no config file, unknown ticket, bad status, bad order, paged lessons', async () => {
  const db = open();
  db.keepLesson({ text: 'lesson number one', source: 'planner' });
  db.keepLesson({ text: 'lesson number two', source: 'planner' });
  const { srv, base } = await serve(db);
  const put = (path, b) => fetch(`${base}${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal((await put('/api/lanes', { key: 'repo', lanes: [] })).status, 409);
  assert.equal((await fetch(`${base}/api/metrics?ticket=nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/lessons?status=bogus`)).status, 400);
  assert.equal((await fetch(`${base}/api/lessons?status=`)).status, 400);
  const page1 = await fetch(`${base}/api/lessons?limit=1`);
  assert.equal(page1.status, 200);
  assert.equal((await page1.json()).length, 1);
  assert.equal(page1.headers.get('x-total-count'), '2');
  assert.equal((await fetch(`${base}/api/lessons?limit=0`)).status, 400);
  for (const order of [-1, 10000]) assert.equal((await put('/api/outcomes/x/place', { order })).status, 400);
  srv.close();
});

// A small JSON Schema check for the parts docs/openapi.json uses: $ref, allOf, type (one or a list), enum, required,
// properties, items, additionalProperties, minimum and maximum. It names every place a reply differs from its schema.
// A property the schema does not list is a difference too: a field added or renamed ships under the same API version otherwise.
function violations(spec, schema, value, at = '$') {
  if (schema.$ref) return violations(spec, spec.components.schemas[schema.$ref.split('/').pop()], value, at);
  if (schema.allOf) { // one schema: the parts' properties and required lists together
    const parts = schema.allOf.map(s => s.$ref ? spec.components.schemas[s.$ref.split('/').pop()] : s);
    return violations(spec, { type: 'object', required: parts.flatMap(s => s.required ?? []), properties: Object.assign({}, ...parts.map(s => s.properties)) }, value, at);
  }
  const kind = v => v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
  const types = schema.type && [].concat(schema.type);
  if (types && !types.some(t => t === kind(value) || (t === 'number' && typeof value === 'number'))) return [`${at}: ${JSON.stringify(value)} is not ${types.join(' or ')}`];
  const out = [];
  if (schema.enum && !schema.enum.includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`);
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) out.push(`${at}: ${value} is out of range`);
  if (Array.isArray(value) && schema.items) value.forEach((v, i) => out.push(...violations(spec, schema.items, v, `${at}[${i}]`)));
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required ?? []) if (!(k in value)) out.push(`${at}.${k}: missing`);
    for (const [k, v] of Object.entries(value)) {
      if (schema.properties?.[k]) out.push(...violations(spec, schema.properties[k], v, `${at}.${k}`));
      else if (schema.properties && schema.additionalProperties === undefined) out.push(`${at}.${k}: not in the schema`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') out.push(...violations(spec, schema.additionalProperties, v, `${at}.${k}`));
    }
  }
  return out;
}

test('real replies match the response schemas in docs/openapi.json, so a shape change cannot ship under the same API version', async () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'of-shape-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 2, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'review', repo: 'web-app', title: 'Outcome' });
  db.upsertTicket({ id: 'ABC-2', source: 't', job: 'build', parent: 'ABC-1', outcome: 'ABC-1', repo: 'web-app' });
  db.startRun({ id: 'r1', ticket: 'ABC-2', job: 'build', lane: 'web' }); db.setStep('r1', 's1', 'running'); db.setIntent('ABC-2', 'open');
  const { srv, base } = await serve(db, { ...LANES, configFile: file });
  try {
    for (const path of ['/api/version', '/api/tickets', '/api/tickets/ABC-2', '/api/tickets/ABC-2/why', '/api/runs',
      '/api/lanes', '/api/next', '/api/stats', '/api/lessons', '/api/config', '/api/roles', '/api/metrics?ticket=ABC-1']) {
      const r = await fetch(`${base}${path}`);
      assert.equal(r.status, 200, path);
      const op = spec.paths[path.split('?')[0].replace(/\/(ABC-2|r1)/g, (m, id) => m === '/r1' ? '/{id}' : '/{id}')]?.get;
      assert.ok(op, `${path} is documented`);
      const schema = op.responses['200'].content['application/json'].schema;
      assert.deepEqual(violations(spec, schema, await r.json()), [], path);
    }
  } finally { srv.close(); }
});

test('the shape check names a field that differs from its schema', () => {
  const spec = JSON.parse(readFileSync(`${root}docs/openapi.json`, 'utf8'));
  const ticket = { id: 'A', source: 't', stage: 'ready', rank: 1, blockers: [], updated: 1 };
  assert.deepEqual(violations(spec, { $ref: '#/components/schemas/Ticket' }, ticket), []);
  assert.match(violations(spec, { $ref: '#/components/schemas/Ticket' }, { ...ticket, rank: 'high' })[0], /rank/);
  assert.match(violations(spec, { $ref: '#/components/schemas/Ticket' }, { ...ticket, stage: 'later' })[0], /stage/);
  assert.match(violations(spec, { $ref: '#/components/schemas/Ticket' }, { ...ticket, renamed: 1 })[0], /renamed: not in the schema/);
  const { blockers, ...lacking } = ticket;
  assert.deepEqual(violations(spec, { $ref: '#/components/schemas/Ticket' }, lacking), ['$.blockers: missing']);
});


test('a replay builds the board view once per batch, not once per row', async () => {
  const db = open();
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `B-${i}`, source: 't', job: 'review', repo: 'web-app' });
  const prepare = db.raw.prepare.bind(db.raw);
  let builds = 0; // the head test reads the parents once each time it is built
  db.raw.prepare = sql => { if (sql.includes('SELECT DISTINCT parent FROM tickets')) builds++; return prepare(sql); };
  const { srv, base } = await serve(db, LANES);
  try {
    builds = 0;
    const replay = await readStream(base, { 'last-event-id': '0' }, t => (t.match(/event: ticket/g) ?? []).length >= 30);
    assert.equal((replay.match(/event: ticket/g) ?? []).length, 30);
    assert.equal(builds, 1, 'one head test for the whole replay');
  } finally { srv.close(); }
});

test('the stream sends a config event then board after a pause, a lane edit or a lane mode change, and board when a run changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-cfgstream-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't' });
  const { srv, base } = await serve(db, { ...LANES, configFile: file });
  try {
    const post = (path, body, method = 'POST') => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const count = (text, ev) => text.split(`event: ${ev}\n`).length - 1;
    const both = t => count(t, 'config') >= 1 && count(t, 'board') >= 1;
    const pause = await readStream(base, {}, both, { act: () => post('/api/config', { paused: true }) });
    assert.match(pause, /id: (\d+)\nevent: config\ndata: \{"change":\1\}\n\nid: \1\nevent: board/);
    const mode = await readStream(base, {}, both, { act: () => post('/api/lanes/web', { mode: 'off' }) });
    assert.match(mode, /event: config\n/);
    const lanes = await readStream(base, {}, both, { act: () => post('/api/lanes', { key: 'repo', lanes: [{ id: 'web', values: ['web-app'], slots: 1 }, { id: 'rest', values: [], slots: 1, catchAll: true }] }, 'PUT') });
    assert.match(lanes, /event: config\n/);
    const run = await readStream(base, {}, t => count(t, 'board') >= 1, { act: () => db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' }) });
    assert.match(run, /event: run\n/);
    assert.match(run, /event: board\n/);
  } finally { srv.closeAllConnections(); srv.close(); }
});

test('the events door namespaces its key and refuses a ticket.upsert that sets tracker truth or a payload of the wrong shape', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 'linear', job: 'build' });
  const { srv, base } = await serve(db, { token: undefined });
  const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
  assert.equal((await post({ key: 'x', type: 'ticket.upsert', payload: { id: 'ABC-1', stage: 'done' } })).status, 400);
  assert.equal((await post({ key: 'x', type: 'ticket.upsert', payload: { id: 'ABC-1', source: 'ui' } })).status, 400);
  assert.equal((await post({ key: 'x', type: 'ticket.upsert', payload: { title: 'no id' } })).status, 400);
  assert.equal((await post({ key: 'x', type: 'note', payload: {} })).status, 400);
  assert.equal((await post({ key: 'x', type: 'place', ticket: 'ABC-1', payload: { order: 'a' } })).status, 400);
  assert.equal(db.pendingEvents().length, 0);
  assert.equal((await post({ key: 'linear:ABC-1:5', type: 'note', ticket: 'ABC-1', payload: { text: 'hi' } })).status, 201);
  assert.equal((await post({ key: 'linear:ABC-1:5', type: 'note', ticket: 'ABC-1', payload: { text: 'hi' } })).status, 200, 'a repeat of the same key adds nothing and answers 200');
  assert.equal(db.pendingEvents()[0].key, 'ui:linear:ABC-1:5');
  assert.equal(db.addEvent({ key: 'linear:ABC-1:5', source: 'linear', type: 'ticket.upsert', payload: { id: 'ABC-1' } }), true);
  srv.close();
});

test('the events door answers 404 for a note on a ticket that does not exist, like the notes route', async () => {
  const db = open();
  const { srv, base } = await serve(db, { token: undefined });
  try {
    const r = await fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify({ key: 'k', type: 'note', ticket: 'NOPE-1', payload: { text: 'x' } }) });
    assert.equal(r.status, 404);
    assert.equal(db.pendingEvents().length, 0);
  } finally { srv.close(); }
});

test('a stream read that fails keeps its marks: the rows it missed go out with the next change', async () => {
  const db = open();
  const real = db.changesAfter;
  let fail = false;
  db.changesAfter = (table, after) => { if (fail && table === 'tickets') { fail = false; throw new Error('SQLITE_BUSY'); } return real(table, after); };
  const logged = [];
  const { srv, base } = await serve(db, { log: m => logged.push(m) });
  const text = await readStream(base, {}, t => t.includes('"id":"B"'), { act: () => {
    fail = true; db.upsertTicket({ id: 'A', source: 't' });
    setTimeout(() => db.upsertTicket({ id: 'B', source: 't' }), 100);
  } });
  assert.match(text, /"id":"A"/);
  assert.ok(logged.some(m => /SQLITE_BUSY/.test(m)));
  await new Promise(r => srv.close(r));
});


test('POST /api/runs/:id/cancel is idempotent: a repeat on a cancelling or cancelled run answers 200 with its state', async () => {
  const db = open();
  db.upsertTicket({ id: 'C-1', source: 't', job: 'build' });
  db.startRun({ id: 'C-1#1', ticket: 'C-1', job: 'build' });
  const { srv, base } = await serve(db);
  try {
    const post = () => fetch(`${base}/api/runs/C-1%231/cancel`, { method: 'POST' });
    for (let i = 0; i < 2; i++) { const r = await post(); assert.equal(r.status, 200); assert.equal((await r.json()).state, 'running', 'the reply is the run as it stands; the controller moves it when it reads the event'); }
    assert.equal(db.pendingEvents().length, 1, 'a run has one cancel event however often the door is asked');
    await apply(db);
    assert.equal(db.run('C-1#1').state, 'cancelling');
    for (let i = 0; i < 2; i++) { const r = await post(); assert.equal(r.status, 200); assert.equal((await r.json()).state, 'cancelling'); }
    db.moveRun('C-1#1', ['cancelling'], 'cancelled');
    const r = await post();
    assert.equal(r.status, 200);
    const run = await r.json();
    assert.equal(run.state, 'cancelled');
    assert.deepEqual(run, db.runRecord('C-1#1'), 'cancel answers the run record');
  } finally { srv.close(); }
});

test('the events door refuses restart, place and goal: it takes only the types the controller acts on', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 'linear', job: 'build' });
  const { srv, base } = await serve(db, { token: undefined });
  try {
    const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
    for (const type of ['restart', 'place', 'goal']) assert.equal((await post({ key: type, type, ticket: 'ABC-1', payload: { order: 1 } })).status, 400, type);
    assert.equal(db.pendingEvents().length, 0);
  } finally { srv.close(); }
});

test('a question or billing entry alone sends a board signal; a plain note entry does not', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't' });
  const { srv, base } = await serve(db);
  try {
    const count = (text, ev) => text.split(`event: ${ev}\n`).length - 1;
    const q = await readStream(base, {}, t => count(t, 'board') >= 1, { act: () => db.addEntry({ ticket: 'T-1', kind: 'question', key: 'q1', round: 1, body: { text: 'ok?' } }) });
    assert.match(q, /event: entry\n/);
    assert.match(q, /event: board\n/);
    const b = await readStream(base, {}, t => count(t, 'board') >= 1, { act: () => db.addEntry({ ticket: 'T-1', kind: 'finding', key: 'billing:web:1', body: { repo: 'web', round: 1 } }) });
    assert.match(b, /event: board\n/);
    const n = await readStream(base, {}, t => count(t, 'entry') >= 1, { act: () => db.addEntry({ ticket: 'T-1', kind: 'note', key: 'n1', body: {} }) });
    assert.doesNotMatch(n, /event: board\n/);
  } finally { srv.closeAllConnections(); srv.close(); }
});


test('a repeat of a client key adds nothing and answers 200', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  const { srv, base } = await serve(db, { token: undefined });
  try {
    const post = (path, b) => fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(b) });
    assert.equal((await post('/api/tickets/A-1/notes', { key: 'n1', text: 'a' })).status, 201);
    assert.equal((await post('/api/tickets/A-1/notes', { key: 'n1', text: 'a' })).status, 200);
    assert.equal((await post('/api/goals', { key: 'g1', text: 'first goal' })).status, 201);
    assert.equal((await post('/api/goals', { key: 'g1', text: 'first goal' })).status, 200);
    assert.equal((await post('/api/events', { key: 'e1', type: 'note', ticket: 'A-1', payload: { text: 'x' } })).status, 201);
    assert.equal((await post('/api/events', { key: 'e1', type: 'note', ticket: 'A-1', payload: { text: 'x' } })).status, 200);
  } finally { srv.close(); }
});

test('GET /api/next is paged and gives a total', async () => {
  const db = open();
  db.upsertTicket({ id: 'DT-1', source: 't', job: 'review', repo: 'web-app' });
  const { srv, base } = await serve(db, LANES);
  try {
    const n = await fetch(`${base}/api/next?limit=1`);
    assert.ok(n.headers.get('x-total-count') !== null);
    assert.equal((await fetch(`${base}/api/next?limit=0`)).status, 400);
  } finally { srv.close(); }
});

test('a bad PUT /api/lanes body answers 400 with its code and the problem list in details', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lanes-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const { srv, base } = await serve(open(), { ...LANES, configFile: file });
  try {
    const r = await put(base, '/api/lanes', { key: 'repo', lanes: [{ id: 'a', values: ['x'], slots: 1 }, { id: 'b', values: ['x'], slots: 1 }, { id: 'rest', values: [], slots: 1, catchAll: true }] });
    assert.equal(r.status, 400);
    const j = await r.json();
    assert.equal(j.code, 'bad_request');
    assert.ok(Array.isArray(j.details) && j.details.length > 0);
  } finally { srv.close(); }
});

test('a capacity pause shows in stats, why and next; a guard reason shows in stats', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'build', repo: 'web-app', intent: 'open' });
  const { srv, base } = await serve(db, { slots: 1, lanes: [{ id: 'rest', catchAll: true, slots: 1 }] });
  const get = async p => (await fetch(`${base}${p}`)).json();
  try {
    assert.match((await get('/api/tickets/ABC-1/why')).why, /starts next/);
    db.setCapacityUntil(db.now() + 3_600_000);
    assert.deepEqual(await get('/api/next'), []);
    assert.match((await get('/api/tickets/ABC-1/why')).why, /capacity/);
    assert.ok((await get('/api/stats')).capacity_until > db.now());
    db.meta('guard_reason', 'low disk: 1.0 GB free');
    assert.equal((await get('/api/stats')).guard, 'low disk: 1.0 GB free');
    assert.equal(typeof srv.changed, 'function');
  } finally { srv.close(); }
});

test('the events door refuses a ticket.upsert for a ticket another source owns', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-12', source: 'linear', title: 'tracker title', blockers: ['ABC-1'] });
  db.upsertTicket({ id: 'UI-1', source: 'ui', title: 'mine', parent: null, job: 'review' });
  const { srv, base } = await serve(db);
  try {
    const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
    const r = await post({ type: 'ticket.upsert', key: 'k1', payload: { id: 'ABC-12', title: 'x', blockers: [] } });
    assert.equal(r.status, 409);
    assert.equal((await r.json()).code, 'ticket_owned');
    const t = db.ticket('ABC-12');
    assert.equal(t.source, 'linear'); assert.equal(t.title, 'tracker title'); assert.deepEqual(t.blockers, ['ABC-1']);
    assert.equal((await post({ type: 'ticket.upsert', key: 'k2', payload: { id: 'UI-1', title: 'edited' } })).status, 201);
    assert.throws(() => db.upsertTicket({ id: 'ABC-12', source: 'ui', title: 'x' }), /owned/);
  } finally { srv.close(); }
});

test('an outcome grouped by project is placed by its outcome key, with the head ticket as an optional field', async () => {
  const db = open();
  db.upsertTicket({ id: 'WEB-1', source: 't', job: 'build', repo: 'web-app', outcome: 'Web' });
  db.upsertTicket({ id: 'WEB-2', source: 't', job: 'build', repo: 'web-app', outcome: 'Web' });
  const { srv, base } = await serve(db, LANES);
  try {
    const r = await put(base, '/api/outcomes/Web/place', { order: 4 });
    assert.equal(r.status, 200);
    const o = await r.json();
    assert.deepEqual([o.id, o.lane], ['Web', 'web']);
    assert.equal(db.outcome('Web').order, 4);
    assert.equal((await put(base, '/api/outcomes/Nope/place', { order: 0 })).status, 404);
  } finally { srv.close(); }
});


test('the events door edits and cancels a local goal and a local child, and refuses a bad intent', async () => {
  const db = open();
  const { srv, base } = await serve(db, { token: undefined });
  try {
    const g = await (await fetch(`${base}/api/goals`, { method: 'POST', body: JSON.stringify({ text: 'Ship it\n- [ ] Done when: tpyo' }) })).json();
    db.upsertTicket({ id: `${g.id}-1`, source: 'local', parent: g.id, job: 'build', title: 'child' });
    const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
    assert.equal((await post({ key: 'e1', type: 'ticket.upsert', payload: { id: g.id, body: 'Ship it\n- [ ] Done when: typo' } })).status, 201, 'a local goal is app-owned: its text can be edited');
    assert.equal((await post({ key: 'e2', type: 'ticket.upsert', payload: { id: `${g.id}-1`, blockers: [] } })).status, 201, 'a filed child can be edited');
    assert.equal((await post({ key: 'e3', type: 'ticket.upsert', payload: { id: g.id, intent: 'bogus' } })).status, 400);
    assert.equal((await post({ key: 'e4', type: 'ticket.upsert', payload: { id: g.id, intent: 'cancelled' } })).status, 201, 'a goal can be cancelled before it runs');
    const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: { build: { id: 'build', steps: [] }, review: { id: 'review', steps: [] } } });
    await ctl.tick(); await ctl.settle();
    assert.match(db.ticket(g.id).body, /typo/);
    assert.equal(db.ticket(g.id).intent, 'cancelled');
    assert.equal(db.ticket(g.id).stage, 'stopped');
  } finally { srv.close(); }
});

test('the update routes report, install and switch updates through the engine updater', async () => {
  let auto = true, ran = 0;
  const updates = { status: async () => ({ version: '0.3.0', latest: '0.3.1', available: true, auto }), run: async () => (ran++, { state: 'installed', version: '0.3.1' }), setAuto: on => (auto = on) };
  const { srv, base } = await serve(open(), { updates });
  assert.deepEqual(await (await fetch(`${base}/api/update`)).json(), { version: '0.3.0', latest: '0.3.1', available: true, auto: true });
  assert.deepEqual(await (await fetch(`${base}/api/update`, { method: 'POST' })).json(), { state: 'installed', version: '0.3.1' });
  assert.equal(ran, 1);
  const put = body => fetch(`${base}/api/update/auto`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.deepEqual(await (await put({ auto: false })).json(), { auto: false });
  assert.equal((await (await fetch(`${base}/api/update`)).json()).auto, false);
  assert.equal((await put({ auto: 'no' })).status, 400);
  srv.close();
  const bare = await serve(open());
  assert.equal((await fetch(`${bare.base}/api/update`)).status, 409);
  bare.srv.close();
});

test('POST /api/engine/restart answers 202 before it asks the engine to restart, and needs the token', async () => {
  const order = [];
  const updates = { status: async () => ({}), run: async () => ({}), setAuto: () => true, restart: () => order.push('restart') };
  const { srv, base } = await serve(open(), { updates, token: 'tok' });
  assert.equal((await fetch(`${base}/api/engine/restart`, { method: 'POST' })).status, 401);
  assert.deepEqual(order, [], 'no token, no restart');
  const r = await fetch(`${base}/api/engine/restart`, { method: 'POST', headers: { authorization: 'Bearer tok' } });
  order.push('answer');
  assert.equal(r.status, 202);
  assert.deepEqual(await r.json(), { restarting: true });
  for (let i = 0; i < 100 && order.length < 2; i++) await new Promise(ok => setTimeout(ok, 10));
  assert.deepEqual(order, ['answer', 'restart'], 'the answer reaches the caller before the restart starts');
  srv.close();
  const bare = await serve(open(), { token: 'tok' });
  assert.equal((await fetch(`${bare.base}/api/engine/restart`, { method: 'POST', headers: { authorization: 'Bearer tok' } })).status, 409);
  bare.srv.close();
});

test('GET /api/notes serves the feed entries newer than since, newest first, each with its title, sentence, picture and steps, and refuses a since that is no version', async () => {
  const e = (version, line) => ({ version, date: '2026-12-10', title: `${line} note`, sentence: line, picture: `https://example.com/${line}.svg`,
    steps: [{ target: '#stop-sign', text: 'Pick Stop sign.', until: 'click' }] });
  let feed = { entries: [e('0.11.0', 'Newest'), e('0.10.0', 'Newer'), e('0.9.0', 'Seen')] };
  const updates = { status: async () => ({}), run: async () => ({}), setAuto: () => true, notes: async () => { if (!feed) throw new Error('offline'); return feed; } };
  const { srv, base } = await serve(open(), { updates });
  try {
    const get = async q => { const r = await fetch(`${base}/api/notes${q}`); return { status: r.status, body: await r.json() }; };
    assert.deepEqual((await get('?since=0.9.0')).body.entries.map(x => x.sentence), ['Newest', 'Newer']);
    assert.deepEqual((await get('?since=0.10.0')).body.entries, [{ version: '0.11.0', date: '2026-12-10', title: 'Newest note', sentence: 'Newest',
      picture: 'https://example.com/Newest.svg', steps: [{ target: '#stop-sign', text: 'Pick Stop sign.', until: 'click' }] }]);
    assert.deepEqual((await get('')).body.entries.map(x => x.version), ['0.11.0', '0.10.0', '0.9.0']);
    assert.deepEqual((await get('?since=0.11.0')).body, { entries: [] });
    assert.equal((await get('?since=latest')).status, 400);
    feed = null;
    assert.equal((await get('?since=0.9.0')).status, 502);
  } finally { srv.close(); }
  const bare = await serve(open());
  assert.equal((await fetch(`${bare.base}/api/notes`)).status, 409);
  bare.srv.close();
});

test('GET /api/notes/pictures/:tag/:name serves a release picture as an svg with no token, and refuses a name that is no svg or bytes that are no svg', async () => {
  const files = { 'a.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>', 'b.svg': '<html><script>1</script></html>' };
  const reads = [];
  const picture = async (tag, name) => {
    reads.push(`${tag}/${name}`);
    if (!(name in files)) throw Object.assign(new Error('missing'), { status: 404 });
    if (!files[name].startsWith('<svg')) throw Object.assign(new Error('the picture is no svg'), { status: 502 });
    return Buffer.from(files[name]);
  };
  const updates = { status: async () => ({}), run: async () => ({}), setAuto: () => true, notes: async () => ({ entries: [] }), picture };
  const { srv, base } = await serve(open(), { updates, token: 'tok' });
  try {
    const r = await fetch(`${base}/api/notes/pictures/v0.32.4/a.svg`);
    assert.equal(r.status, 200, 'an <img> sends no token');
    assert.equal(r.headers.get('content-type'), 'image/svg+xml');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    assert.equal(await r.text(), files['a.svg']);
    assert.equal((await fetch(`${base}/api/notes/pictures/v0.32.4/a.svg`)).status, 200);
    assert.deepEqual(reads, ['v0.32.4/a.svg', 'v0.32.4/a.svg'], 'each call goes to the picture store, which answers from disk (tests/note-pictures.test.mjs)');
    assert.equal((await fetch(`${base}/api/notes/pictures/v0.32.4/a.png`)).status, 400);
    assert.equal((await fetch(`${base}/api/notes/pictures/..%2F..%2Fx/a.svg`)).status, 400);
    assert.equal((await fetch(`${base}/api/notes/pictures/v0.32.4/b.svg`)).status, 502);
    assert.equal((await fetch(`${base}/api/notes/pictures/v0.32.4/c.svg`)).status, 404);
    assert.equal((await fetch(`${base}/api/notes`)).status, 401, 'the feed itself still needs the token');
  } finally { srv.close(); }
  const bare = await serve(open());
  assert.equal((await fetch(`${bare.base}/api/notes/pictures/app/a.svg`)).status, 409);
  bare.srv.close();
});

test('notePicture reads a release file and refuses one that is no svg or too large', async () => {
  const { notePicture, PICTURE_MAX } = await import('../src/update.mjs');
  let asked;
  const answer = (body, status = 200) => async url => { asked = url; return new Response(body, { status }); };
  const svg = '<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>';
  assert.equal(String(await notePicture('app', 'n.svg', { repo: 'o/r', fetchImpl: answer(svg) })), svg);
  assert.equal(asked, 'https://github.com/o/r/releases/download/app/n.svg');
  await assert.rejects(notePicture('app', 'n.svg', { repo: 'o/r', fetchImpl: answer('<html></html>') }), /no svg/);
  await assert.rejects(notePicture('app', 'n.svg', { repo: 'o/r', fetchImpl: answer(`<svg>${' '.repeat(PICTURE_MAX)}</svg>`) }), /512 KB/);
  await assert.rejects(notePicture('app', 'n.svg', { repo: 'o/r', fetchImpl: answer('', 404) }), e => e.status === 404);
});

test('GET /api/tickets/:id/ci reads the pull request a ticket made and its checks; no pull request answers null; no GitHub is 501', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', rank: 1, repo: 'r' });
  db.upsertTicket({ id: 'T-2', source: 't', rank: 1, repo: 'r' });
  db.startRun({ id: 'run1', ticket: 'T-1', job: 'build' });
  db.setPr('run1', 28);
  const asked = [];
  const githubFor = t => ({ view: async n => { asked.push([t.id, n]); return { state: 'OPEN', url: 'https://github.com/o/r/pull/28', mergeStateStatus: 'BLOCKED', statusCheckRollup: [
    { name: 'test (22)', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://x/1', startedAt: '2026-12-28T10:00:00Z', completedAt: '2026-12-28T10:04:30Z' }, { name: 'ci', status: 'IN_PROGRESS', conclusion: '', detailsUrl: 'https://x/2', startedAt: '2026-12-28T10:01:00Z', completedAt: '0001-01-01T00:00:00Z' }, { context: 'legacy', state: 'SUCCESS', startedAt: '', completedAt: undefined }] }; } });
  const { srv, base } = await serve(db, { githubFor });
  const first = await (await fetch(`${base}/api/tickets/T-1/ci`)).json();
  assert.equal(first.ci, 'unknown'); assert.equal(first.ci_filling, true); assert.equal(first.pr, 28);
  for (let i = 0; i < 50 && !asked.length; i++) await new Promise(ok => setTimeout(ok, 10));
  await new Promise(ok => setTimeout(ok, 20));
  const ci = await (await fetch(`${base}/api/tickets/T-1/ci`)).json();
  assert.deepEqual(asked, [['T-1', 28]]);
  assert.equal(ci.pr, 28);
  assert.equal(ci.ci, 'pending');
  assert.deepEqual(ci.checks.map(c => [c.name, c.conclusion]), [['test (22)', 'success'], ['ci', null], ['legacy', 'success']]);
  assert.deepEqual(ci.checks.map(c => [c.started, c.completed]), [['2026-12-28T10:00:00.000Z', '2026-12-28T10:04:30.000Z'], ['2026-12-28T10:01:00.000Z', null], [null, null]]);
  assert.deepEqual(await (await fetch(`${base}/api/tickets/T-2/ci`)).json(), { pr: null });
  assert.equal((await fetch(`${base}/api/tickets/NOPE/ci`)).status, 404);
  srv.close();
  const bare = await serve(db);
  assert.equal((await fetch(`${bare.base}/api/tickets/T-1/ci`)).status, 501);
  bare.srv.close();
});

test('PUT /api/tickets/:id/blockers puts and takes off blockers through the tracker; a loop is refused', async () => {
  const db = open();
  for (const id of ['B-1', 'B-2', 'B-3']) db.upsertTicket({ id, source: 't', job: 'build' });
  const calls = [];
  const tracker = { block: async (a, b) => calls.push(['block', a, b]), unblock: async (a, b) => calls.push(['unblock', a, b]) };
  const { srv, base } = await serve(db, { tracker });
  const put = (id, b) => fetch(`${base}/api/tickets/${id}/blockers`, { method: 'PUT', body: JSON.stringify(b) });
  const r = await put('B-2', { add: ['B-1'] });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).blockers, ['B-1']);
  assert.deepEqual(calls, [['block', 'B-1', 'B-2']]);
  assert.equal((await put('B-1', { add: ['B-2'] })).status, 400, 'B-2 already waits on B-1');
  assert.equal((await put('B-3', { add: ['B-3'] })).status, 400, 'a ticket cannot wait on itself');
  assert.equal((await put('B-3', { add: ['NO'] })).status, 400);
  assert.equal((await put('NO', { add: ['B-1'] })).status, 404);
  assert.deepEqual((await (await put('B-2', { remove: ['B-1'] })).json()).blockers, []);
  assert.deepEqual(calls.at(-1), ['unblock', 'B-1', 'B-2']);
  srv.close();
});

test('a ticket lists the new outcomes it filed, not the one it only extended', async () => {
  let clock = 1000;
  const db = open(':memory:', { now: () => clock });
  for (const id of ['SRC-1', 'TOP-1']) db.upsertTicket({ id, source: 't' });
  db.addEntry({ ticket: 'TOP-1', kind: 'note', key: 'old', body: { text: 'filed long ago' } });
  clock = 10_000_000;
  db.upsertTicket({ id: 'NEW-1', source: 't', parent: 'TOP-1' });
  db.addEntry({ ticket: 'SRC-1', kind: 'made', key: 'outcome:SRC-1#filing-1:0:outcome', body: { id: 'TOP-1' } });
  db.addEntry({ ticket: 'TOP-1', kind: 'made', key: 'outcome:SRC-1#filing-1:0:c0:outcome', body: { id: 'NEW-1' } });
  const { srv, base } = await serve(db);
  const t = await (await fetch(`${base}/api/tickets/SRC-1`)).json();
  assert.deepEqual(t.filed.map(f => f.id), ['NEW-1']);
  assert.deepEqual((await (await fetch(`${base}/api/tickets/TOP-1`)).json()).filed, []);
  srv.close();
});

const PROXY = { logins: ['Ann@corp'], origin: 'https://engine.example.net' };
const viaProxy = (port, path, headers, method = 'GET', body) => new Promise(ok => {
  const q = httpRequest({ port, host: '127.0.0.1', path, method, headers }, res => { let d = ''; res.on('data', c => { d += c; }); res.on('end', () => ok({ status: res.statusCode, body: d })); });
  q.end(body);
});

test('a proxied request with no login, or a login not on the list, gets 403 for the page and every API path, and no token', async () => {
  const web = mkdtempSync(join(tmpdir(), 'of-web-'));
  writeFileSync(join(web, 'index.html'), '<html><head></head><body>x</body></html>');
  const { srv } = await serve(open(), { token: 'secret-token', web, proxy: PROXY });
  const port = srv.address().port, host = 'engine.example.net';
  const bad = [{ host }, { host, 'tailscale-user-login': 'bob@corp' }, { host: `localhost:${port}`, 'x-forwarded-for': '1.2.3.4' },
    { host, 'tailscale-user-login': 'bob@corp', authorization: 'Bearer secret-token' }];
  for (const headers of bad) for (const path of ['/', '/api/version', '/api/tickets']) {
    const r = await viaProxy(port, path, headers);
    assert.equal(r.status, 403, `${path} ${JSON.stringify(headers)}`);
    assert.ok(!r.body.includes('secret-token'));
  }
  const none = await serve(open(), { token: 'secret-token', web });
  const r = await viaProxy(none.srv.address().port, '/', { host, 'tailscale-user-login': 'ann@corp' });
  assert.equal(r.status, 403, 'an empty list allows nobody');
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 200, 'this machine is served as before');
  none.srv.close(); srv.close();
});

test('a request Funnel marks as public gets 403 even with an allowed login', async () => {
  const { srv } = await serve(open(), { token: 's', proxy: PROXY });
  const port = srv.address().port;
  const h = { host: 'engine.example.net', 'tailscale-user-login': 'ann@corp', authorization: 'Bearer s' };
  assert.equal((await viaProxy(port, '/api/tickets', h)).status, 200);
  assert.equal((await viaProxy(port, '/api/tickets', { ...h, 'tailscale-funnel-request': '?1' })).status, 403);
  srv.close();
});

test('an allowed login on the configured https address reads and writes, and a write from any other origin is refused', async () => {
  const db = open();
  const { srv } = await serve(db, { token: 's', proxy: PROXY });
  const port = srv.address().port;
  const h = { host: 'engine.example.net', 'tailscale-user-login': 'ANN@corp', authorization: 'Bearer s', 'content-type': 'application/json' };
  const read = await viaProxy(port, '/api/tickets', { ...h, origin: 'https://engine.example.net' });
  assert.equal(read.status, 200);
  const ev = key => JSON.stringify({ key, source: 'ui', type: 'note', ticket: 'X', payload: { text: 'hi' } });
  db.upsertTicket({ id: 'X', source: 't', job: 'build' });
  const write = (origin, key) => viaProxy(port, '/api/events', { ...h, origin }, 'POST', ev(key));
  assert.equal((await write('https://engine.example.net', 'w1')).status, 201);
  assert.equal((await write('http://engine.example.net', 'w2')).status, 403);
  assert.equal((await write('https://other.example.net', 'w3')).status, 403);
  assert.equal((await viaProxy(port, '/api/tickets', { ...h, host: 'other.example.net' })).status, 403);
  srv.close();
});

test('a live update to a stream window that already closed never stops the engine', async () => {
  const { srv, base } = await serve(open());
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
  await r.body.getReader().read(); // the retry line: the window is registered
  const errors = [];
  const onFault = e => errors.push(e);
  process.on('uncaughtException', onFault);
  try {
    srv.close(); // ends every window, whose close event has not fired yet
    srv.changed();
    await new Promise(res => setTimeout(res, 50));
  } finally { process.off('uncaughtException', onFault); ac.abort(); }
  assert.deepEqual(errors.map(e => e.code), []);
});

test('POST /api/tickets/:id/restart files a new ticket for a done ticket, only with a note that says what is missing', async () => {
  const db = open();
  db.upsertTicket({ id: 'D-1', source: 't', job: 'build' });
  db.setIntent('D-1', 'closed');
  const { srv, base } = await serve(db);
  const post = b => fetch(`${base}/api/tickets/D-1/restart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  assert.equal(db.ticket('D-1').stage, 'done');
  assert.equal((await post({})).status, 409, 'no note, no restart');
  assert.equal((await post({ note: 'The live load on the production machine is not done.' })).status, 200);
  const adapters = { tracker: local({ db }) };
  await apply(db, adapters);
  await apply(db, adapters);
  assert.equal(db.ticket('D-1').stage, 'done', 'a done ticket stays done');
  const made = db.tickets().filter(t => t.id !== 'D-1');
  assert.equal(made.length, 1, 'one new linked ticket');
  assert.match(made[0].body, /Follows D-1[\s\S]*live load/);
  srv.close();
});

test('GET / on the engine returns index.html as it is, with no token in the page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-web-'));
  const html = '<html><head></head><body>hi</body></html>';
  writeFileSync(join(dir, 'index.html'), html);
  const { srv, base } = await serve(open(), { web: dir, token: 'sekret-page-token' });
  try {
    const page = await (await fetch(`${base}/`)).text();
    assert.equal(page, html);
    assert.ok(!page.includes('of-token') && !page.includes('sekret-page-token'));
  } finally { srv.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an answer keeps card and by only when the owner pressed a page or file card on a real question', async () => {
  const db = open();
  const { srv, base } = await serve(db, { token: 's' });
  const post = (id, body) => fetch(`${base}/api/tickets/${id}/answer`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: JSON.stringify(body) });
  const mk = id => { db.upsertTicket({ id, source: 't' }); ask(db, id, { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'Fine?', choices: ['Yes', 'No'] }); };
  const cases = { 'R-page': { by: 'owner', card: 'page' }, 'R-file': { by: 'owner', card: 'file' }, 'R-old': { by: 'owner' }, 'R-sup': { card: 'page' }, 'press-test': { by: 'owner', card: 'page' }, 'planted-pages': { by: 'owner', card: 'file' } };
  for (const id of Object.keys(cases)) { mk(id); assert.equal((await post(id, { round: 1, choice: 'Yes', ...cases[id] })).status, 201); }
  await apply(db);
  const body = id => db.entries(id, 'answer')[0]?.body ?? assert.fail(`no answer for ${id}`);
  assert.deepEqual([body('R-page').by, body('R-page').card], ['owner', 'page'], 'the page card');
  assert.deepEqual([body('R-file').by, body('R-file').card], ['owner', 'file'], 'the file card');
  assert.deepEqual([body('R-old').by, 'card' in body('R-old')], ['owner', false], 'the old card stores no card');
  for (const id of ['R-sup', 'press-test', 'planted-pages']) assert.deepEqual([('by' in body(id)), ('card' in body(id))], [false, false], `${id} does not count`);
  srv.close();
});

test('a pause set with POST /api/config keeps who, when and why, shows them on /api/config and /api/stats, and ends with the pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-pauserec-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 1 }));
  const db = open();
  const { srv, base } = await serve(db, { ...LANES, configFile: file });
  try {
    const post = body => fetch(`${base}/api/config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const r1 = await post({ paused: true, by: 'ana', why: 'rotating keys' }); assert.equal(r1.status, 200, await r1.text());
    const cfg = await (await fetch(`${base}/api/config`)).json(), stats = await (await fetch(`${base}/api/stats`)).json();
    for (const [a, b] of [[cfg.pauses, 'config'], [stats.pauses, 'stats']]) assert.deepEqual([b, a.length, a[0].who, a[0].why], [b, 1, 'ana', 'rotating keys']);
    assert.ok(cfg.pauses[0].at > 0);
    assert.equal(db.alarmRows().filter(r => r.key === 'pause:owner' && r.count > 0).length, 1);
    await post({ paused: false });
    assert.deepEqual((await (await fetch(`${base}/api/config`)).json()).pauses, []);
  } finally { srv.close(); }
});

test('GET /api/tickets/:id/ci stays within 100 ms while GitHub is slow, sends the held copy marked stale and fills in', async () => {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', rank: 1, repo: 'r' });
  db.startRun({ id: 'run1', ticket: 'T-1', job: 'build' });
  db.setPr('run1', 28);
  let delay = 0, asks = 0;
  const githubFor = () => ({ view: async () => { asks++; await new Promise(ok => setTimeout(ok, delay)); return { state: 'OPEN', url: 'u', statusCheckRollup: [{ name: 'a', status: 'COMPLETED', conclusion: 'SUCCESS' }] }; } });
  const { srv, base } = await serve(db, { githubFor });
  const timed = async () => { const at = performance.now(); const j = await (await fetch(`${base}/api/tickets/T-1/ci`)).json(); return [j, performance.now() - at]; };
  try {
    const [first, ms1] = await timed();
    assert.equal(first.ci_filling, true); assert.ok(ms1 < 100, `first ${ms1}`);
    await new Promise(ok => setTimeout(ok, 50));
    delay = 1500;
    const [held, ms2] = await timed();
    assert.equal(held.ci, 'pass'); assert.ok(ms2 < 100, `held ${ms2}`);
    assert.equal(held.at, undefined);
  } finally { srv.close(); }
});
