import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';
import { openQuestion } from '../src/router.mjs';
import { loadConfig } from '../src/config.mjs';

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
  for (let i = 0; i < 3; i++) db.startRun({ id: `r${i}`, ticket: `T-${i}`, job: 'build' }); // one open run per ticket
  const runs = await fetch(`${base}/api/runs?limit=1`);
  assert.equal(runs.headers.get('x-total-count'), '3');
  assert.equal((await runs.json()).length, 1);
  srv.close();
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
  assert.equal((await fetch(`${base}/api/events`, { method: 'POST', headers: { origin: base }, body: ev })).status, 200);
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
  for (let i = 0; i < 10; i++) { t = i * 1000; db.startRun({ id: `d${i}`, ticket: 'A', job: 'build', lane: 'main' }); t += (i + 1) * 10; db.moveRun(`d${i}`, ['running','waiting'], 'done'); }
  db.startRun({ id: 'live', ticket: 'C', job: 'build', lane: 'main' });
  const { srv, base } = await serve(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], pools: [{ id: 'audits', jobs: ['audit'], slots: 1 }] });
  const s = await (await fetch(`${base}/api/stats`)).json();
  assert.deepEqual(s.stages, { done: 2, running: 1 }); // C has a live run, so it is running
  assert.deepEqual(s.lanes, [{ id: 'main', used: 1, slots: 2 }, { id: 'audits', used: 0, slots: 1 }]);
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
  db.startRun({ id: 'r1', ticket: 'ABC-2', job: 'build', lane: 'web' }); db.setStage('ABC-2', 'running');
  const { srv, base } = await serve(db, LANES);
  try {
    assert.deepEqual(await (await fetch(`${base}/api/lanes`)).json(), { key: 'repo',
      lanes: [{ id: 'web', values: ['web-app'], slots: 2, used: 1, mode: 'live' }, { id: 'rest', values: [], slots: 1, used: 0, mode: 'live', catchAll: true }],
      pools: [{ id: 'checks', jobs: ['review'], slots: 1, used: 0, mode: 'live' }] });
  } finally { srv.close(); }
});

test('PUT /api/lanes saves the config file, keeps a lane mode, and refuses a duplicate value or mixed key kinds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-lanes-'));
  const file = join(dir, 'outcome-factory.json');
  writeFileSync(file, JSON.stringify({ slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2, mode: 'plan-only' }, { id: 'rest', catchAll: true, slots: 1 }] }));
  const { srv, base } = await serve(open(), { ...LANES, configFile: file });
  try {
    const body = { key: 'team', lanes: [{ id: 'web', values: ['ABC'], slots: 3 }, { id: 'rest', values: [], slots: 1, catchAll: true }], pools: [{ id: 'checks', jobs: ['review', 'triage'], slots: 2 }] };
    const r = await put(base, '/api/lanes', body);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).key, 'team');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved.lanes, [{ id: 'web', key: 'team', values: ['ABC'], slots: 3, mode: 'plan-only' }, { id: 'rest', catchAll: true, slots: 1 }]);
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

test('PUT /api/outcomes/:id/place sets the order and refuses a wave; tickets carry lane, order and team', async () => {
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
    assert.equal((await put(base, '/api/outcomes/ABC-1/place', { wave: 2, order: 0 })).status, 400);
    assert.equal((await put(base, '/api/outcomes/ABC-1/place', { order: 1.5 })).status, 400);
    assert.equal((await put(base, '/api/outcomes/ABC-1/place', {})).status, 400);
    assert.equal((await put(base, '/api/outcomes/XYZ-9/place', { order: 0 })).status, 404);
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
  assert.equal((await r.json()).stage, 'ready');
  assert.equal((await post('S-1')).status, 409);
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

test('a typed answer is recorded through the answer route with no agent in between', async () => {
  const db = open();
  db.upsertTicket({ id: 'A-1', source: 't' });
  ask(db, 'A-1', { suggestion: 'yes', evidence: 'a test', text: 'Which colour?', choices: ['Blue', { label: 'Green', description: 'darker' }] });
  const { srv, base } = await serve(db, { token: 's' });
  const post = (id, body) => fetch(`${base}/api/tickets/${id}/answer`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: JSON.stringify(body) });
  assert.equal((await post('NO', { round: 1, choice: 'Blue' })).status, 404);
  assert.equal((await post('A-1', { round: 2, choice: 'Blue' })).status, 409, 'no question in that round');
  assert.equal((await post('A-1', { round: 1, choice: 'Red' })).status, 400, 'a choice the question does not offer');
  assert.equal((await post('A-1', { round: 1 })).status, 400, 'neither a choice nor text');
  const r = await post('A-1', { round: 1, choice: 'Green', text: 'and a thin border' });
  assert.equal(r.status, 201);
  assert.deepEqual(await r.json(), { round: 1, added: true });
  const a = db.entries('A-1', 'answer');
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].round, a[0].body.choice, a[0].body.text], [1, 'Green', 'and a thin border']);
  assert.equal(db.pendingEvents().length, 0, 'no note for an agent to read');
  assert.equal(openQuestion(db, 'A-1'), null);
  const again = await post('A-1', { round: 1, choice: 'Blue' });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { round: 1, added: false });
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

