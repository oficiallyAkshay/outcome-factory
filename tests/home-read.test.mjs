// The `home` part of GET /api/throughput: every value Home draws is in it or named with its own read, and it stays small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { homeRead, HOME_VALUES } from '../src/home-read.mjs';

const has = (o, path) => {
  let x = o;
  for (const k of path.split('.')) { const key = k.replace('[]', ''); if (Array.isArray(x)) x = x[0]; if (x == null || !(key in x)) return false; x = x[key]; }
  return true;
};

const board = (groups, per) => {
  const all = [];
  for (let g = 0; g < groups; g++) {
    all.push({ id: `G${g}`, title: `Outcome ${g}`, stage: g % 9 === 0 ? 'new' : 'ready', intent: 'open', priority: g % 20 === 0 ? 1 : 3, signed: g % 11 === 0 });
    for (let i = 0; i < per; i++) all.push({ id: `G${g}-${i}`, title: 't'.repeat(40), stage: 'ready', intent: 'open', parent: `G${g}`, outcome: `G${g}`, priority: 3 });
  }
  return all;
};
const read = all => homeRead({
  all, lanes: [{ id: 'a', name: 'Alpha', slots: 2 }, { id: 'b', slots: 1 }], streamOf: t => (Number(/\d+/.exec(t.outcome ?? t.id)[0]) % 2 ? 'a' : 'b'),
  asking: all.filter(t => t.parent && t.id.endsWith('-0')).map(t => t.id), runs: [{ ticket: 'G1-1', started: 0 }], slots: { used: 1, total: 3, burst: { used: 0, total: 0 } },
  paused: false, meters: { units: { left: 40, total: 100 }, credit: { keys: [{ usd: 12.5 }, { usd: 7.5 }] } }, now: 90 * 60000,
});

test('every value on the list is in the answer or named with its own read', () => {
  const answer = read(board(10, 3));
  for (const v of HOME_VALUES) {
    if (v.in) assert.ok(has(answer, v.in.replace(/^home\./, '')), `${v.value}: ${v.in} is not in the answer`);
    else assert.match(v.read, /^GET \/api\//, `${v.value} names no read`);
  }
});

test('the figures are the board counts', () => {
  const a = read(board(10, 3));
  assert.deepEqual(a.urgent.map(u => [u.id, u.state]), [['G0', 'new']]);
  assert.deepEqual(a.busy, [{ ticket: 'G1-1', stream: 'a', outcome: 'Outcome 1', started: 0, minutes: 90 }]);
  assert.deepEqual(a.streams.find(s => s.id === 'b'), { id: 'b', name: 'b', slots: 1, questions: 10 - 5, signs: 1, ideas: 0 });
  assert.deepEqual([a.units, a.credit, a.paused], [{ left: 40, total: 100 }, { left: 20 }, false]);
});

test('the answer stays under 50 KB at a board of 5,000 tickets and at ten times it', () => {
  for (const groups of [100, 1000]) assert.ok(Buffer.byteLength(JSON.stringify(read(board(groups, 49)))) < 50_000, `${groups} outcomes`);
});

test('GET /api/throughput carries home', async () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'U1', source: 't', title: 'Urgent one', intent: 'open', job: 'build', priority: 1, labels: ['stream:a'], created: Date.now() });
  const srv = createApi(db, { lanes: [{ id: 'a', key: 'repo', values: [], slots: 2 }, { id: 'rest', catchAll: true, slots: 0 }], slots: 2 }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/throughput`)).json();
    for (const v of HOME_VALUES.filter(x => x.in && !/units|credit/.test(x.in))) assert.ok(has(body, v.in) || /\[\]/.test(v.in), v.in);
    assert.deepEqual(body.home.urgent.map(u => u.id), ['U1']);
    assert.equal(body.home.streams[0].id, 'a');
  } finally { srv.closeAllConnections?.(); srv.close(); }
});
