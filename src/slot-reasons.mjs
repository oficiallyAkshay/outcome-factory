// One reason for every free slot and every ticket that waits for a place, worked out at each call and never stored.
// The reason of a ticket is the one source in src/router.mjs (explainer(...).explain); the reason of a free slot is read here from the
// same answers and from the one rule of where a run goes (adapters/agent/cells.mjs placesLeft).
// GET /api/cells gives `free` and `waiting`; `outcome-factory slots why` prints them; `slots check --unexplained` counts what has no reason.
import { ENGINE, OTHER, RAILWAY } from './sheets.mjs';
import { REASON_CODES, READY_CODES } from './router.mjs';
import { placesLeft, mayHere } from '../adapters/agent/cells.mjs';
import { SIDE_JOBS, HERE_JOBS } from './job-kinds.mjs';
import { hereWaiting } from './here-wait.mjs';
import { CLOSED_TICKET } from './stage.mjs';
import { clock } from './time.mjs';
import { FULL_SEC } from '../adapters/agent/remote.mjs';

export const SLOT_CODES = ['starts-next', 'no-ready-ticket', 'none-may-run-here', 'machine-down', 'over-load', 'no-fresh-sheet', 'heat'];
export const KINDS = { local: ENGINE, remote: OTHER, burst: RAILWAY };
const PLACE_OF = { local: 'here', remote: 'other', burst: 'cells' };
// May the ticket take a free slot of this kind by the rule: the kind is among the places left to it (its waiting run's failed places count).
const mayOn = (db, t, kind, remote) => !!t && !SIDE_JOBS.has(t.job) && (remote && !HERE_JOBS.has(t.job) ? placesLeft(db, db.runsOf(t.id).find(r => r.state === 'waiting')?.id ?? null, remote).includes(PLACE_OF[kind]) : kind === 'local');
const PHRASE = { blocked: 'wait on a blocker', kids: 'wait on open child tickets', question: 'wait for an answer', signed: 'are held by a stop sign', intent: 'are held by their intent', gate: 'are gates', billing: 'wait on a billing question',
  fixes: 'wait on a fix watch', watch: 'wait for their next look', unchanged: 'wait for something to change', 'no-machine': 'need a machine that has what they need', 'work-elsewhere': 'must run on one machine that has no free slot', 'no-stream': 'sit in no work stream',
  'stream-off': 'sit in a stream that is off', paused: 'wait while starts are paused', 'repo-fault': 'wait on a repository fault', waits: 'wait on an event or a time', 'slots-full': 'wait for a slot', 'launch-fault': 'wait after a failed launch', line: 'wait their turn', heat: 'wait while a machine is hot', cycle: 'sit in a blocker cycle' };
const phrase = code => PHRASE[code] ?? `are held (${code})`;
const countText = counts => Object.entries(counts).map(([c, n]) => `${n} ${phrase(c)}`).join(', ');
// The line beside a free slot that no ready ticket takes. kept: this machine while the rule runs there only work that can run nowhere else.
const freeLine = (kept, ready) => (kept ? 'Free: No this-mac-only tickets waiting'
  : !ready ? 'Free: No ticket is ready to start'
  : ready === 1 ? 'Free: The one ready ticket cannot run here' : `Free: None of the ${ready} ready tickets can run here`);

// The tickets that wait for a place: each open ticket in stage new or ready, and each waiting run that needs a slot to go on (a run that
// waits on an event, a time or a question is no such ticket). explain: explainer(...).explain.
export function waitingOf(db, explain, all = db.tickets()) {
  const out = [];
  for (const t of all) {
    if (!['new', 'ready', 'waiting'].includes(t.stage)) continue;
    const r = explain(t);
    if (t.stage === 'waiting' && !READY_CODES.includes(r.code)) continue;
    out.push({ ticket: t.id, title: t.title ?? null, code: r.code, why: r.text });
  }
  return out;
}

