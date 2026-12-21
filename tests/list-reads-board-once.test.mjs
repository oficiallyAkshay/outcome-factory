// The pages of one ticket list, and the polls of several windows, share one read of the board while nothing has changed.
// Rebuilding the board for every page kept the engine too busy to finish its tick (owner's board, 2026-12-12).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';

test('list-reads-board-once: repeated list pages read every ticket once until the database changes', async () => {
  const db = open();
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
  let reads = 0; const tickets = db.tickets.bind(db); db.tickets = (...a) => (reads++, tickets(...a));
  const srv = createApi(db, {}).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/tickets?limit=10&offset=0`)).status, 200);
    const once = reads;
    for (const off of [10, 20, 0]) assert.equal((await fetch(`${base}/api/tickets?limit=10&offset=${off}`)).status, 200);
    const first = reads;
    assert.equal(first - once, 0, `three more pages read every ticket ${first - once} more times`);
    db.upsertTicket({ id: 'T-new', source: 't', job: 'build', intent: 'open' });
    const r = await (await fetch(`${base}/api/tickets/T-new`)).json();
    assert.equal(r.id, 'T-new');
    assert.ok(reads > first, 'a change reads the board again');
  } finally { srv.close(); }
});

// A running agent writes what it does now (its act) up to every 1.5 s, and each write sends every open window a whole-board read
// (live 2026-12-20: three windows, 3,200 tickets, the engine 18 percent busy). An act changes no reason, lane or order: the board
// read stays, and the list shows the new act. Any other change to the run reads the board again.
test('list-reads-board-once: an agent act write keeps the board read and the list shows the new act', async () => {
  const db = open();
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-0#1', ticket: 'T-0', job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  db.setStep('T-0#1', 'build/code', 'running');
  let reads = 0; const tickets = db.tickets.bind(db); db.tickets = (...a) => (reads++, tickets(...a));
  const srv = createApi(db, {}).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const act = async () => (await (await fetch(`${base}/api/tickets?limit=100`)).json()).find(t => t.id === 'T-0').now?.act;
  try {
    db.noteAct('T-0#1', 'Reading the code');
    assert.equal(await act(), 'Reading the code');
    const once = reads;
    db.noteAct('T-0#1', 'Running the tests');
    assert.equal(await act(), 'Running the tests', 'the list shows the new act');
    assert.equal(reads - once, 0, `an act write read every ticket ${reads - once} more times`);
    db.moveRun('T-0#1', ['running'], 'waiting');
    await act();
    assert.ok(reads > once, 'a run state change reads the board again');
  } finally { srv.close(); }
});

// A running job writes its step about every 30 s, and each write built the board again (main after pull request 427: two builds in
// each 10 s with one job). A step write that leaves every waiting step as it was changes no reason, lane or order: the board read
// stays, and the list shows the new step. A step that starts to wait reads the board again, so the reasons say what it waits for.
test('list-reads-board-once: a running step write keeps the board read; a step that starts to wait reads it again', async () => {
  const db = open();
  for (let i = 0; i < 30; i++) db.upsertTicket({ id: `T-${i}`, source: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-0#1', ticket: 'T-0', job: 'build', lane: 'm', ttl: 86_400_000, owner: 'job' });
  db.setStep('T-0#1', 'build/code', 'running');
  let reads = 0; const tickets = db.tickets.bind(db); db.tickets = (...a) => (reads++, tickets(...a));
  const srv = createApi(db, {}).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const now = async () => (await (await fetch(`${base}/api/tickets?limit=100`)).json()).find(t => t.id === 'T-0').now;
  try {
    assert.equal((await now()).step, 'build/code');
    const once = reads;
    db.setStep('T-0#1', 'build/code', 'done');
    db.setStep('T-0#1', 'build/test', 'running');
    assert.equal((await now()).step, 'build/test', 'the list shows the new step');
    assert.equal(reads - once, 0, `a running step write read every ticket ${reads - once} more times`);
    db.setStep('T-0#1', 'build/test', 'waiting', { wake: ['pr.merged'], until: { kind: 'event', events: ['pr.merged'] } });
    assert.equal((await now()).state, 'waiting');
    assert.ok(reads > once, 'a step that starts to wait reads the board again');
  } finally { srv.close(); }
});
