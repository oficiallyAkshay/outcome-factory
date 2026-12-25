import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { githubHook } from '../adapters/github.mjs';
const fromGithub = (event, body, opts) => githubHook(opts).event(body, { headers: { 'x-github-event': event } });
import { createApi } from '../src/api.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const clock = () => { let t = 1000; const f = () => ++t; f.jump = ms => (t += ms); return f; };
const T = (id, o = {}) => ({ id, source: 'test', job: 'ship', outcome: id, ...o });

function waitingBoard({ recheck } = {}) {
  const now = clock();
  const db = open(':memory:', { now });
  let merged = false, checks = 0;
  const waits = { merged: Object.assign(() => { checks++; return merged; }, { wake: ['pr.merged'] }) };
  const runbooks = { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, runbooks, waits, ...(recheck !== undefined && { recheck }) });
  db.upsertTicket(T('A-1'));
  db.upsertTicket(T('B-1'));
  return { db, c, now, checks: () => checks, merge: () => { merged = true; } };
}
const turn = async c => { await c.tick(); await c.settle(); };

test('a waiting run wakes only on the event its wait names', async () => {
  const { db, c, checks, merge } = waitingBoard();
  await turn(c);
  assert.equal(checks(), 2, 'each run checks its wait once');
  assert.deepEqual(db.runsIn('waiting').map(r => r.ticket).sort(), ['A-1', 'B-1']);
  await turn(c); await turn(c);
  assert.equal(checks(), 2, 'a tick with no event relaunches no waiting run');
  db.addEvent({ key: 'c1', source: 'github', type: 'check.finished', ticket: 'A-1', payload: {} });
  await turn(c);
  assert.equal(checks(), 2, 'an event the wait does not name wakes nothing');
  merge();
  db.addEvent({ key: 'm1', source: 'github', type: 'pr.merged', ticket: 'A-1', payload: {} });
  await turn(c);
  assert.equal(checks(), 3, 'only the run whose event arrived is checked');
  assert.equal(db.runsOf('A-1')[0].state, 'done');
  assert.equal(db.runsOf('B-1')[0].state, 'waiting');
});

// Live 2026-12-22: two pull requests changed the same line; the first merged, and the second, now in conflict, ran no checks, so no
// event of its own came, and its merge wait slept until the recheck. A merge in a repository wakes every merge wait of that repository.
test('a merge in a repository wakes the merge waits of the other tickets of that repository, and of no other', async () => {
  for (const [other, woken] of [['app', true], ['site', false]]) {
    const { db, c, checks } = waitingBoard();
    db.upsertTicket(T('A-1', { repo: 'app' }));
    db.upsertTicket(T('B-1', { repo: other }));
    await turn(c);
    assert.equal(checks(), 2, 'each run checks its wait once');
    db.addEvent({ key: 'm1', source: 'engine', type: 'pr.merged', ticket: 'A-1', payload: {} }, { handled: true });
    await turn(c);
    assert.equal(checks(), woken ? 4 : 3, woken ? 'B-1 in the same repository is checked again' : 'B-1 in another repository is not');
  }
});

test('the merge wait records the merge as an event on its ticket', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('A-1', { repo: 'app' }));
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'ship' });
  db.meta('pr:A-1#1', '7');
  const github = { pr: async () => ({ state: 'merged', conflicting: false, behind: false, checks: { pending: [], failing: [], cancelled: [] }, branch: null, head: 'h' }) };
  const { waits } = builtins({ github });
  assert.equal(await waits['github.pr.merged']({ db, run: 'A-1#1', ticket: db.ticket('A-1'), outputs: {} }), true);
  assert.ok(db.eventSeen('A-1', 0, ['pr.merged']), 'a pr.merged event is stored on A-1');
});