// The free slots of a cell view (src/place.mjs cellView) with one reason each. heat: the slots each machine may fill (GET /api/cells
// heat.slots): a slot that heat cuts is no free slot. Returns { free, waiting }.
// seat: a new seats() of the pass (src/place.mjs): when given, a slot is promised to the tickets that placement gives it, asked in the
// order the start pass asks, so the card and the start read one decision.
export function whyView(db, { view, explain, remote, heat = null, all = db.tickets(), now = db.now(), seat = null }) {
  const waiting = waitingOf(db, explain, all), ready = waiting.filter(w => READY_CODES.includes(w.code));
  const byId = new Map(all.map(t => [t.id, t]));
  const taken = new Set(), free = [];
  const placed = new Map();
  if (seat) for (const w of ready) { const t = byId.get(w.ticket); if (t) placed.set(w.ticket, seat(t)); }
  const counts = () => { const by = {}; for (const w of waiting) by[w.code] = (by[w.code] ?? 0) + 1; return by; };
  const slots = { local: view["local"] ?? [], remote: view.remote ?? [], burst: (view.burstCells ?? []).filter(c => c.state === 'up').map(c => c.run) };
  for (const [kind, rows] of Object.entries(slots)) {
    const cut = Math.max(0, (heat?.[kind === 'burst' ? 'burst' : kind]?.settings ?? 0) - (heat?.[kind === 'burst' ? 'burst' : kind]?.total ?? Infinity));
    let spare = rows.filter(r => r === null).length - cut, above = false;
    // Heat cuts every free slot here, but while a proof check or a review waits and none works here, one of them may start in it (src/place.mjs aboveCap).
    if (kind === 'local' && cut > 0 && spare <= 0 && rows.some(r => r === null) && !rows.some(r => r && HERE_JOBS.has(db.run(r.run)?.job)) && (hereWaiting(db, 'here') || ready.some(w => HERE_JOBS.has(byId.get(w.ticket)?.job)))) { spare = 1; above = true; }
    const kept = kind === 'local' && !!remote && !mayHere(db, null, remote);
    while (spare-- > 0) {
      let code, why, ticket = null, by = null;
      if (kind === 'remote' && Number(view.remoteDownUntil) > now && view.remoteFull) ({ code, why } = { code: 'machine-down', why: `Full: ${view.remoteFull}. Tries again in ${FULL_SEC} seconds.` });
      else if (kind === 'remote' && Number(view.remoteDownUntil) > now) ({ code, why } = { code: 'machine-down', why: `the other machine takes no new run until ${clock(view.remoteDownUntil, { day: true, now })}${view.remoteDownReason ? `: ${view.remoteDownReason}` : ''}` });
      else if (kind === 'remote' && view.remoteHeldFor) ({ code, why } = { code: 'over-load', why: 'the other machine is over its load guard, so no new run goes there' });
      else if (above && !ready.some(w => !taken.has(w.ticket) && HERE_JOBS.has(byId.get(w.ticket)?.job))) ({ code, why } = { code: 'starts-next', why: 'a proof check or a review starts here next, above the heat limit' });
      else if (!waiting.length) ({ code, why } = { code: 'no-ready-ticket', why: freeLine(kept, 0) });
      else {
        const may = w => mayOn(db, byId.get(w.ticket), kind, remote) && (!above || HERE_JOBS.has(byId.get(w.ticket)?.job));
        const pick = ready.find(w => !taken.has(w.ticket) && may(w) && (!seat || placed.get(w.ticket) === kind));
        if (pick) { taken.add(pick.ticket); ({ code, why, ticket } = { code: 'starts-next', why: `${pick.ticket} starts here next`, ticket: pick.ticket }); }
        else if (ready.some(may)) ({ code, why } = { code: 'no-ready-ticket', why: kept ? freeLine(kept) : 'Free: Every ready ticket that can run here already has a slot' });
        else { by = counts(); ({ code, why } = { code: 'none-may-run-here', why: freeLine(kept, ready.length) }); }
      }
      free.push({ kind, code, why, ...(ticket && { ticket }), ...(by && { counts: by }) });
    }
  }
  return { free, waiting };
}

