// The Done-when lines of the ticket list are worked out again only when something they were made from moved (src/line-keep.mjs), and the
// list that keeps them is the list a new reader builds from nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineKeep, LINE_KEEP_MS } from '../src/line-keep.mjs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

// A small board: outcomes A and B, a ticket under each, one stored value for each.
function board() {
  const s = { parent: { a1: 'A', b1: 'B' }, ids: ['A', 'B', 'a1', 'b1'], kv: { 'v:A': '1', 'v:B': '1', 'p:x': '1' }, events: 1, now: 1000, next: {}, worked: [] };
  const reads = () => ({ ticket: id => ({ id }), children: id => s.ids.filter(k => s.parent[k] === id).map(k => ({ id: k })), kv: k => s.kv[k] ?? null, kvJson: k => JSON.parse(s.kv[k] ?? 'null'),
    kvPrefixed: p => new Map(Object.entries(s.kv).filter(([k]) => k.startsWith(p))), checkIns: () => [], eventsOf: () => [], runsOf: () => [] });
  const keep = lineKeep();
  s.build = (touched, use = (r, id) => { r.children(id); r.kv(`v:${id}`); }) => {
    s.worked = [];
    return keep.build({ lines: new Map([['A', [1]], ['B', [1]]]), ids: new Set(s.ids), touched, parentOf: id => s.parent[id], events: s.events, now: s.now, reads,
      work: (r, id) => { s.worked.push(id); use(r, id); return { value: `${id}@${s.now}`, next: s.next[id] }; } }).of;
  };
  return s;
}

test('line-keep: an outcome is worked out again only when what it read moved', () => {
  const s = board(), none = new Set();
  s.build(null); assert.deepEqual(s.worked, ['A', 'B'], 'the first build works out all');
  assert.equal(s.build(none).get('A'), 'A@1000'); assert.deepEqual(s.worked, []);
  s.build(new Set(['A'])); assert.deepEqual(s.worked, ['A'], 'the outcome was written');
  s.build(new Set(['b1'])); assert.deepEqual(s.worked, ['B'], 'a ticket under it was written');
  s.ids.push('b2'); s.parent.b2 = 'B';
  s.build(new Set(['b2'])); assert.deepEqual(s.worked, ['B'], 'a new ticket came under it');
  s.parent.b2 = 'A';
  s.build(new Set(['b2'])); assert.deepEqual(s.worked, ['A', 'B'], 'a ticket moved from one to the other');
  s.kv['v:B'] = '2';
  s.build(none); assert.deepEqual(s.worked, ['B'], 'a stored value it read moved');
  s.ids = s.ids.filter(x => x !== 'b2');
  s.build(none); assert.deepEqual(s.worked, ['A', 'B'], 'a ticket left the board: nothing kept is safe');
  s.build(null); assert.deepEqual(s.worked, ['A', 'B'], 'what was written is not known');
});

test('line-keep: a shared prefix, an event, a time that comes and the age each work an outcome out again', () => {
  const s = board(), none = new Set(), use = (r, id) => { if (id === 'A') r.kvPrefixed('p:'); else r.eventsOf([id]); };
  s.build(null, use);
  s.kv['p:y'] = '1'; s.build(none, use); assert.deepEqual(s.worked, ['A']);
  s.build(none, use); assert.deepEqual(s.worked, []);
  s.events = 2; s.build(none, use); assert.deepEqual(s.worked, ['B']);
  s.next.A = 5000; s.build(new Set(['A']), use);
  s.now = 4999; s.build(none, use); assert.deepEqual(s.worked, []);
  s.next = {}; s.now = 5000; s.build(none, use); assert.deepEqual(s.worked, ['A']);
  s.now = 1000 + LINE_KEEP_MS; s.build(none, use); assert.deepEqual(s.worked, ['B'], 'B is as old as a kept row may be');
  s.now = 0; s.build(none, use); assert.deepEqual(s.worked, ['A', 'B'], 'the clock went back');
});

test('line-keep: after each change the kept list equals a list built from nothing', async () => {
  let t = Date.UTC(2026, 0, 5, 9);
  const db = open(':memory:', { now: () => t, log: () => {} });
  const T = (id, o = {}) => db.upsertTicket({ id, source: 't', title: id, job: 'build', intent: 'open', ...o });
  const proof = trigger => ({ target: { comparison: '>=', number: 1, unit: 'count' }, window: null, trigger, source: { type: 'command', command: 'count', read: 'the number' }, readOn: 'anywhere', measure: 'the count' });
  const serve = async () => { const srv = createApi(db, {}).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); return srv; };
  const list = async srv => (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets?limit=500`)).json();
  for (const g of ['G-1', 'G-2', 'G-3']) {
    T(g, { job: 'review' }); db.readLines(g, ['One', 'Two']);
    db.setTypedProof(g, 1, proof({ type: 'clock', every: 15, unit: 'minutes' })); db.setTypedProof(g, 2, proof({ type: 'event', event: 'ticket-done' }));
    for (const l of db.lines(g)) db.kv(`proofsched:unlock:${g}:${l.key ?? `#${l.line}`}`, String(t)); // the scheduler's first pass
    T(`${g}a`, { parent: g, outcome: g, line: 1 }); T(`${g}b`, { parent: g, outcome: g, line: 2 });
  }
  const kept = await serve();
  const steps = {
    'nothing': () => {},
    'a check-in': () => db.addCheckIns('G-1', 1, [{ value: 0, made: t }]),
    'a ticket under a line is done': () => db.upsertTicket({ id: 'G-1b', source: 't', title: 'G-1b', job: 'build', parent: 'G-1', outcome: 'G-1', line: 2, intent: 'closed' }),
    'a new ticket under a line': () => T('G-2c', { parent: 'G-2', outcome: 'G-2', line: 1 }),
    'a ticket moves to another outcome': () => T('G-2c', { parent: 'G-3', outcome: 'G-3', line: 1 }),
    'a ticket under a ticket': () => T('G-3d', { parent: 'G-3a' }),
    'a stored check that runs': () => { db.kvJson('proofsched:pending:G-2', { at: t, lines: [1], run: 'r' }); T('other'); },
    'the owner asks for a check': () => { db.kv('proofsched:last:G-3:#1', String(t)); T('other', { title: 'again' }); },
    'a mark': () => db.markLine('G-3', 1, { state: 'waiting', reason: 'x', since: t }),
    'a met line': () => db.judgeLines('G-1', 'r', [{ line: 2, state: 'met', value: '1', evidence: 'seen' }]),
    'a time that comes': () => { t += 20 * 60_000; T('other', { title: 'later' }); },
    'an event': () => { db.addEvent({ key: 'e1', source: 'engine', type: 'proof.met', ticket: 'G-2', payload: { line: 1 } }, { handled: true }); T('other', { title: 'event' }); },
  };
  try {
    for (const [name, step] of Object.entries(steps)) {
      step();
      const fresh = await serve();
      try { assert.deepEqual(await list(kept), await list(fresh), name); } finally { fresh.close(); }
      t += 1000;
    }
  } finally { kept.close(); db.close(); }
});