// Live 2026-12-22: the host's auto-merge merged a green pull request in seconds, but no event names the ticket after a merge, so its run
// sat at the merge step until the 10-minute recheck before it wrote its report. A wait that expects the host to merge soon says so.
test('a wait that expects a merge soon is read again after a minute, not at the slow recheck', async () => {
  const now = clock();
  const db = open(':memory:', { now });
  let reads = 0;
  const waits = { merged: Object.assign(ctx => { reads++; ctx.soon = 60_000; return false; }, { wake: ['pr.merged'] }) };
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 1 }], slots: 1, runbooks: { ship: { id: 'ship', steps: [{ id: 'merge', kind: 'wait', until: 'merged' }] } }, waits, recheck: 600_000 });
  db.upsertTicket(T('A-1'));
  await turn(c);
  assert.equal(reads, 1);
  now.jump(60_000);
  await turn(c);
  assert.equal(reads, 2, 'read again after a minute');
});

test('the merge wait of an armed and green pull request names its grace as the next deadline, with no timer that repeats', async () => {
  const db = open(':memory:');
  db.upsertTicket(T('A-1', { repo: 'app' }));
  db.startRun({ id: 'A-1#1', ticket: 'A-1', job: 'ship' });
  db.meta('pr:A-1#1', '7');
  const pr = { state: 'open', conflicting: false, behind: false, checks: { pending: [], failing: [], cancelled: [] }, branch: 'b', head: 'h' };
  const github = { pr: async () => pr, mergeIfReady: async () => 'waiting' };
  const { waits } = builtins({ github });
  const green = { db, run: 'A-1#1', ticket: db.ticket('A-1'), outputs: { arm: 'armed' } };
  assert.equal(await waits['github.pr.merged'](green), false);
  assert.ok(green.soon > 9 * 60_000 && green.soon <= 10 * 60_000, `${green.soon}`);
  const pending = { db, run: 'A-1#1', ticket: db.ticket('A-1'), outputs: { arm: 'armed' } };
  pr.checks = { pending: ['test'], failing: [], cancelled: [] };
  await waits['github.pr.merged'](pending);
  assert.ok(pending.soon > 50 * 60_000, 'checks that still run wake it by their own event: only the hour is left');
});

test('a wait no event woke is checked again after the slow fallback', async () => {
  const { c, now, checks } = waitingBoard({ recheck: 60_000 });
  await turn(c);
  await turn(c);
  assert.equal(checks(), 2);
  now.jump(60_000);
  await turn(c);
  assert.equal(checks(), 4);
});

test('the GitHub waits name the events that wake them', () => {
  const { waits } = builtins({});
  assert.deepEqual(waits['github.pr.merged'].wake, ['pr.merged', 'check.finished']);
});

test('a GitHub event finds its ticket in a branch named by ticket', () => {
  const pr = (ref, title = 'Build it') => ({ action: 'closed', repository: { full_name: 'acme/app' },
    pull_request: { merged: true, number: 3, head: { ref }, title } });
  assert.equal(fromGithub('pull_request', pr('of/goal-7')).ticket, 'goal-7');
  assert.equal(fromGithub('pull_request', pr('work/ENG-12'), { prefix: 'work/' }).ticket, 'ENG-12');
  assert.equal(fromGithub('pull_request', pr('of/run-171', 'no id here'), { prefix: 'of/' }).ticket, 'run-171');
  assert.equal(fromGithub('pull_request', pr('eng-12-fix-login')).ticket, 'ENG-12');
});

// Read server-sent events until `enough` says so; gives [{ event, data }].
async function readStream(base, act, enough) {
  const ac = new AbortController();
  const r = await fetch(`${base}/api/stream`, { signal: ac.signal });
  const reader = r.body.getReader();
  const seen = [];
  let buf = '';
  setTimeout(act, 20);
  while (!enough(seen)) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const parts = buf.split('\n\n'); buf = parts.pop();
    for (const p of parts) {
      const ev = /^event: (.+)$/m.exec(p)?.[1];
      if (ev) seen.push({ event: ev, data: JSON.parse(/^data: (.+)$/m.exec(p)[1]) });
    }
  }
  ac.abort();
  return seen;
}

