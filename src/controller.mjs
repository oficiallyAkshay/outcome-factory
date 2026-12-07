// The controller loop: read events, reclaim expired claims, plan slots, start jobs, resume waiting jobs.
import { plan, openQuestion } from './router.mjs';
import { runJob } from './runner.mjs';
import { takeNote } from './questions.mjs';
import { modeOf } from './lanes.mjs';

export function createController(db, cfg) {
  let { lanes = [], slots = 1, runbooks = {}, code = {}, waits = {}, adapters = {}, log = () => {}, guard, awake } = cfg;
  // Hot reload: swap lanes, slots and runbooks between ticks; a running job keeps what it started with.
  const configure = next => ({ lanes = lanes, slots = slots, runbooks = runbooks } = next);
  let seq = 0;
  let pausedUntil = 0; // a capacity event: every account is exhausted, so no new job starts until then

  function handle(ev) {
    const p = ev.payload;
    if (ev.type === 'ticket.upsert') db.upsertTicket({ ...p, source: ev.source });
    if (ev.type === 'ticket.done' && ev.ticket) db.setStage(ev.ticket, 'done');
    if (ev.type === 'capacity') pausedUntil = p.state === 'exhausted' ? (p.until ?? Infinity) : 0;
    return ev.type === 'note' && ev.ticket
      ? takeNote(db, ev.ticket, { id: ev.key, text: p.text, source: ev.source, thread: p.thread ?? null }, { interpret: adapters.agent?.interpret, reply: adapters })
      : null;
  }

  async function launch(ticket, lane, runId) {
    const runbook = runbooks[ticket.job];
    if (!runbook) { db.endRun(runId, 'failed'); db.setStage(ticket.id, 'stopped'); log(`no runbook ${ticket.job}`); return; }
    // The machine stays awake while any job runs (the platform adapter's sleep blocker).
    awake?.acquire();
    let res;
    try { res = await runJob(db, { run: runId, runbook, ticket, runbooks, code, waits, adapters }); }
    finally { awake?.release(); }
    if (res.state === 'done') { db.endRun(runId, 'done'); db.setStage(ticket.id, 'done'); await adapters.agent?.finish?.({ run: runId }); }
    else if (res.state === 'waiting') { db.endRun(runId, 'waiting'); db.setStage(ticket.id, 'waiting'); }
    else if (/^capacity:/.test(res.error ?? '')) { db.endRun(runId, 'paused'); db.setStage(ticket.id, 'ready'); }
    else { db.endRun(runId, 'failed'); db.setStage(ticket.id, 'stopped'); db.addEntry({ ticket: ticket.id, kind: 'finding', body: res }); }
    log(`${ticket.id} ${res.state}`);
  }

  async function tick() {
    for (const ev of db.pendingEvents()) { await handle(ev); db.markHandled(ev.key); }
    for (const r of db.expiredRuns()) { db.endRun(r.id, 'expired'); db.setStage(r.ticket, 'ready'); }
    // A waiting run resumes when its wait check now passes; its finished steps are skipped.
    const jobs = [];
    if (db.now() < pausedUntil) return 0;
    for (const r of db.runs(`state='waiting'`)) {
      const t = db.ticket(r.ticket);
      if (!['waiting', 'ready'].includes(t.stage) || openQuestion(db, t.id)) continue;
      db.raw.prepare(`UPDATE runs SET state='running', claim_until=? WHERE id=?`).run(db.now() + 15 * 60_000, r.id);
      db.setStage(t.id, 'running');
      jobs.push(launch(t, r.lane, r.id));
    }
    // Each mode plans on its own: lanes in another mode keep their tickets but get no slot.
    // A plan-only lane records each pick once and starts nothing, so it takes no slot from a live lane.
    const inMode = m => lanes.map(l => (modeOf(l) === m ? l : { ...l, min: 0, max: 0 }));
    for (const { ticket, lane } of plan(db, inMode('plan-only'), slots))
      db.addEntry({ ticket: ticket.id, kind: 'plan', body: { lane, job: ticket.job, rank: ticket.rank }, key: `plan:${lane}:${ticket.id}` });
    // A busy machine (CPU or memory, from the platform adapter's guard) starts no new slots this tick.
    const load = guard ? await guard() : null;
    if (load?.busy) log(`busy, no new slots: ${load.reason}`);
    for (const { ticket, lane } of load?.busy ? [] : plan(db, inMode('live'), slots)) {
      const runId = `${ticket.id}#${db.now()}-${++seq}`;
      if (!db.startRun({ id: runId, ticket: ticket.id, job: ticket.job, lane })) continue;
      db.setStage(ticket.id, 'running', { lane });
      jobs.push(launch(ticket, lane, runId));
    }
    await Promise.all(jobs);
    return jobs.length;
  }

  return { tick, configure };
}
