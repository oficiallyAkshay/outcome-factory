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
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, log: m => logs.push({ m, at: Date.now() }),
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
// stands for both. The stop is waited for up to a long limit (a busy runner can hold a process back for many seconds), and the
// 10 s is judged from the engine's own records, never from the runner's clock around them: the tick that saw the event, the engine's
// log line of the stop it sent, the end time it wrote on the run and the start time it wrote on the next run.
const LIMIT_MS = 90_000;
async function measure({ db, ctl, run, agent, logs }, payload) {
  const at = Date.now();
  db.addEvent({ key: `up:${at}`, source: 'test', type: 'ticket.upsert', ticket: 'O', payload: { id: 'O', ...payload } });
  const tickAt = [];
  let ended = false, agentGone = false, next = null;
  // Sampled until all three are seen: the job marks its run cancelled before its process exits, so on a slow machine the next ticket
  // can start in the same tick, before the job has left the live set.
  while (Date.now() - at < LIMIT_MS && !(next && ended && agentGone)) {
    tickAt.push(Date.now());
    await ctl.tick();
    if (!ended && !ctl.live().includes(run) && db.run(run).state === 'cancelled') ended = true;
    if (ended && !agentGone && !alive(agent)) agentGone = true;
    if (!next) next = db.runsIn('running').find(r => r.ticket === 'R') ?? null;
    await sleep(100);
  }
  const sent = logs.find(l => /^G withdrawn/.test(l.m))?.at ?? null;
  const seen = sent == null ? null : Math.max(...tickAt.filter(x => x <= sent));
  return { ended, agentGone, next, sent, seen, endedAt: db.run(run).ended, nextAt: next?.started ?? null };
}

for (const [name, payload] of [['a blocker', { blockers: ['B'] }], ['a stop sign', { intent: 'held', signed: true }]]) {
  test(`${name} on an outcome stops its grandchild's job and agent within 10 s, and the slot goes to the next ready ticket`, async t => {
    const s = await setup(t);
    const m = await measure(s, payload);
    t.diagnostic(`engine records: stop sent ${m.sent - m.seen} ms after the tick that saw the event, job ended ${m.endedAt - m.sent} ms and next ticket started ${m.nextAt - m.sent} ms after the stop`);
    assert.equal(s.db.run(s.run).end_reason, 'withdrawn');
    assert.ok(m.sent != null, 'the engine never sent the stop');
    assert.ok(m.sent - m.seen < 10_000, `the engine sent the stop ${m.sent - m.seen} ms after the tick that saw the event`);
    assert.ok(m.ended && m.endedAt - m.sent < 10_000, `the job ended ${m.endedAt - m.sent} ms after the stop was sent`);
    assert.ok(m.agentGone, "the agent's process group never ended");
    assert.ok(m.next && m.nextAt - m.sent < 10_000, `the next ready ticket started ${m.nextAt - m.sent} ms after the stop was sent`);
    assert.equal(s.db.openQuestion('G'), null, 'the agent the cancel ended is no failure to ask about');
    assert.equal(s.db.ticket('G').stage, 'ready', 'a withdrawn run is no stop: its ticket waits for its turn');
  });
}
