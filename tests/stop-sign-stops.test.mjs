// A blocker or a stop sign on an outcome stops every run under it, at any depth, within 10 s of the event that adds it: the job and
// the agent its step started in a process group of its own both end, and the freed slot goes to the next ready ticket in the lane.
// Live 2026-12-15: the runs under an outcome were withdrawn 16 s after its blocker arrived. The engine's own write of the cancel
// does not touch the wake file (the engine listens to it), so the job learned of it only from its slow poll or the late kill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const ENGINE = join(here, 'fixtures', 'job-engine.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Outcome O -> C -> G: the grandchild G runs an agent in its own process group. Outcome P, placed after O, holds R, ready in the same
// one-slot lane. B is open work elsewhere that O will wait on.
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'of-stopstops-'));
  const config = join(dir, 'engine.json');
  writeFileSync(config, JSON.stringify({ dir }));
  const file = join(dir, 'work.db');
  const db = open(file);
  const T = (id, o) => db.upsertTicket({ id, source: 'test', intent: 'open', ...o });
  T('O', { job: 'review' }); T('C', { job: 'review', parent: 'O', outcome: 'O' }); T('G', { job: 'agent', parent: 'C', outcome: 'O' });
  T('P', { job: 'review' }); T('R', { job: 'slow', parent: 'P', outcome: 'P' });
  T('X', { job: 'review' }); T('B', { parent: 'X', outcome: 'X' }); // no job: it never runs, so it stays open
  db.placeOutcome('O', { order: 0 }); db.placeOutcome('P', { order: 1 }); db.placeOutcome('X', { order: 2 });
  const logs = [];
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, log: m => logs.push(m),
    process: { db: file, engine: ENGINE, config } });
  t.after(async () => { await ctl.shutdown({ grace: 100 }); db.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(await ctl.tick(), 1);
  const [run] = ctl.live();
  assert.equal(db.run(run).ticket, 'G', 'the grandchild holds the one slot');
  for (let i = 0; i < 250 && !existsSync(join(dir, 'agent-pid')); i++) await sleep(20);
  const agent = Number(readFileSync(join(dir, 'agent-pid'), 'utf8'));
  assert.ok(alive(agent));
  await sleep(1500); // past the job's first own look at its run, as in a build that has run for a while
  return { db, ctl, run, agent, logs };
}

// The engine's loop: the event wakes a tick, and a tick follows each job's end (the controller wakes on it). A tick every 100 ms
// stands for both; the measured time is from the event to the job's end, the agent's end and the next start.
async function measure({ db, ctl, run, agent }, payload) {
  const at = Date.now();
  db.addEvent({ key: `up:${at}`, source: 'test', type: 'ticket.upsert', ticket: 'O', payload: { id: 'O', ...payload } });
  let ended = null, agentGone = null, next = null;
  // Sampled until all three are seen: the job marks its run cancelled before its process exits, so on a slow machine the next ticket
  // can start in the same tick, before the job has left the live set.
  while (Date.now() - at < 20_000 && (next == null || ended == null || agentGone == null)) {
    await ctl.tick();
    if (ended == null && !ctl.live().includes(run) && db.run(run).state === 'cancelled') ended = Date.now() - at;
    if (agentGone == null && !alive(agent)) agentGone = Date.now() - at;
    if (next == null && db.runsIn('running').some(r => r.ticket === 'R')) next = Date.now() - at;
    await sleep(100);
  }
  return { ended, agentGone, next };
}

for (const [name, payload] of [['a blocker', { blockers: ['B'] }], ['a stop sign', { intent: 'held', signed: true }]]) {
  test(`${name} on an outcome stops its grandchild's job and agent within 10 s, and the slot goes to the next ready ticket`, async t => {
    const s = await setup(t);
    const { ended, agentGone, next } = await measure(s, payload);
    t.diagnostic(`from the event: job ended ${ended} ms, agent ended ${agentGone} ms, next ticket started ${next} ms`);
    assert.equal(s.db.run(s.run).end_reason, 'withdrawn');
    assert.ok(ended != null && ended < 10_000, `the job ended ${ended} ms after the event`);
    assert.ok(agentGone != null && agentGone < 10_000, `the agent's process group ended ${agentGone} ms after the event`);
    assert.ok(next != null && next < 10_000, `the next ready ticket started ${next} ms after the event`);
    assert.equal(s.db.openQuestion('G'), null, 'the agent the cancel ended is no failure to ask about');
    assert.equal(s.db.ticket('G').stage, 'ready', 'a withdrawn run is no stop: its ticket waits for its turn');
  });
}
