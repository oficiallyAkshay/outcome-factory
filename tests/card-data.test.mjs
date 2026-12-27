// The outcome card's data: the Done-when line a child ticket serves (ticket `line`), and the live step a ticket's open
// run is on (`now`, with the step's runbook `label`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { assertValid } from '../src/schema.mjs';
import { filed } from './fixtures/filed.mjs';

const root = new URL('../', import.meta.url);
async function serve(db, opts = {}) {
  const srv = createApi(db, { token: undefined, ...opts }).listen(0);
  await new Promise(r => srv.once('listening', r));
  return { srv, base: `http://127.0.0.1:${srv.address().port}` };
}
const goal = db => db.upsertTicket({ id: 'G-1', source: 'local', job: 'review', title: 'Goal', body: 'Goal\n\nDone when:\n- [ ] one\n- [ ] two' });

test('a ticket the review writes stores the Done-when line it serves, and the children step gives it back', async () => {
  for (const tracker of ['local', 'fake']) { // every engine has a tracker: the local one when the config names none
    const db = open();
    goal(db);
    filed(db, 'G-1'); // a review files its fixes only on a fully filed outcome
    let n = 0;
    const adapters = tracker === 'local' ? { tracker: local({ db }) }
      : tracker === 'fake' ? { tracker: { name: 'fake', create: async t => ({ id: `N-${++n}`, title: t.title, parent: t.parent, outcome: t.parent, job: 'build' }) } } : {};
    const { code } = builtins(adapters);
    const review = { verdict: 'more', result: 'r', lines: [{ line: 1, result: 'not met' }, { line: 2, result: 'not met' }],
      tickets: [{ title: 'Do one', body: 'b', line: 1 }, { title: 'Do two', body: 'b', line: 2, blockedBy: ['#1'] }, { title: 'Chore', body: 'b' }] };
    const out = await code['outcome.apply']({ db, run: 'G-1#1', ticket: db.ticket('G-1'), step: {}, outputs: { review } });
    // A ticket the review names no line for is the engine's, and names the first line not met (src/child.mjs fileChild).
    assert.deepEqual(out.made.map(id => db.ticket(id).line), [1, 2, 1], `tracker ${tracker}`);
    const kids = code['outcome.children']({ db, ticket: db.ticket('G-1') });
    assert.deepEqual(kids.filter(k => k.kind !== 'lines' && out.made.includes(k.id)).map(k => k.line).sort(), [1, 2, 1].sort(), 'the review reads each child\'s line');
  }
});

test('a tracker pull or webhook that does not know the line never clears it; an explicit line changes it', () => {
  const db = open();
  db.upsertTicket({ id: 'L-1', source: 'linear', title: 'Goal', job: 'review' });
  db.upsertTicket({ id: 'L-2', source: 'linear', parent: 'L-1', outcome: 'L-1', job: 'build', title: 'Child', line: 2 });
  const ctl = createController(db, { lanes: [], slots: 1, runbooks: { build: { id: 'build', steps: [] }, review: { id: 'review', steps: [] } } });
  // the Linear adapter's ticket shape: no line
  db.addEvent({ key: 'linear:L-2:1', source: 'linear', type: 'ticket.upsert', ticket: 'L-2', payload: { id: 'L-2', title: 'Child renamed', parent: 'L-1', blockers: [], rank: 1, priority: 0, outcome: 'L-1', job: 'build', intent: 'open' } });
  return ctl.tick().then(async () => {
    await ctl.settle();
    assert.equal(db.ticket('L-2').title, 'Child renamed');
    assert.equal(db.ticket('L-2').line, 2, 'the pull kept the stored line');
    db.upsertTicket({ id: 'L-2', source: 'linear', parent: 'L-1', outcome: 'L-1', job: 'build', title: 'Child', line: null });
    assert.equal(db.ticket('L-2').line, null, 'a write that names line null clears it');
    assert.throws(() => db.upsertTicket({ id: 'L-3', source: 'linear', line: 0 }), /line/);
  });
});

test('POST /api/events sets line on an app ticket; a bad line is a 400', async () => {
  const db = open();
  const { srv, base } = await serve(db);
  try {
    const post = ev => fetch(`${base}/api/events`, { method: 'POST', body: JSON.stringify(ev) });
    assert.equal((await post({ key: 'g', type: 'ticket.upsert', payload: { id: 'U-1', title: 'Goal', body: 'Goal\n- [ ] Done when: x' } })).status, 201);
    assert.equal((await post({ key: 'c', type: 'ticket.upsert', payload: { id: 'U-1-1', title: 'Child', parent: 'U-1', job: 'build', line: 1 } })).status, 201);
    assert.equal((await post({ key: 'bad', type: 'ticket.upsert', payload: { id: 'U-1-2', title: 'Child', parent: 'U-1', job: 'build', line: 'one' } })).status, 400);
    const ctl = createController(db, { lanes: [], slots: 1, runbooks: { build: { id: 'build', steps: [] }, review: { id: 'review', steps: [] } } });
    await ctl.tick(); await ctl.settle();
    assert.equal(db.ticket('U-1-1').line, 1);
    const one = await (await fetch(`${base}/api/tickets/U-1-1`)).json();
    assert.equal(one.line, 1);
    const list = await (await fetch(`${base}/api/tickets`)).json();
    assert.equal(list.find(t => t.id === 'U-1').line, null, 'a ticket with no line carries null');
  } finally { srv.close(); }
});