test('/api/next and /why follow the controller: a lane that is off, plan-only or paused starts nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-sched-'));
  const file = join(dir, 'outcome-factory.json');
  const cfg = { slots: 3, lanes: [{ id: 'web', key: 'repo', values: ['web-app'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }] };
  writeFileSync(file, JSON.stringify(cfg));
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'build', repo: 'web-app', stage: 'ready' });
  const { srv, base } = await serve(db, { ...JSON.parse(JSON.stringify(cfg)), configFile: file });
  const next = async () => (await (await fetch(`${base}/api/next`)).json()).map(x => x.ticket);
  const why = async () => (await (await fetch(`${base}/api/tickets/ABC-1/why`)).json()).why;
  // Going live from another mode needs the cutover gate; this config has no incumbent file, so the way back to live is forced.
  const setLane = mode => fetch(`${base}/api/lanes/web`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode, ...(mode === 'live' ? { force: true } : {}) }) });
  try {
    assert.deepEqual(await next(), ['ABC-1']);
    assert.match(await why(), /starts next in web/);
    for (const mode of ['plan-only', 'off']) {
      assert.equal((await setLane(mode)).status, 200);
      assert.deepEqual(await next(), []);
      assert.match(await why(), new RegExp(`web is ${mode}`));
    }
    assert.equal((await setLane('live')).status, 200);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), paused: true }));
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
  assert.deepEqual([r.status, r.headers.get('content-type'), r.headers.get('cache-control'), await r.text()], [200, 'text/html', 'no-cache', 'page 1']);
  // A new page version installed while the engine runs: its scripts wait for the next page load, so one load never mixes two.
  rmSync(join(dir, 'current')); symlinkSync(join(dir, '2'), join(dir, 'current'));
  assert.equal(await (await fetch(`${base}/app.js`)).text(), 'js 1');
  assert.equal(await (await fetch(`${base}/`)).text(), 'page 2');
  assert.equal(await (await fetch(`${base}/app.js`)).text(), 'js 2');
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

test('the ticket and run lists take since and return only the rows changed after it', async () => {
  const db = open();
  for (const id of ['T-1', 'T-2', 'T-3']) db.upsertTicket({ id, source: 't' });
  db.startRun({ id: 'r1', ticket: 'T-1', job: 'build' });
  const { srv, base } = await serve(db);
  try {
    const get = async path => { const r = await fetch(`${base}${path}`); return { total: r.headers.get('x-total-count'), rows: await r.json() }; };
    const all = await get('/api/tickets');
    const last = Math.max(...all.rows.map(t => t.change), ...(await get('/api/runs')).rows.map(r => r.change));
    assert.ok(Number.isInteger(last) && last > 0);
    assert.deepEqual(await get(`/api/tickets?since=${last}`), { total: '0', rows: [] });
    db.upsertTicket({ ...db.ticket('T-2'), title: 'new title' });
    db.moveRun('r1', ['running'], 'done');
    const tickets = await get(`/api/tickets?since=${last}`);
    // T-1 changed too: its run ended, and the move wrote its stage.
    assert.deepEqual([tickets.total, tickets.rows.map(t => [t.id, t.title])], ['2', [['T-2', 'new title'], ['T-1', null]]]);
    assert.ok(tickets.rows[0].change > last && 'explain' in tickets.rows[0]);
    const runs = await get(`/api/runs?since=${last}`);
    assert.deepEqual([runs.total, runs.rows.map(r => [r.id, r.state])], ['1', [['r1', 'done']]]);
    assert.equal((await fetch(`${base}/api/runs?since=x`)).status, 400);
  } finally { srv.close(); }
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

test('the engine at boot always runs with a token and keeps it in the claim file', async () => {
  const src = readFileSync(join(root, 'bin/of.mjs'), 'utf8');
  assert.match(src, /process\.env\.OF_TOKEN \|\| newToken\(\)/);
  assert.match(src, /claim\(\{ port: bound, version: VERSION, token \}\)/);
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
  assert.equal((await post({ key: 'f3', source: 'linear', type: 'note', ticket: 'X', payload: { text: 'hi' } })).status, 200);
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

test('a ticket reads the same in the list, the detail and the stream: lane is the computed lane, run_lane the run stamp', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 'x', title: 't', repo: 'web-app', team: 'ABC', lane: 'stamp' });
  const { srv, base } = await serve(db, LANES);
  try {
    const list = (await (await fetch(`${base}/api/tickets`)).json()).find(t => t.id === 'ABC-1');
    const one = await (await fetch(`${base}/api/tickets/ABC-1`)).json();
    assert.equal(list.lane, 'web');
    assert.equal(list.run_lane, 'stamp');
    for (const k of ['lane', 'run_lane', 'order', 'explain']) assert.deepEqual(one[k], list[k], k);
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

test('GET /api/outcomes lists the heads with state, lines, rounds and children; GET /api/outcomes/:id reads one and 404s on a child', async () => {
  const db = open();
  db.upsertTicket({ id: 'ABC-1', source: 't', job: 'review', repo: 'web-app', body: '## Done when\n- [ ] it works' });
  db.upsertTicket({ id: 'ABC-2', source: 't', job: 'build', parent: 'ABC-1', outcome: 'ABC-1' });
  db.upsertTicket({ id: 'ABC-3', source: 't', job: 'review', repo: 'web-app' });
  const { srv, base } = await serve(db, LANES);
  try {
    const list = await (await fetch(`${base}/api/outcomes`)).json();
    assert.deepEqual(list.map(o => o.id).sort(), ['ABC-1', 'ABC-3']);
    const one = list.find(o => o.id === 'ABC-1');
    assert.equal(one.lane, 'web');
    assert.equal(typeof one.order, 'number');
    assert.equal(one.rounds, 0);
    assert.deepEqual(one.children, { total: 1, done: 0, ids: ['ABC-2'] });
    assert.deepEqual((await (await fetch(`${base}/api/outcomes/ABC-1`)).json()).children.ids, ['ABC-2']);
    assert.equal((await fetch(`${base}/api/outcomes/ABC-2`)).status, 404);
    assert.equal((await fetch(`${base}/api/outcomes/NOPE-1`)).status, 404);
  } finally { srv.close(); }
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
  assert.equal(events(), before, 'no wake-only event is written');
  srv.close();
});