// `outcome-factory slots why`: each free slot and each waiting ticket with its reason, and under a slot the counts of the waiting tickets.
export const whyText = ({ free, waiting }) => [...free.map(f => `free ${f.kind}: ${f.code}: ${f.why}${f.counts ? `\n  waiting: ${countText(f.counts)}` : ''}`), ...waiting.map(w => `waiting ${w.ticket}: ${w.code}: ${w.why}`), `${free.length} free ${free.length === 1 ? 'slot' : 'slots'}, ${waiting.length} waiting ${waiting.length === 1 ? 'ticket' : 'tickets'}`].join('\n');

// `outcome-factory slots check --unexplained`: one number.
//   free slots and waiting tickets with no reason or a code outside the lists
//   + reasons that differ between two reads in a row, or between the route and the card of the same ticket
//   + slot kinds whose `free` entries differ from the count less its busy slots and its heat cut
//   + tickets told to wait for a slot, and slots told no-ready-ticket or none-may-run-here, while the rule gives that slot to a
//     ready ticket that is not running
//   + 1 when the board holds no open ticket
// read(): { view, heat } of the route; explain: the card's explainer.
export function checkUnexplained(db, { read, explain, remote, all = db.tickets() }) {
  const a = read(), b = read();
  const one = r => whyView(db, { view: r.view, explain, remote, heat: r.heat, all }), x = one(a), y = one(b);
  let n = 0;
  for (const f of x.free) if (!f.code || !f.why || !SLOT_CODES.includes(f.code)) n++;
  for (const w of x.waiting) if (!w.code || !w.why || !REASON_CODES.includes(w.code)) n++;
  const key = f => `${f.kind}|${f.code}|${f.why}`;
  if (x.free.map(key).join('\n') !== y.free.map(key).join('\n')) n++;
  const wk = w => `${w.ticket}|${w.code}|${w.why}`;
  if (x.waiting.map(wk).join('\n') !== y.waiting.map(wk).join('\n')) n++;
  const byId = new Map(all.map(t => [t.id, t]));
  for (const w of x.waiting) { const t = byId.get(w.ticket); if (t && explain(t).text !== w.why) n++; }
  const rows = { local: a.view["local"] ?? [], remote: a.view.remote ?? [], burst: (a.view.burstCells ?? []).filter(c => c.state === 'up') };
  for (const [kind, list] of Object.entries(rows)) {
    const cut = Math.max(0, (a.heat?.[kind]?.settings ?? 0) - (a.heat?.[kind]?.total ?? Infinity));
    const busy = list.filter(r => (kind === 'burst' ? r.run : r) !== null).length, want = Math.max(0, list.length - busy - cut);
    const down = kind === 'remote' && (Number(a.view.remoteDownUntil) > db.now() || a.view.remoteHeldFor);
    if (!down && x.free.filter(f => f.kind === kind).length !== want) n++;
  }
  // A ticket held by a failed launch waits for a retry, not for a place: no free slot is owed to it.
  const ready = x.waiting.filter(w => READY_CODES.includes(w.code) && w.code !== 'launch-fault');
  for (const kind of Object.keys(KINDS)) {
    if (!x.free.some(f => f.kind === kind)) continue;
    const given = new Set(x.free.filter(f => f.code === 'starts-next').map(f => f.ticket));
    const hosts = ready.some(w => !given.has(w.ticket) && mayOn(db, byId.get(w.ticket), kind, remote));
    if (hosts) { for (const f of x.free) if (f.kind === kind && ['no-ready-ticket', 'none-may-run-here'].includes(f.code)) n++; for (const w of x.waiting) if (w.code === 'slots-full') n++; }
  }
  if (!all.some(t => t.stage !== 'done' && !CLOSED_TICKET.includes(t.intent ?? 'open'))) n++;
  return n;
}