test('PUT /api/tickets/:id/line sets and clears the line, keeps it across a tracker pull, and takes a tracker ticket', async () => {
  const db = open();
  db.upsertTicket({ id: 'L-1', source: 'linear', title: 'Goal', job: 'review', body: 'Goal\n\nDone when:\n- [ ] one\n- [ ] two' });
  db.upsertTicket({ id: 'L-2', source: 'linear', parent: 'L-1', outcome: 'L-1', job: 'build', title: 'Child' });
  db.upsertTicket({ id: 'L-3', source: 'linear', job: 'build', title: 'Loose' });
  const { srv, base } = await serve(db);
  try {
    const put = (id, b, raw) => fetch(`${base}/api/tickets/${id}/line`, { method: 'PUT', body: raw ?? JSON.stringify(b) });
    const before = db.raw.prepare('SELECT max(change) n FROM tickets').get().n;
    const r = await put('L-2', { line: 2 });
    assert.equal(r.status, 200);
    const view = await r.json();
    assert.equal(view.id, 'L-2'); assert.equal(view.line, 2); assert.equal(view.source, 'linear');
    assert.equal(db.ticket('L-2').line, 2);
    assert.ok(db.raw.prepare('SELECT change n FROM tickets WHERE id=?').get('L-2').n > before, 'the change counter moved');
    assert.equal((await (await fetch(`${base}/api/tickets/L-2`)).json()).line, 2);
    // a tracker-style upsert that does not name line keeps it
    db.upsertTicket({ id: 'L-2', source: 'linear', parent: 'L-1', outcome: 'L-1', job: 'build', title: 'Child renamed' });
    assert.equal(db.ticket('L-2').line, 2);
    // clear
    const c = await put('L-2', { line: null });
    assert.equal(c.status, 200); assert.equal((await c.json()).line, null); assert.equal(db.ticket('L-2').line, null);
    // refusals
    for (const b of [{ line: 0 }, { line: -1 }, { line: 1.5 }, { line: '1' }, {}]) assert.equal((await put('L-2', b)).status, 400, JSON.stringify(b));
    assert.equal((await put('L-2', null, 'not json')).status, 400);
    assert.equal((await put('nope', {})).status, 400, 'a bad body is a 400 even for an unknown ticket');
    const no = await put('L-3', { line: 1 });
    assert.equal(no.status, 400); assert.equal((await no.json()).code, 'no_outcome');
    const gone = await put('L-2', { line: 3 });
    assert.equal(gone.status, 400); assert.equal((await gone.json()).code, 'no_line');
    assert.equal(db.ticket('L-2').line, null, 'a refused write changes nothing');
  } finally { srv.close(); }
});

test('a line asked for before the ticket is known is kept pending: applied on arrival, dropped when invalid, expired after 7 days', async () => {
  let t = 1_000_000;
  const logs = [];
  const db = open(':memory:', { now: () => t, log: m => logs.push(m) });
  db.upsertTicket({ id: 'G-1', source: 'linear', title: 'Goal', job: 'review', body: 'Goal\n\nDone when:\n- [ ] one\n- [ ] two' });
  const { srv, base } = await serve(db);
  try {
    const put = (id, b) => fetch(`${base}/api/tickets/${id}/line`, { method: 'PUT', body: JSON.stringify(b) });
    const kid = id => ({ id, source: 'linear', parent: 'G-1', outcome: 'G-1', job: 'build', title: id });
    // pending, then it arrives: applied
    const r = await put('K-1', { line: 2 });
    assert.equal(r.status, 202); assert.deepEqual(await r.json(), { pending: true });
    assert.ok(!db.ticket('K-1'), 'no ticket is made');
    db.upsertTicket(kid('K-1'));
    assert.equal(db.ticket('K-1').line, 2);
    assert.equal(db.pendingLine('K-1'), null, 'the pending row is deleted');
    // pending but invalid for its outcome on arrival: dropped and logged
    await put('K-2', { line: 5 });
    db.upsertTicket(kid('K-2'));
    assert.equal(db.ticket('K-2').line, null); assert.equal(db.pendingLine('K-2'), null);
    assert.equal(logs.length, 1); assert.match(logs[0], /K-2/);
    // a later arrival of the same id does not reapply anything
    db.upsertTicket({ ...kid('K-1'), title: 'again' }); assert.equal(db.ticket('K-1').line, 2);
    // expiry: older than 7 days is dropped, on arrival and when another is set
    await put('K-3', { line: 1 }); await put('K-4', { line: 1 });
    t += 7 * 24 * 3600 * 1000 + 1;
    await put('K-5', { line: 1 });
    assert.equal(db.kv('pendingLine:K-4'), null, 'setting another pending line prunes the expired ones');
    db.upsertTicket(kid('K-3'));
    assert.equal(db.ticket('K-3').line, null, 'an expired pending line is not applied');
    // a null for an unknown ticket clears its pending line
    assert.equal((await put('K-5', { line: null })).status, 202);
    assert.equal(db.pendingLine('K-5'), null);
  } finally { srv.close(); }
});

