// A replay of the live board with one job running: the engine's CPU in 10 seconds stays under a bar set in calibration loops. The board, the engine and
// the measured window are tests/fixtures/serve-idle.mjs; the live client load and the live board are in the two files beside this one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { runbooks, waits } from './fixtures/replay-engine.mjs';
import { BUSY_MAX, TICKS_MAX, WINDOW_MS, DAY, headers, replay, report } from './fixtures/serve-idle.mjs';

test(`a replay of the live board with one job running keeps the engine under ${BUSY_MAX} calibration loops of CPU in ${WINDOW_MS / 1000} s`, { timeout: 60_000 }, async () => {
  const r = await replay(base => {
    const stream = new AbortController();
    fetch(`${base}/api/stream`, { headers, signal: stream.signal }).then(r => r.body.pipeTo(new WritableStream())).catch(() => {});
    // Each poll shares the stream's signal: a poll still connecting when the window ends would leave its socket open in the shared test process.
    const poll = async u => { try { await (await fetch(base + u, { headers, signal: stream.signal })).arrayBuffer(); } catch {} };
    const t = setInterval(() => { for (const u of ['/api/tickets', '/api/lanes', '/api/stats']) poll(u); }, 1000);
    return () => { clearInterval(t); stream.abort(); };
  });
  report(r, 'one app polling each second');
  assert.equal(r.waiting, 22, 'the 22 runs still wait');
  assert.ok(r.ticks <= TICKS_MAX, `the engine ticked ${r.ticks} times in the window, over ${TICKS_MAX}`);
  assert.ok(r.units <= BUSY_MAX, `the engine used ${r.units.toFixed(1)} calibration loops of CPU (${(r.cpuMs / 1000).toFixed(2)} CPU s, loop ${r.calibMs.toFixed(1)} ms, ${r.ticks} ticks), over ${BUSY_MAX}`);
});

// The same hold, in one process: a run whose failure question closed with no answer arms no timer and starts no job; one whose
// question gets its answer goes on at the next tick.
test('a run held on its own failure question goes on only when that question has its answer', async () => {
  let t = Date.now();
  const db = open(':memory:', { now: () => t, log: () => {} });
  for (const id of ['A', 'B']) {
    db.upsertTicket({ id, source: 'test', title: id, job: 'build', intent: 'open' });
    db.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'm', ttl: DAY, owner: 'me' });
    db.addEntry({ ticket: id, kind: 'question', round: 1, key: `q:${id}:1`, body: { text: 'Try again, or drop it?', choices: [{ label: 'Try again' }, { label: 'Drop it' }] } });
    db.setStep(`${id}#1`, 'build/merged', 'waiting', { failure: { error: 'conflict', kind: 'fatal', class: 'other' }, asked: 1, until: { kind: 'question', ticket: id, round: 1, answer: true } });
    db.moveRun(`${id}#1`, ['running'], 'waiting');
  }
  db.upsertTicket({ id: 'A', source: 'test', title: 'A', job: 'build', intent: 'closed' }); // the ticket closes after its run started
  db.addEntry({ ticket: 'A', kind: 'note', round: 1, key: 'settled:A:1', body: { text: 'Question 1 is closed with no answer needed: the ticket was closed in the tracker.' } });
  t += 3_600_000; // an hour later: each wait's recheck time has passed
  const slots = Number(process.env.OF_REPLAY_JOBS ?? 1); // a slot for each running job, so the engine stops none of them
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots }], slots, ttl: DAY, log: () => {}, runbooks, waits, code: {} });
  try {
    await ctl.tick(); await ctl.settle();
    assert.equal(db.run('A#1').epoch, 0, 'the run of the closed question starts no job');
    assert.equal(db.run('B#1').epoch, 0, 'the run of the open question starts no job');
    assert.equal(ctl.nextDue(), null, 'no wait arms a timer');
    db.addEntry({ ticket: 'B', kind: 'answer', round: 1, key: 'a:B:1', body: { choice: 'Try again' } });
    await ctl.tick(); await ctl.settle();
    assert.equal(db.run('A#1').epoch, 0);
    assert.equal(db.step('B#1', 'build/merged').output?.failure, undefined, 'the answered run went on and checked its wait again');
    assert.equal(db.run('B#1').state, 'waiting');
  } finally { await ctl.shutdown({ grace: 10 }); db.close(); }
});
