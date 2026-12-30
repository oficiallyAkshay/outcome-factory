// After a write the engine and the reader work out again only what it can move. The ticket list a long-lived API gives equals, after each kind of
// write, the list of an API that kept nothing; a proof reading or an unrelated event leaves the other open rows as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { lineKeep } from '../src/line-keep.mjs';

const get = (port, path) => new Promise((ok, no) => { const q = request({ host: '127.0.0.1', port, path }, res => { const p = []; res.on('data', c => p.push(c)); res.on('end', () => ok(JSON.parse(Buffer.concat(p)))); }); q.on('error', no); q.end(); });
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });

test('the kept list equals a list read from nothing after each kind of write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'only-')), file = join(dir, 'work.db'), real = Date.now; let t = Date.UTC(2026, 0, 5); Date.now = () => t;
  const db = open(file, { now: () => t, log: () => {} }), job = open(file, { now: () => t, log: () => {} }), port = async d => { const a = createApi(d, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], log: () => {} }); await new Promise(ok => a.listen(0, '127.0.0.1', ok)); return a; };
  const kept = await port(db);
  try {
    for (const g of ['G', 'H']) { job.upsertTicket(T(g, { job: 'review', body: '## Done when\n\n- one\n- two' })); for (let k = 0; k < 3; k++) job.upsertTicket(T(`${g}-${k}`, { parent: g, outcome: g, line: 1 + (k % 2), rank: k })); }
    job.upsertTicket(T('B', { blockers: ['G'] }));
    const ev = (key, type, ticket, payload = {}) => job.addEvent({ key, source: 'github', type, ticket, payload }, { handled: true });
    const writes = {
      'a proof reading': () => job.addEntry({ ticket: 'G', kind: 'sample', key: `sample:G:1:${t}`, body: { line: "1", made: t, value: 1 } }),
      'a note': () => job.addEntry({ ticket: 'G-1', kind: 'note', key: `n:${t}`, body: { text: 'x' } }),
      'a question': () => job.addEntry({ ticket: 'G-1', kind: 'question', round: 1, key: 'q:G-1:1', body: { text: 'Which?', choices: [{ label: 'x' }, { label: 'y' }] } }),
      'a second reading': () => job.addEntry({ ticket: 'H', kind: 'sample', key: `sample:H:1:${t}`, body: { line: "1", made: t, value: 2 } }),
      'a run': () => job.startRun({ id: 'H-0#1', ticket: 'H-0', job: 'build', lane: 'main', ttl: 6e7, owner: 'me' }),
      'a reading beside a run': () => job.addEntry({ ticket: 'G', kind: 'sample', key: `sample:G:2:${t}`, body: { line: "2", made: t, value: 1 } }),
      'the end of the run': () => job.moveRun('H-0#1', ['running'], 'cancelled', { reason: 'withdrawn' }),
      'a merge': () => ev(`m${t}`, 'pr.merged', 'H-1', { number: 1 }),
      'a new ticket': () => job.upsertTicket(T('N', { parent: 'H', outcome: 'H', line: 1 })),
      'a finished ticket': () => job.upsertTicket(T('G-0', { parent: 'G', outcome: 'G', line: 1, rank: 0, intent: 'closed' })),
    };
    await get(kept.address().port, '/api/tickets?limit=500');
    for (const [what, write] of Object.entries(writes)) {
      t += 1500; write();
      const now = await get(kept.address().port, '/api/tickets?limit=500'), other = open(file, { now: () => t, log: () => {} }), bare = await port(other);
      const full = await get(bare.address().port, '/api/tickets?limit=500'); bare.close(); other.close();
      assert.deepEqual(now, full, `after ${what}`);
    }
  } finally { Date.now = real; kept.close(); db.close(); job.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an event works out again only the outcomes that read it', () => {
  const keep = lineKeep(), seen = [], reads = () => ({ checkIns: () => [], runsOf: () => [], eventsOf: () => [], kv: () => null, kvJson: () => null, kvPrefixed: () => new Map() });
  const build = (events, came) => { seen.length = 0; keep.build({ lines: new Map([['A', []], ['B', []], ['C', []]]), ids: new Set(['A', 'B', 'C']), touched: new Set(), parentOf: () => null, events, eventsAfter: () => came, now: 1000 + events, reads,
    work: (r, id) => { seen.push(id); r.eventsOf(id === 'C' ? null : [id], 0); return { value: id }; } }); return seen.join(''); };
  assert.equal(build(1, new Set()), 'ABC');
  assert.equal(build(2, new Set()), '', 'an event no proof reads');
  assert.equal(build(3, new Set(['A'])), 'AC', 'its own outcome, and the one that reads the events of every ticket');
  assert.equal(build(4, null), 'ABC', 'not known: all that read events');
});
