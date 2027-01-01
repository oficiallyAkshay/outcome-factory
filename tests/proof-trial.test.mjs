// POST /api/tickets/:id/lines/:line/proof/trial writes nothing and answers what the save would: the same writer and the same count,
// so the trial's view is the PUT's view, for any draft.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { writeProofs } from '../src/proof-write.mjs';
import { proveLines, closeMet } from '../src/proof-watch.mjs';
import { validate } from '../src/schema.mjs';
import { ENGINE_MACHINE } from '../src/proof-typed.mjs';

const spec = JSON.parse(readFileSync(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
const fits = (schema, v) => validate({ components: spec.components, ...schema }, v);
const answerSchema = spec.paths['/api/tickets/{id}/lines/{line}/proof/trial'].post.responses['200'].content['application/json'].schema;

const HOUR = 3_600_000, T0 = Date.UTC(2026, 11, 20, 0);
const BODY = '## Done when\n- The desk reads 3 posts [desk-reads]\n- Ship the editor';
const HOURLY = { type: 'clock', every: 1, unit: 'hours' };
const SRC = { type: 'metric', provider: 'posthog', name: 'desk reads', select: 'field:count' };
const OTHER = { ...SRC, name: 'desk reads v2' };
const span = count => ({ count, unit: 'hours', reason: 'reads in a row' });
const atLeast = number => ({ comparison: '>=', number, unit: 'count' });
const proof = (more = {}) => ({ target: atLeast(3), window: span(6), trigger: HOURLY, source: SRC, readOn: 'anywhere', ...more });
const ITEMS = { path: 'posts', name: 'title', ok: 'read' };

// A line with the first proof and `values`, one an hour; `closed`: its met proof has closed the line.
async function world({ first = proof(), values = [1, 4, 4, 4], build = false, closed = false } = {}) {
  const clock = { now: T0 };
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', created: 0 /* old data: line 2 has no proof (src/line-proof.mjs) */, intent: 'open', title: 'Desk goal', body: BODY });
  writeProofs(db, 'G', [{ line: 1, proof: first }]);
  db.addCheckIns('G', 1, values.map((value, i) => ({ value, made: T0 + i * HOUR, items: [{ name: `post ${i}`, ok: value > 2 }] })));
  if (build) db.upsertTicket({ id: 'B', source: 's', parent: 'G', job: 'build', intent: 'open', title: 'Build it', line: 1 });
  clock.now = T0 + 12 * HOUR;
  await proveLines(db, 'G');
  if (closed) assert.deepEqual(closeMet(db, 'G', 'G#met'), [1]);
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const call = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${path}`, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() };
  };
  const stored = () => JSON.stringify([db.lines('G'), db.entries('G'), db.ticket('G'), db.kvKeys('').map(k => [k, db.kv(k)]), db.raw.prepare('SELECT count(*) n FROM events').get()]);
  return { db, srv, clock, call, stored, trial: (body, at = 'G/lines/1') => call('POST', `${at}/proof/trial`, body), save: body => call('PUT', 'G/lines/1/proof', body) };
}

const DRAFTS = {
  'nothing changed': proof(),
  'a shorter window that meets the line': proof({ window: span(2) }),
  'a longer window': proof({ window: span(24) }),
  'no window': proof({ window: null }),
  'an easier target': proof({ target: atLeast(1) }),
  'a harder target': proof({ target: atLeast(5) }),
  'another source': proof({ source: OTHER }),
  'another trigger': proof({ trigger: { type: 'event', event: 'pr-merged' } }),
  'words for the reader only': proof({ measure: 'posts the desk read', kind: 'list', items: ITEMS }),
  'a file on the engine Mac': proof({ source: { type: 'file', path: '/tmp/desk.log', read: 'reads', select: 'match:ok' }, readOn: ENGINE_MACHINE }),
  'a window with no reason': proof({ window: { count: 2, unit: 'hours' } }),
  'an unknown machine': proof({ readOn: 'some Mac' }),
  'items of a source with no JSON': proof({ source: { type: 'web-page', url: 'https://example.com', read: 'reads', select: 'match:ok' }, items: ITEMS }),
  'a judged question that is only the title': proof({ target: 'yes', window: null, source: { type: 'judged-text', text: 'the page', question: 'Is this true: the desk reads 3 posts?', evidence: [{ type: 'web-page', url: 'https://example.com', read: 'reads', select: 'match:ok' }] } }),
  'no proof at all': null,
};
const STARTS = { waiting: {}, 'held open by a build ticket': { build: true }, 'closed by its proof': { first: proof({ window: null }), closed: true } };

test('the trial answers what the save answers, for many drafts, and writes nothing', async t => {
  let saved = 0, refused = 0;
  for (const [start, options] of Object.entries(STARTS)) for (const [name, draft] of Object.entries(DRAFTS)) for (const by of ['owner', 'agent:review']) {
    const what = `${start}, ${name}, by ${by}`;
    const w = await world(options);
    t.after(() => w.srv.close());
    const before = w.stored();
    const tried = await w.trial({ proof: draft, by });
    assert.equal(tried.status, 200, what);
    assert.equal(w.stored(), before, `${what}: the trial wrote nothing`);
    assert.deepEqual(fits(answerSchema, tried.body), [], `${what}: fits openapi.json`);
    const put = await w.save({ proof: draft, by });
    assert.equal(tried.body.ok, put.status === 200, `${what}: ${JSON.stringify([tried.body.faults, put.body])}`);
    if (put.status === 200) {
      const { line, key, ...view } = put.body;
      assert.deepEqual(tried.body.view, view, what);
      assert.deepEqual(tried.body.faults, [], what);
      saved++;
    } else {
      assert.equal(tried.body.view, null, what);
      assert.ok(tried.body.faults.length && tried.body.faults.every(f => f.field && f.reason), `${what}: each fault names its field`);
      refused++;
    }
  }
  assert.ok(saved > 30 && refused > 20, `${saved} saved, ${refused} refused`);
});

test('the trial says what loosens, whether the count restarts and how many readings are kept and dropped', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const of = async (draft, by = 'owner') => (await w.trial({ proof: draft, by })).body;
  const moved = await of(proof({ source: OTHER }));
  assert.deepEqual([moved.restarts, moved.kept, moved.dropped, moved.loosens], [true, 0, 4, []]);
  const easier = await of(proof({ target: atLeast(1) }));
  assert.deepEqual([easier.ok, easier.restarts, easier.kept, easier.dropped], [true, false, 4, 0]);
  assert.match(easier.loosens[0], /met by/);
  const agent = await of(proof({ window: null }), 'agent:review');
  assert.deepEqual([agent.ok, agent.view, agent.restarts, agent.kept, agent.dropped], [false, null, false, 0, 0]);
  assert.deepEqual(agent.loosens, ['the window is taken off']);
  assert.match(agent.faults[0].reason, /only the owner loosens a proof: .*the window is taken off/);
  const bad = await of(proof({ window: { count: 2, unit: 'hours' } }));
  assert.deepEqual([bad.faults.map(f => f.field), bad.loosens], [['window.reason'], []]);
  assert.equal((await of(proof({ window: span(2) }))).view.state, 'met', 'the view is counted again');
  assert.equal((await w.call('GET', 'G/lines/1/proof')).body.state, 'waiting', 'and the line stays as it was');
});

test('a trial is refused with no by, for no such line, for a line with no proof and for a closed outcome', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  const code = async (body, at) => { const r = await w.trial(body, at); return [r.status, r.body.code ?? null]; };
  assert.deepEqual(await code({ proof: proof() }), [400, 'no_by']);
  assert.equal((await w.trial({ proof: proof(), by: 'owner' }, 'G/lines/9')).status, 404);
  assert.deepEqual(await code({ proof: proof(), by: 'owner' }, 'G/lines/2'), [409, 'no_proof']);
  w.db.upsertTicket({ id: 'G', source: 's', intent: 'closed' });
  assert.deepEqual(await code({ proof: proof(), by: 'owner' }), [409, 'closed']);
});