test('every ticket carries now: the current step of its open run with its runbook label; step rows carry label', async () => {
  const db = open();
  const runbook = { id: 'build', steps: [{ id: 'make', label: 'Writing the change', kind: 'agent', index: 'b.md' }, { id: 'merged', label: 'Waiting for the merge', kind: 'wait', until: 'x' }, { id: 'report', kind: 'code', run: 'tracker.comment' }],
    children: { review: { id: 'review', steps: [{ id: 'apply', label: 'Writing the verdict', kind: 'code', run: 'outcome.apply' }] } } };
  db.upsertTicket({ id: 'A', source: 't', job: 'build', title: 'A' });
  db.upsertTicket({ id: 'B', source: 't', job: 'build', title: 'B' });
  db.startRun({ id: 'A#1', ticket: 'A', job: 'build', runbook });
  db.setStep('A#1', 'build/make', 'done', { result: 'ok' });
  db.setStep('A#1', 'build/merged', 'waiting', { until: { kind: 'event', events: [] } });
  db.moveRun('A#1', ['running'], 'waiting');
  const { srv, base } = await serve(db);
  try {
    const list = await (await fetch(`${base}/api/tickets`)).json();
    const a = list.find(t => t.id === 'A');
    assert.deepEqual({ ...a.now, at: typeof a.now.at }, { run: 'A#1', step: 'build/merged', label: 'Waiting for the merge', state: 'waiting', at: 'number', holder: 'engine' });
    assert.equal(list.find(t => t.id === 'B').now, null, 'a ticket with no open run has no now');
    assert.equal((await (await fetch(`${base}/api/tickets/A`)).json()).now.label, 'Waiting for the merge');
    const rec = await (await fetch(`${base}/api/runs/A%231`)).json();
    assert.deepEqual(rec.steps.map(s => [s.id, s.label]), [['build/make', 'Writing the change'], ['build/merged', 'Waiting for the merge']]);
    // a nested step finds its label in the runbook's children; a step with no label is null
    db.setStep('A#1', 'build/merged', 'done', true);
    db.setStep('A#1', 'build/report>review/apply', 'running');
    const nested = (await (await fetch(`${base}/api/tickets/A`)).json()).now;
    assert.equal(nested.step, 'build/report>review/apply');
    assert.equal(nested.label, 'Writing the verdict');
    db.setStep('A#1', 'build/report>review/apply', 'done', null);
    db.setStep('A#1', 'build/report', 'running');
    assert.equal((await (await fetch(`${base}/api/tickets/A`)).json()).now.label, null);
    // the stream's step message carries the label
    const ac = new AbortController();
    const r = await fetch(`${base}/api/stream?since=0`, { signal: ac.signal });
    const reader = r.body.getReader();
    let text = '';
    while (!/event: step\ndata: [^\n]*"build\/make"/.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    const msg = JSON.parse(text.match(/event: step\ndata: ([^\n]*"build\/make"[^\n]*)/)[1]);
    assert.equal(msg.label, 'Writing the change');
  } finally { srv.close(); }
});

test('a run that stored no runbook has steps with a null label', async () => {
  const db = open();
  db.upsertTicket({ id: 'C', source: 't', job: 'build' });
  db.startRun({ id: 'C#1', ticket: 'C', job: 'build' });
  db.setStep('C#1', 'build/make', 'running');
  const { srv, base } = await serve(db);
  try {
    const c = (await (await fetch(`${base}/api/tickets`)).json()).find(t => t.id === 'C');
    assert.equal(c.now.step, 'build/make');
    assert.equal(c.now.label, null);
  } finally { srv.close(); }
});

test('every step of the shipped runbooks has a short present-tense label', () => {
  const dir = new URL('template/runbooks/', root);
  for (const f of readdirSync(dir)) {
    const rb = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    assertValid('runbook', rb);
    for (const s of rb.steps) {
      assert.equal(typeof s.label, 'string', `${rb.id}/${s.id} has a label`);
      assert.ok(s.label.length <= 80 && /^[A-Z][a-z]+ing\b/.test(s.label), `${rb.id}/${s.id}: ${s.label}`);
    }
  }
  assert.throws(() => assertValid('runbook', { id: 'x', steps: [{ id: 'a', kind: 'code', run: 'shell', label: 'x'.repeat(81) }] }));
});