test('the stream pushes each committed change, entries included, and nothing that rolled back', async () => {
  const db = open(':memory:', { now: clock() });
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  // No timer reads the database: with no change, the stream's queries never run.
  const prepare = db.raw.prepare.bind(db.raw);
  let reads = 0;
  db.raw.prepare = sql => { if (/^SELECT \* FROM (tickets|steps|entries) WHERE change >/.test(sql)) reads++; return prepare(sql); };
  const seen = await readStream(`http://127.0.0.1:${srv.address().port}`, () => {
    try { db.tx(() => { db.upsertTicket(T('GONE')); throw new Error('roll back'); }); } catch {}
    db.upsertTicket(T('A-1'));
    db.addEntry({ ticket: 'A-1', kind: 'note', body: { text: 'hello' }, key: 'n1' });
  }, s => s.some(e => e.event === 'entry'));
  assert.ok(seen.some(e => e.event === 'ticket' && e.data.id === 'A-1'));
  assert.deepEqual(seen.find(e => e.event === 'entry').data.body, { text: 'hello' });
  assert.ok(!seen.some(e => e.data.id === 'GONE' || e.data.ticket === 'GONE'));
  const before = reads;
  await new Promise(r => setTimeout(r, 1200));
  assert.equal(reads, before, 'an idle stream reads nothing');
  srv.closeAllConnections(); srv.close();
});

test('a heartbeat that only renews the claim is no change for the stream; a takeover is one', () => {
  const now = clock(), db = open(':memory:', { now });
  db.upsertTicket(T('A-1'));
  db.startRun({ id: 'r1', ticket: 'A-1', job: 'ship', ttl: 1, owner: 'o' });
  const epoch = db.run('r1').epoch, top = () => db.topChange('runs');
  const before = top();
  assert.equal(db.renewClaim('r1', epoch, 1), true);
  assert.equal(top(), before);
  now.jump(100);
  assert.equal(db.claim('r1', { owner: 'p', ttl: 60_000 }), true);
  assert.ok(top() > before);
});

test('a write from another process wakes the engine at once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-wake-'));
  const engine = open(join(dir, 'work.db'));
  const cli = open(join(dir, 'work.db')); // the command line, a job or another process on the same database
  const woke = [], changed = [];
  engine.on('event', () => woke.push(1));
  engine.on('change', k => changed.push(k));
  await new Promise(r => setTimeout(r, 100)); // the file watch arms
  cli.addEvent({ key: 'g1', source: 'cli', type: 'goal', ticket: null, payload: {} });
  const until = Date.now() + 3000;
  while (!woke.length && Date.now() < until) await new Promise(r => setTimeout(r, 20));
  assert.ok(woke.length, 'the engine wakes without its timer');
  assert.ok(changed.length, 'the stream reads again');
  // The engine's own writes do not wake itself again.
  woke.length = 0;
  engine.addEvent({ key: 'g2', source: 'ui', type: 'goal', ticket: null, payload: {} });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(woke.length, 1);
  engine.close(); cli.close();
  rmSync(dir, { recursive: true, force: true });
});

test('reading a note runs beside the tick, not inside it', async () => {
  const db = open(':memory:', { now: clock() });
  let release;
  const reading = new Promise(r => (release = r));
  const interpret = async () => { await reading; return { kind: 'note', text: 'seen' }; };
  const c = createController(db, { adapters: { agent: { interpret } }, runbooks: {} });
  db.upsertTicket(T('A-1'));
  db.addEvent({ key: 'n1', source: 'chat', type: 'note', ticket: 'A-1', payload: { text: 'how is it going?' } });
  let guardTimer;
  const ticked = await Promise.race([c.tick().then(() => 'ticked'), new Promise(r => { guardTimer = setTimeout(() => r('stuck'), 500); })]);
  clearTimeout(guardTimer);
  assert.equal(ticked, 'ticked', 'the tick does not wait for the agent');
  await c.tick();
  assert.equal(db.pendingEvents().length, 1, 'the note is handled once it is read, and read only once');
  let woke = 0;
  db.on('event', () => woke++);
  release();
  await c.settle();
  assert.equal(woke, 1, 'a read note wakes the controller');
  assert.equal(db.pendingEvents().length, 0);
  assert.equal(db.entries('A-1', 'note').length, 1);
});

