// A held card names what holds it, built from the engine's own pause, slot and heat fields (live 2026-12-20: in one stream the owner
// asked four times why nothing ran). The four cases: a card read "starts next" while a held fault stopped every start and the pause
// reason was empty; a card read "2 slots" while the heat cap allowed 1; a card read only "stage is waiting"; and a run waiting on a
// ticket in another stream showed no node in the graph.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { time, question, event } from '../src/until.mjs';

const RUNBOOKS = { build: { id: 'build', steps: [{ id: 'push', kind: 'code', run: 'push' }] } };

async function serve(db, opts) {
  const srv = createApi(db, opts).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, get: async p => (await fetch(base + p)).json() };
}

const ticket = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', title: `Work ${id}`, job: 'build', intent: 'open', ...o });
const hold = (db, id, output, until = time(output.retryAt ?? db.now())) => {
  ticket(db, id);
  db.startRun({ id: `${id}#1`, ticket: id, job: 'build' });
  db.setStep(`${id}#1`, 'build/push', 'waiting', { ...output, until });
  db.raw.prepare(`UPDATE runs SET state='waiting' WHERE id=?`).run(`${id}#1`);
  db.refreshStage(id);
};
const FAULT = { retryAt: Date.now() + 3.6e6, tries: 0, faults: 1, kind: 'transient', error: 'push 403: no access' };

// The card text of every ready card agrees with the engine's own fields of the same moment (GET /api/stats): a pause reason is
// the card's text, a slot count is the lane's slots under the heat cap, and "starts next" only while a slot is free under that cap.
async function agrees(get, ids) {
  const s = await get('/api/stats');
  for (const id of ids) {
    const { why } = await get(`/api/tickets/${id}/why`);
    if (s.guard) assert.equal(why, s.guard, `${id}: the card names the engine's pause reason`);
    const n = /, (\d+) slots?\b/.exec(why)?.[1];
    if (n !== undefined) {
      const lane = s.lanes.find(l => why.includes(` in ${l.id},`));
      assert.equal(Number(n), Math.min(lane.slots, s.heat.total), `${id}: the card's slot count is the engine's: ${why}`);
    }
    if (/^starts next/.test(why)) assert.ok(!s.guard && s.slots.used < s.heat.total, `${id}: "starts next" while nothing may start: ${why}`);
  }
  return s;
}

test('held-card: a held fault that stops every start is the pause reason, and the ready card names it, not "starts next"', async () => {
  const db = open(':memory:');
  const lanes = [{ id: 'm', catchAll: true, slots: 2 }];
  hold(db, 'X-1', { ...FAULT, error: 'git fetch: could not resolve host: example.test' }); // a lost network hits every run
  ticket(db, 'T-1');
  const ctl = createController(db, { lanes, slots: 2, runbooks: RUNBOOKS, code: { push: () => 'x' } });
  await ctl.tick();
  assert.equal(db.runsOf('T-1').length, 0, 'the held fault stops the start');
  const { srv, get } = await serve(db, { lanes, slots: 2 });
  try {
    const s = await agrees(get, ['T-1']);
    assert.ok(s.guard, 'the pause reason is not empty');
    const { why } = await get('/api/tickets/T-1/why');
    assert.doesNotMatch(why, /^starts next/);
    assert.match(why, /could not resolve host/, 'the card names the fault that holds it');
  } finally { srv.close(); }
});

test('held-card: a ready card counts the slots the heat cap allows, and never reads "starts next" while the cap is full', async () => {
  const db = open(':memory:');
  const lanes = [{ id: 'm', catchAll: true, slots: 2 }];
  ticket(db, 'R-1');
  db.startRun({ id: 'R-1#1', ticket: 'R-1', job: 'build', lane: 'm' });
  ticket(db, 'T-1');
  db.setHeat({ total: 1, reason: 'hot' });
  const { srv, get } = await serve(db, { lanes, slots: 2 });
  try {
    const s = await agrees(get, ['T-1']);
    assert.equal(s.heat.total, 1);
    const { why } = await get('/api/tickets/T-1/why');
    assert.match(why, /^1st in m, 1 slot/, why);
    assert.match(why, /hot/, 'the card says the heat cap lowers it');
  } finally { srv.close(); }
});

test('held-card: a waiting card names what its run waits for, never only "stage is waiting"', async () => {
  const db = open(':memory:');
  const lanes = [{ id: 'm', catchAll: true, slots: 2 }];
  hold(db, 'A-1', FAULT);
  hold(db, 'B-1', { failure: { error: 'x' }, joins: { ticket: 'A-1', round: 2 } }, question('A-1', 2));
  ticket(db, 'C-1'); db.raw.prepare(`UPDATE tickets SET stage='waiting' WHERE id='C-1'`).run(); // no run of it waits
  hold(db, 'D-1', { release: { tool: 'pkg', machine: 'm1', version: '1.2.0' } }, event('release-wait', { recheck: false }));
  hold(db, 'E-1', { failure: { error: 'boom' } });
  hold(db, 'F-1', { wake: ['pr.opened'] }, event(['pr.opened']));
  hold(db, 'G-1', {});
  const { srv, get } = await serve(db, { lanes, slots: 2 });
  try {
    const why = async id => (await get(`/api/tickets/${id}/why`)).why;
    for (const id of ['A-1', 'B-1', 'C-1', 'D-1', 'E-1', 'F-1', 'G-1']) assert.doesNotMatch(await why(id), /stage is waiting/, id);
    assert.match(await why('A-1'), /push 403: no access/);
    assert.match(await why('B-1'), /A-1/);
    assert.match(await why('D-1'), /pkg/);
    assert.match(await why('E-1'), /boom/);
    assert.match(await why('F-1'), /pr\.opened/);
    assert.match(await why('G-1'), /build\/push/);
    assert.match(await why('C-1'), /no run/);
  } finally { srv.close(); }
});

test('held-card: a ticket held by a ticket in another stream lists that holder with its stream, so the graph draws it', async () => {
  const db = open(':memory:');
  const lanes = [{ id: 'web', key: 'repo', values: ['web'], slots: 1 }, { id: 'api', key: 'repo', values: ['api'], slots: 1 }];
  ticket(db, 'A-1', { repo: 'api' });
  hold(db, 'A-2', FAULT); db.upsertTicket({ id: 'A-2', source: 'test', repo: 'api' });
  hold(db, 'W-1', { failure: { error: 'x' }, joins: { ticket: 'A-2', round: 1 } }, question('A-2', 1)); db.upsertTicket({ id: 'W-1', source: 'test', repo: 'web' });
  ticket(db, 'W-2', { repo: 'web', blockers: ['A-1'] });
  const { srv, get } = await serve(db, { lanes, slots: 2 });
  try {
    const rows = await get('/api/tickets');
    const row = id => rows.find(t => t.id === id);
    assert.deepEqual(row('W-1').heldBy, [{ id: 'A-2', lane: 'api', by: 'question' }], 'a run waiting on a question in another stream');
    assert.deepEqual(row('W-2').heldBy, [{ id: 'A-1', lane: 'api', by: 'blocker' }], 'a blocker in another stream');
    assert.deepEqual(row('A-1').heldBy, []);
    assert.match(row('W-1').explain, /A-2/, 'the card names its holder in its one line');
  } finally { srv.close(); }
});