// Read events (with ids) from a stream, opened with the given headers, until `enough`.
async function readIds(url, headers, act, enough) {
  const ac = new AbortController();
  const r = await fetch(url, { headers, signal: ac.signal });
  const reader = r.body.getReader();
  const seen = [];
  let buf = '';
  if (act) setTimeout(act, 20);
  while (!enough(seen)) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    const parts = buf.split('\n\n'); buf = parts.pop();
    for (const p of parts) {
      const ev = /^event: (.+)$/m.exec(p)?.[1];
      if (ev) seen.push({ id: Number(/^id: (.+)$/m.exec(p)[1]), event: ev, data: JSON.parse(/^data: (.+)$/m.exec(p)[1]) });
    }
  }
  ac.abort();
  return seen;
}

test('a stream that reconnects with Last-Event-ID gets every change it missed, steps, entries and drags included', async () => {
  const db = open(':memory:', { now: clock() });
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  db.upsertTicket(T('A-1'));
  const first = await readIds(`${base}/api/stream`, {}, () => db.upsertTicket(T('A-2')), s => s.some(e => e.event === 'ticket' && e.data.id === 'A-2'));
  const lastId = first.filter(e => e.event === 'ticket').at(-1).id;
  // Written while no client is connected: a ticket, a run, a step, an entry, a drag.
  db.upsertTicket(T('A-3'));
  db.startRun({ id: 'r1', ticket: 'A-3', job: 'ship' });
  db.setStep('r1', 's1', 'running');
  db.addEntry({ ticket: 'A-3', kind: 'note', body: { text: 'while away' }, key: 'n9' });
  db.placeOutcome('A-3', { order: 7 });
  const want = ['ticket', 'run', 'step', 'entry', 'outcome', 'board'];
  const got = await readIds(`${base}/api/stream`, { 'last-event-id': String(lastId) }, null, s => want.every(k => s.some(e => e.event === k)));
  for (const k of want) assert.ok(got.some(e => e.event === k), `${k} is replayed`);
  assert.ok(!got.some(e => e.event === 'ticket' && e.data.id === 'A-2'), 'what the client had is not sent again');
  assert.ok(got.every(e => e.id > lastId));
  const ids = got.filter(e => e.event !== 'board').map(e => e.id);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), 'oldest change first');
  assert.equal(got.filter(e => e.event === 'outcome' && e.data.id === 'A-3').at(-1).data.sort_key, 7);
  // ?since= does the same; a counter from another database resets; a bad one is refused.
  const viaQuery = await readIds(`${base}/api/stream?since=${lastId}`, {}, null, s => s.some(e => e.data.key === 'n9'));
  assert.equal(viaQuery.find(e => e.data.key === 'n9').data.body.text, 'while away');
  const reset = await readIds(`${base}/api/stream?since=999999`, {}, null, s => s.some(e => e.event === 'reset'));
  assert.equal(reset[0].event, 'reset');
  assert.equal((await fetch(`${base}/api/stream?since=x`)).status, 400);
  srv.closeAllConnections(); srv.close();
});

test('an event that fails once is tried again after a back-off, and recorded and parked only after five tries', async () => {
  const db = open();
  const c = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {} });
  db.upsertTicket({ id: 'A', source: 't', job: 'build' });
  const real = db.upsertTicket.bind(db);
  let busy = true;
  db.upsertTicket = t => { if (busy && t.id === 'B') throw new Error('SQLITE_BUSY'); return real(t); };
  db.addEvent({ key: 'e', source: 't', type: 'ticket.upsert', ticket: 'A', payload: { id: 'B', job: 'build' } });
  await c.tick();
  assert.equal(db.ticket('B'), undefined);
  assert.equal(db.pendingEvents().length, 0, 'not due yet: waits for its back-off');
  assert.equal(db.raw.prepare(`SELECT handled, attempts FROM events WHERE key='e'`).get().handled, 0, 'a failure does not mark it handled');
  busy = false;
  db.raw.prepare(`UPDATE events SET retry_at=0 WHERE key='e'`).run();
  await c.tick();
  assert.ok(db.ticket('B'), 'the retry applies the change');
  assert.equal(db.pendingEvents().length, 0);
  // an event that always fails is parked after five tries, with one finding
  busy = true;
  db.addEvent({ key: 'f', source: 't', type: 'ticket.upsert', ticket: 'A', payload: { id: 'B', job: 'build', title: 'x' } });
  for (let i = 0; i < 6; i++) { db.raw.prepare(`UPDATE events SET retry_at=0 WHERE key='f'`).run(); await c.tick(); }
  const r = db.raw.prepare(`SELECT handled, attempts FROM events WHERE key='f'`).get();
  assert.deepEqual({ ...r }, { handled: 1, attempts: 5 });
  assert.equal(db.entries('A', 'finding').length, 1);
});

test('a change whose notification arrives late is still pushed, not skipped by the mark of an earlier read', async () => {
  const db = open(':memory:', { now: clock() });
  let notify = null;
  const on = db.on.bind(db);
  db.on = (ev, h) => on(ev, ev === 'change' ? (notify = h, k => { if (k !== 'entry') h(k); }) : h); // hold back the entry notification
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  const seen = await readStream(`http://127.0.0.1:${srv.address().port}`, () => {
    db.upsertTicket(T('A-1'));
    db.addEntry({ ticket: 'A-1', kind: 'question', body: { text: 'which?' }, key: 'q1' });
    setTimeout(() => notify('entry'), 100); // the wake line for the entry arrives a moment later
  }, s => s.some(e => e.event === 'entry'));
  assert.ok(seen.some(e => e.event === 'entry' && e.data.key === 'q1'), 'the later notification still sends the entry');
  srv.close();
});

test('an outcome stream message names its stored sort key sort_key, never the lane position field order', async () => {
  const db = open(':memory:', { now: clock() });
  const srv = createApi(db).listen(0);
  await new Promise(r => srv.once('listening', r));
  db.upsertTicket(T('A-1'));
  const seen = await readStream(`http://127.0.0.1:${srv.address().port}`, () => db.placeOutcome('A-1', { order: 5 }), s => s.some(e => e.event === 'outcome'));
  const o = seen.find(e => e.event === 'outcome').data;
  assert.equal(o.id, 'A-1');
  assert.ok('sort_key' in o);
  assert.ok(!('order' in o), 'order is the lane position on the API, so the stream does not reuse it');
  srv.close();
});

test('an event that fails for good with no stored ticket leaves an alarm', async () => {
  const db = open();
  const c = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, runbooks: {} });
  const real = db.upsertTicket.bind(db);
  db.upsertTicket = t => { if (t.id === 'NOPE') throw new Error('SQLITE_BUSY'); return real(t); };
  db.addEvent({ key: 'ui:dead', source: 't', type: 'ticket.upsert', payload: { id: 'NOPE', job: 'build', title: 'x' } });
  for (let i = 0; i < 6; i++) { db.raw.prepare(`UPDATE events SET retry_at=0 WHERE key='ui:dead'`).run(); await c.tick(); }
  assert.equal(db.raw.prepare(`SELECT handled FROM events WHERE key='ui:dead'`).get().handled, 1);
  const a = db.alarms().find(x => x.key === 'event:ui:dead');
  assert.ok(a, 'the dead event raised an alarm');
  assert.equal(a.ticket, null);
  assert.match(a.text, /SQLITE_BUSY/);
});
