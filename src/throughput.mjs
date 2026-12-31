import { ticketOver } from './stage.mjs';
import { lineProof } from './plan-time.mjs';
// The throughput of the factory in one read (GET /api/throughput): how long each work stream runs with no answer from the owner, what
// each wait waits for, what his answers add, the pace of added against finished work, and the usage units and API credit ahead.
// Pure: data in, data out. The queue is played forward in the scheduler's own order (src/router.mjs planState: Urgent first, then the
// outcome's turn, then the ticket's rank), with each place's slots, the machine total and the blockers. Each ticket takes the measured
// slot time of its job, so every hour here is an estimate that moves as work finishes.

// Slot hours of one ticket of each job, measured once by hand: used for a job with too few finished tickets in the window.
export const FIXED = { build: 0.34, review: 0.23 };
export const UNITS_PER_HOUR = 0.57; // usage units one agent-hour takes, measured once by hand
export const MIN_SAMPLE = 5;        // finished tickets of a job (or agent-hours) the window needs before it replaces a fixed rate
export const STEP_CAP_H = 2;        // a run counts at most this long: a run that only waited is not work
import { HOUR } from './time.mjs';
const HOURS_PER_DAY = 24;
const RING = Symbol('ring');
const r2 = n => Math.round(n * 100) / 100;

// The rates of the last `days`: slot hours per finished ticket of each job and usage units per agent-hour. A run holds a slot from
// start to end, cut at STEP_CAP_H. runs: [{ ticket, job, started, ended }] of runs that ended done in the window; units: usage units used.
export function ratesOf(runs, units, fixed = FIXED, days = 7) {
  const per = new Map(), own = {};
  for (const r of runs) {
    const h = Math.min(STEP_CAP_H, Math.max(0, (r.ended - r.started) / HOUR));
    per.set(`${r.job}\0${r.ticket}`, (per.get(`${r.job}\0${r.ticket}`) ?? 0) + h);
  }
  const by = {};
  for (const [k, h] of per) (by[k.split('\0')[0]] ??= []).push(h);
  const hours = {}, measured = {};
  for (const job of Object.keys(fixed)) {
    const xs = by[job] ?? [];
    measured[job] = xs.length >= MIN_SAMPLE;
    hours[job] = measured[job] ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : fixed[job];
    own[job] = xs.length;
  }
  const total = [...per.values()].reduce((a, b) => a + b, 0);
  const known = units != null && total >= MIN_SAMPLE * (fixed.build ?? .3);
  return { days, hours, unitsPerHour: known ? r2(units / total) : UNITS_PER_HOUR, measured: { ...measured, units: known }, tickets: own, agentHours: r2(total) };
}

// The expected work: tickets nobody has filed yet, which reviews, proofs and fixes file while an outcome runs. One rate for the factory:
// the later tickets of the outcomes finished over the last `hours`, for each of their Done-when lines (the Home page's expectedExtra). A
// later ticket is one created more than an hour after the outcome's first; cancelled and stopped ones do not count. Each open line
// then stands for that many tickets still to come. facts: Map outcome -> { lines, ended } (see finishedOutcomes). Answers the tickets
// one line brings, or null with too few finished outcomes.
export const MIN_OUTCOMES = 10;
const LATER = HOUR;
export function expectedExtra(tickets, facts, now, { ticketHours, hours = 168 } = {}) {
  const from = now - hours * HOUR, kids = new Map(), cut = t => t.intent === 'cancelled' || t.stage === 'stopped';
  for (const t of tickets ?? []) if (t.parent && t.kind !== 'gate') (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  let later = 0, lines = 0, outcomes = 0;
  for (const t of tickets ?? []) {
    const all = kids.get(t.id); if (!all || t.stage !== 'done') continue;
    const f = facts?.get(t.id); if (!f || f.ended < from) continue;
    const work = all.filter(k => !kids.has(k.id) && k.job !== 'owner'); if (!work.length) continue;
    const first = Math.min(...work.map(k => k.created));
    later += work.filter(k => k.created > first + LATER && !cut(k)).length; lines += Math.max(1, f.lines); outcomes++;
  }
  if (outcomes < MIN_OUTCOMES || !(ticketHours > 0)) return null;
  return { perLine: later / lines, outcomes };
}

// The rows of the expected work: one for each unmet Done-when line of an open outcome, `each` agent-hours long. It waits for the line's
// own open tickets, since reviews and proofs file their fixes after those; with none, for the outcome's open tickets. With none of those
// only a proof can file it (`late`): it takes no slot from what can run and does not keep the factory busy.
function expectedRows(tickets, each, streamOf) {
  const kids = new Map(), out = [], shut = t => ticketOver(t);
  for (const t of tickets) if (t.parent && t.kind !== 'gate') (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  for (const o of tickets) {
    if (o.parent || !kids.has(o.id) || shut(o)) continue;
    const open = kids.get(o.id).filter(k => !shut(k));
    for (const l of o.lines ?? []) {
      if (l.state === 'met') continue;
      const own = open.filter(k => [k.line].flat().includes(l.line)), first = own.length ? own : open;
      out.push({ id: `${o.id}#${l.line}`, parent: o.id, lane: streamOf(o), job: 'build', stage: o.stage === 'new' ? 'new' : 'ready', intent: 'open', rank: -Infinity,
        blockers: first.map(k => k.id), soon: each, late: !first.length });
    }
  }
  return out;
}
const waitIds = t => (t?.blockedBy?.length ? [...new Set([...(t.blockers ?? []), ...t.blockedBy])] : t?.blockers ?? []);

// tickets: the board's rows. asking: ids with an open question. lanes: [{ id, slots, off }] (work streams, in the app's order). pools:
// [{ id, slots }]. total: the machine's slots. route(t): the place (stream or pool) whose slots t takes, or null. streamOf(t): the
// work stream that holds t. before(a, b): the scheduler's order. used: { place: slots in use }. lines: Map outcome -> its Done-when lines
// (a row's own `lines` otherwise). each: agent-hours one unmet line's expected work takes (0: none). now: the clock the proofs count from.
// holds(t): { from } hours a ticket holds until its own time, or null.
export function plan(tickets, { asking = new Set(), lanes = [], pools = [], total = Infinity, route, streamOf, before, used = {}, hours = FIXED, awaiting = new Set(), lines = null, each = 0, now: clock = Date.now(), holds = () => null } = {}) {
  const filed = lines ? tickets.map(t => (lines.has(t.id) ? { ...t, lines: lines.get(t.id) } : t)) : tickets;
  const all = each ? [...filed, ...expectedRows(filed, each, streamOf)] : filed;
  const byId = new Map(all.map(t => [t.id, t])), kids = new Map(), stream = new Map(lanes.map(l => [l.id, l]));
  for (const t of all) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const cap = new Map([...lanes, ...pools].map(x => [x.id, x.slots]));
  const soon = t => t.soon !== undefined, known = l => l.filter(t => !soon(t));
  // The place and stream of a ticket do not change inside one plan, and the pass below asks for each waiting ticket on every step of its
  // clock: each is worked out once (routing a board of 3,000 tickets for every step held the engine's main thread for most of a second).
  const laneMemo = new Map(), placeMemo = new Map();
  const laneOf = t => (soon(t) ? t.lane : laneMemo.get(t.id) ?? (laneMemo.set(t.id, streamOf(t)), laneMemo.get(t.id)));
  const placeOf = t => (soon(t) ? t.lane : placeMemo.has(t.id) ? placeMemo.get(t.id) : (placeMemo.set(t.id, route(t)), placeMemo.get(t.id)));
  const H = t => t.soon ?? hours[t.job], WORK = t => hours[t.job] !== undefined, shut = ticketOver, kidsOf = id => (kids.get(id) ?? []).filter(k => !shut(k));
  const host = t => (soon(t) ? byId.get(t.parent) : t);
  // An expected row stands where its outcome stands; under the same outcome its filed tickets go first.
  const head = t => (soon(t) ? t.parent : t.parent ?? t.id);
  const order = (a, b) => (!soon(a) && !soon(b) ? before(a, b) : head(a) === head(b) ? soon(a) - soon(b) || String(a.id).localeCompare(String(b.id)) : before(host(a), host(b)));
  const from = t => holds(t)?.from ?? 0;
  // An outcome's review is work while tickets under it are open, and it runs after them. After that only its proofs are left.
  const outcome = t => !t.parent && ((t.lines?.length ?? 0) > 0 || kids.has(t.id));
  const work = all.filter(t => !shut(t) && t.intent === 'open' && WORK(t) && placeOf(t) && stream.has(laneOf(t)) && (!outcome(t) || known(kidsOf(t.id)).length));
  // What a ticket waits on: its open blockers (awaiting: done fault fixes the running engine does not hold yet); and what its outcome waits on.
  const own = t => waitIds(t).filter(b => awaiting.has(b) || (!(t.closedBlockers ?? []).includes(b) && !shut(byId.get(b))));
  const waited = new Map(), waits = t => waited.get(t.id) ?? waited.set(t.id, [...new Set([...own(t), ...(t.parent && byId.has(t.parent) ? own(byId.get(t.parent)) : [])])].filter(b => b !== t.id && b !== t.parent)).get(t.id);
  const proofs = new Map(); // outcome -> the soonest each of its lines' proof can be met
  const proofsOf = t => proofs.get(t.id) ?? proofs.set(t.id, (t.lines ?? []).map(l => ({ line: l, ...lineProof(l, clock, known(kidsOf(t.id)).length > 0) }))).get(t.id);
  // Why a ticket holds for good, or null.
  const stuck = (t, off) => t.intent !== 'open' ? 'paused' : t.stage === 'stopped' ? 'stopped' : t.stage === 'new' ? 'not ready' : t.job === 'owner' ? 'owner step'
    : WORK(t) && !off && stream.get(laneOf(t))?.off ? 'workstream off' : null;
  // The questions a ticket waits on, itself included, through everything before it (a Set); a string when something else holds it for good.
  const memo = new Map();
  const roots = id => {
    if (memo.has(id)) { const m = memo.get(id); return m === RING ? 'ring' : m; }
    memo.set(id, RING); // a ring of tickets holds itself
    const t = byId.get(id), out = new Set(), fin = v => (memo.set(id, v), v);
    if (awaiting.has(id)) return fin('not released');
    if (shut(t)) return fin(out);
    if (asking.has(id)) out.add(id); else { const why = stuck(t); if (why) return fin(why); }
    const before = [...waits(t), ...((WORK(t) && !outcome(t)) || asking.has(id) ? [] : kidsOf(id).map(k => k.id))];
    for (const b of before) { const r = roots(b); if (typeof r === 'string') return fin(r); for (const x of r) out.add(x); }
    return fin(out);
  };
  const can = work.filter(t => typeof roots(t.id) !== 'string'), alone = can.filter(t => !roots(t.id).size), freed = can.filter(t => roots(t.id).size);

  // One pass of the queue: when each ticket starts and ends.
  function play(list) {
    const inPlay = new Set(list.map(t => t.id)), end = new Map(), at = new Map(), taken = new Map(), left = [...list].sort(order), on = [];
    let now = 0, busy = 0; // busy: the slots of the machine total taken
    // The hour an outcome closes: { built, at, line } with the last proof it waits on; at is null while its work is open.
    const closes = new Map();
    const close = t => {
      if (closes.has(t.id)) return closes.get(t.id);
      const ks = kidsOf(t.id); if (inPlay.has(t.id) ? !end.has(t.id) : ks.some(k => !end.has(k.id))) return { at: null };
      const built = inPlay.has(t.id) ? end.get(t.id) : Math.max(0, ...ks.map(k => end.get(k.id)));
      let at = built, line = null;
      for (const p of proofsOf(t)) { const x = p.at ?? built + p.after; if (x > at) { at = x; line = p.line; } }
      const c = { built, at, line }; closes.set(t.id, c); return c;
    };
    const open = (id, seen = new Set()) => { // still open at `now`: an outcome whose last proof is not met, work that has not ended, or a ticket that holds some
      if (seen.has(id)) return false; seen.add(id);
      const t = byId.get(id); if (shut(t)) return false;
      if (outcome(t)) { const c = close(t); return c.at == null || c.at > now + 1e-9; }
      if (inPlay.has(id)) return !(end.get(id) <= now + 1e-9);
      return !WORK(t) && (waits(t).some(b => open(b, seen)) || kidsOf(id).some(k => open(k.id, seen)));
    };
    const ready = t => !waits(t).some(b => open(b)) && !(outcome(t) && kidsOf(t.id).some(k => open(k.id)));
    const held = [...new Set(list.map(from).filter(h => h > 0))], proofWaits = [...new Set(list.flatMap(waits))].map(b => byId.get(b)).filter(b => b && outcome(b));
    const keys = new Map(list.map(t => [t.id, [t.late ? `${placeOf(t)}#late` : placeOf(t), cap.get(placeOf(t)) ?? 0]])); // each ticket's place key and room, once: the loop below visits every waiting ticket at each step
    const key = t => keys.get(t.id)[0];
    let lateLeft = left.filter(t => t.late).length;
    while (left.length || on.length) {
      for (let i = 0; i < left.length;) {
        if (busy >= total && !lateLeft) break; // every slot of the machine is taken and no later ticket bypasses the total: nothing more starts at this hour
        const t = left[i], k = key(t);
        if ((!t.late && busy >= total) || (taken.get(k) ?? 0) >= keys.get(t.id)[1] || from(t) > now + 1e-9 || !ready(t)) { i++; continue; }
        left.splice(i, 1); if (t.late) lateLeft--; const e = now + H(t); at.set(t.id, now); end.set(t.id, e); on.push([e, t]); taken.set(k, (taken.get(k) ?? 0) + 1); if (!t.late) busy++;
      }
      // The next hour something changes: a run ends, a hold ends, or a proof can be met.
      let next = Infinity;
      for (const x of on) next = Math.min(next, x[0]);
      for (const h of held) if (h > now + 1e-9) next = Math.min(next, h);
      for (const o of proofWaits) { const x = close(o).at; if (x != null && x > now + 1e-9) next = Math.min(next, x); }
      if (!Number.isFinite(next)) break; // what is left can never start
      now = next; on.sort((a, b) => a[0] - b[0]);
      while (on.length && on[0][0] <= now + 1e-9) { const [, t] = on.shift(), k = key(t); taken.set(k, taken.get(k) - 1); if (!t.late) busy--; }
    }
    const why = t => waits(t).map(b => byId.get(b)).filter(b => b && outcome(b)).map(o => ({ o, ...close(o) })).filter(c => c.at != null);
    // What t waited for last, and the hour that came: a wait past it is a wait for a slot.
    const after = t => [...waits(t), ...(outcome(t) ? kidsOf(t.id).map(k => k.id) : [])].map(b => byId.get(b)).filter(Boolean).map(b => ({ b, at: outcome(b) ? close(b).at ?? 0 : end.get(b.id) ?? 0 })).sort((a, b) => b.at - a.at)[0] ?? { b: null, at: 0 };
    // dry: the first hour nothing runs, though work may still wait on a proof.
    let dry = 0; for (const [id, x] of [...at].filter(([id]) => !byId.get(id).late).sort((a, b) => a[1] - b[1])) { if (x > dry + .25) break; dry = Math.max(dry, end.get(id)); }
    return { at, end, why, after, close, dry, hours: Math.max(0, ...end.values()) };
  }
  const first = play(alone), then = play(can);
  const sum = l => l.reduce((n, t) => n + H(t), 0), last = (l, p) => Math.max(0, ...l.map(t => p.end.get(t.id) ?? 0));
  const pr = (o, c) => ({ id: o.id, title: o.title ?? o.id, lane: laneOf(o), line: c.line.text, built: r2(c.built) });

  const streams = lanes.map(l => {
    const here = t => laneOf(t) === l.id, mine = alone.filter(here), more = freed.filter(here);
    const base = { id: l.id, ...(l.name && { name: l.name }), slots: l.slots, used: used[l.id] ?? 0 };
    // A paused workstream shows what it would run on its own slots.
    if (l.off) {
      const list = work.filter(t => here(t) && !asking.has(t.id) && !stuck(t, true)), h = l.slots ? sum(known(list)) / l.slots : 0;
      return { ...base, off: true, n: known(list).length, peak: 0, work: r2(sum(known(list))), hours: r2(h), run: h ? [[0, r2(h)]] : [], waits: [], holds: [], add: 0 };
    }
    const whyWait = (t, x) => { const a = first.after(t); if (from(t) > .02 && x <= from(t) + .02) return { why: 'later' }; return x > a.at + .02 || !a.b ? { why: 'slot' } : { why: 'work', on: { id: soon(a.b) ? a.b.parent : a.b.id, title: (soon(a.b) ? byId.get(a.b.parent) : a.b)?.title ?? '' } }; };
    // The stretches it works, and for each pause between two what ended just before the next one could start.
    const spans = mine.filter(t => first.at.has(t.id)).map(t => [first.at.get(t.id), first.end.get(t.id), t]).sort((a, b) => a[0] - b[0]);
    const run = [], parts = [], gaps = [], min = Math.max(.5, Math.min(first.hours, 48) / 12); // a shorter pause is finer than the estimate: the stretch goes on
    for (const [x, y, t] of spans) {
      const p = run.at(-1);
      const by = waits(t).map(b => byId.get(b)).filter(b => b && Math.abs((first.end.get(b.id) ?? -1) - x) < 1e-6 && laneOf(b) !== l.id)[0];
      const c = first.why(t).find(c => c.line && Math.abs(c.at - x) < 1e-6);
      const least = c ? Math.max(.25, first.hours / 100) : by ? .25 : min; // a pause that a proof or another workstream causes always shows
      const add = () => { const b = parts.at(-1); b.all += y - x; if (!soon(t)) b.n++; else b.soon += y - x; };
      if (p && x - p[1] < least) { p[1] = Math.max(p[1], y); add(); continue; }
      const shown = p || x >= .02; // with expected work every blank has its reason, however short
      if (shown) gaps.push({ from: p?.[1] ?? 0, to: x, after: c ? null : by ? laneOf(by) : null, proof: c ? { ...pr(c.o, c), lane: laneOf(c.o) } : null, ...(c || by ? {} : whyWait(t, x)) });
      run.push([shown ? x : 0, y]); parts.push({ all: 0, soon: 0, n: 0 }); add();
    }
    const held = new Map(); // the stream of the question -> agent-hours of this one it holds
    for (const t of more) { const ls = new Set([...roots(t.id)].map(q => laneOf(byId.get(q)))); const k = ls.has(l.id) ? l.id : [...ls][0] ?? null; held.set(k, (held.get(k) ?? 0) + H(t)); }
    const end = run.at(-1)?.[1] ?? 0;
    // Work a question holds may also wait on a running proof of another workstream (its tickets are all done): the longest one shows
    // after the last stretch, before the question.
    const far = new Map();
    for (const t of more) for (const c of then.why(t)) if (c.line && laneOf(c.o) !== l.id && !kidsOf(c.o.id).length && c.at > end + .25) { const f = far.get(c.o.id) ?? far.set(c.o.id, { ...c, n: 0, h: 0 }).get(c.o.id); if (!soon(t)) f.n++; f.h += H(t); }
    const longest = [...far.values()].sort((a, b) => b.at - a.at)[0];
    if (longest) gaps.push({ from: end, to: longest.at, after: null, proof: { ...pr(longest.o, longest), n: longest.n, work: r2(longest.h) } });
    // The proofs that run now with no ticket left under them: each has its line, one after the other, in a wait for a proof or after the last
    // stretch. No work is drawn between them.
    const alonePr = [];
    for (const o of all) if (laneOf(o) === l.id && outcome(o) && !shut(o) && !stuck(o) && roots(o.id)?.size === 0 && !known(kidsOf(o.id)).length) for (const p of proofsOf(o)) if (p.at > 0 && p.line.proof) alonePr.push({ to: p.at, proof: { id: o.id, title: o.title ?? o.id, lane: laneOf(o), line: p.line.text, built: 0 } });
    alonePr.sort((a, b) => a.to - b.to);
    const chain = (at0, till) => { const out = []; for (const p of alonePr) { const at = out.at(-1)?.to ?? at0; if (p.to > at + .25 && p.to < till - .25) out.push({ from: at, to: p.to, after: null, proof: p.proof }); } return out; };
    for (let i = 0; i < gaps.length; i++) if (gaps[i].proof) { const c = chain(gaps[i].from, gaps[i].to); if (c.length) { gaps[i].from = c.at(-1).to; gaps.splice(i, 0, ...c); i += c.length; } }
    gaps.push(...chain(Math.max(end, ...gaps.map(g => g.to)), Infinity));
    const add = Math.max(0, last([...mine, ...more], then) - end), allHeld = [...held.values()].reduce((a, b) => a + b, 0);
    // The most of its slots it fills at once: fewer than its slots with tickets to spare means its own tickets wait on each other.
    // Worked out from the sorted starts and ends: a span holds x when it started by x and has not ended (a walk of every span for each span held the thread for 0.3 s on 3,000 tickets).
    const starts = spans.map(s => s[0]).sort((a, b) => a - b), ends = spans.map(s => s[1]).sort((a, b) => a - b), upTo = (xs, v) => { let lo = 0, hi = xs.length; while (lo < hi) { const m = (lo + hi) >> 1; if (xs[m] <= v) lo = m + 1; else hi = m; } return lo; };
    const peak = Math.max(0, ...spans.map(([x]) => upTo(starts, x + 1e-9) - upTo(ends, x + 1e-9)));
    // Each stretch: its filed work first, and its expected work as the end of it, by their share of its agent-hours.
    const cut = i => run[i][1] - (run[i][1] - run[i][0]) * (parts[i].all ? parts[i].soon / parts[i].all : 0);
    const solid = run.map(([x], i) => [r2(x), r2(cut(i)), parts[i].n, r2(parts[i].all - parts[i].soon)]).filter((_, i) => parts[i].n), later = run.map(([, y], i) => [r2(cut(i)), r2(y), r2(parts[i].soon)]).filter(q => q[2] > 0);
    const extra = mine.filter(soon);
    const rw = g => ({ ...g, from: r2(g.from), to: r2(g.to) });
    return { ...base, off: false, n: known(mine).length, peak, work: r2(sum(known(mine))), hours: r2(end), run: run.map(([a, b]) => [r2(a), r2(b)]), filed: solid, soon: later,
      more: r2(extra.reduce((n, t) => n + t.soon, 0)), lines: extra.length, waits: gaps.map(rw), add: r2(add),
      holds: [...held].map(([from, h]) => ({ from, work: r2(h), hours: r2(allHeld ? Math.min(add, allHeld / Math.max(1, l.slots)) * h / allHeld : 0) })) };
  });

  // One line for each pair of work streams where an open outcome of one waits on an open outcome of the other (the outcome links of the graph,
  // the blockers of the outcome's own ticket), also when the held stream has other work. It starts where the blocking outcome ends in the plan
  // (`at`, null while a question or a stopped ticket holds it). A pair a pause or a proof already draws gets no second line.
  const pairs = new Map();
  for (const h of all) {
    if (!outcome(h) || shut(h) || h.parent || h.intent !== 'open' || !stream.has(laneOf(h))) continue;
    for (const b of own(h)) {
      const bt = byId.get(b), o = bt && (bt.parent ? byId.get(bt.parent) : bt);
      if (!o || o === h || shut(o) || !outcome(o) || o.parent || laneOf(o) === laneOf(h) || !stream.has(laneOf(o))) continue;
      const k = `${laneOf(o)}>${laneOf(h)}`, p = pairs.get(k) ?? pairs.set(k, { from: laneOf(o), to: laneOf(h), blocker: null, at: null, held: [] }).get(k), c = then.close(o).at;
      if (!p.held.some(x => x.id === h.id)) p.held.push({ id: h.id, title: h.title ?? h.id });
      if (!p.blocker || (c != null && (p.at == null || c < p.at))) { p.blocker = { id: o.id, title: o.title ?? o.id }; p.at = c; }
    }
  }
  const drawn = p => !!streams.find(x => x.id === p.to)?.waits?.some(w => w.after === p.from || (w.proof && w.proof.lane === p.from));
  const holdLines = [...pairs.values()].filter(p => !drawn(p)).map(p => ({ ...p, at: p.at == null ? null : r2(p.at) }));

  // Held and parked work, by why: parked is work of a paused workstream; the rest holds for the reason of its first stuck link.
  const parked = known(work).filter(t => stream.get(laneOf(t))?.off), heldBy = {};
  for (const t of known(work)) { const r = roots(t.id); if (typeof r === 'string' && r !== 'workstream off') heldBy[r] = r2((heldBy[r] ?? 0) + H(t)); }
  const rest = known(work).filter(t => typeof roots(t.id) === 'string');
  return { streams, holdLines, spans: [...first.at].map(([id, x]) => [r2(x), r2(first.end.get(id))]), hours: r2(first.hours), dry: r2(first.dry), add: r2(Math.max(0, then.dry - first.dry)),
    work: r2(sum(known(alone))), freed: r2(sum(known(freed))), freedMore: r2(sum(freed) - sum(known(freed))), n: known(alone).length, held: known(work).length - known(can).length, open: known(work).length, queued: r2(sum(work)),
    parked: { n: parked.length, hours: r2(sum(parked)), paused: r2(sum(rest.filter(t => stream.get(laneOf(t))?.off))), stopped: r2(sum(rest.filter(t => !stream.get(laneOf(t))?.off))) }, heldBy };
}

// Pace: agent-hours added each hour against those done each hour over the last `hours`. Above 1, work arrives faster than it is finished.
// finished: Map ticket id -> { ended, job } of its last done run. A finished ticket counts at the end of its last run: its `updated` also
// moves when it is edited later (one day's count was about 15 percent too high). One that never ran counts at `updated`. An outcome is not
// work (its tickets are), and cancelled work is neither added nor done.
export function pace(tickets, finished, now, hoursOf = FIXED, hours = 24) {
  const from = now - hours * HOUR, parents = new Set(tickets.map(t => t.parent).filter(Boolean)), out = { added: 0, done: 0, addedN: 0, doneN: 0 };
  for (const t of tickets) {
    if (parents.has(t.id) || !(t.parent || hoursOf[t.job]) || t.intent === 'cancelled') continue;
    const run = finished.get(t.id), h = hoursOf[t.job] ?? hoursOf[run?.job] ?? hoursOf.build;
    if (t.created >= from) { out.added += h; out.addedN++; }
    if (t.stage === 'done' && (run?.ended ?? t.updated) >= from) { out.done += h; out.doneN++; }
  }
  for (const k of ['added', 'done']) out[k] = r2(out[k] / hours);
  return { ...out, hours, ratio: out.done ? r2(out.added / out.done) : null };
}

// What is left of the usage units over the next days: the use ahead, each refill, and when nothing is left. A run draws on the account
// that refills soonest. spans: [[start, end], …] in hours from now. Points are kept every `every` hours so the answer stays small.
export function unitsAhead(units, spans = [], perHour = UNITS_PER_HOUR, now = Date.now(), hours = 7 * HOURS_PER_DAY, every = 6) {
  const acc = (units?.accounts ?? []).filter(a => Number.isFinite(a.left)).map(a => ({ left: a.left, at: Number.isFinite(a.resetsAt) ? (a.resetsAt - now) / HOUR : Infinity }));
  if (!acc.length) return null;
  const sum = () => acc.reduce((n, a) => n + a.left, 0), points = [[0, r2(sum())]], refills = [], step = 1 / 6;
  const load = new Float64Array(Math.ceil(hours / step));
  for (const [a, b] of spans) for (let i = Math.max(0, Math.floor(a / step)); i < load.length && i * step < b; i++) load[i] += Math.max(0, Math.min(b, (i + 1) * step) - Math.max(a, i * step));
  let uses = 0, out = null, next = every;
  for (let i = 0; i < load.length; i++) {
    const t = i * step;
    let need = load[i] * perHour;
    for (const a of [...acc].sort((x, y) => x.at - y.at)) { const take = Math.min(a.left, need); a.left -= take; need -= take; uses += take; }
    if (need > 1e-6 && out == null) out = r2(t);
    for (const a of acc) while (a.at <= t + step) { const add = 100 - a.left; a.left = 100; a.at += 7 * HOURS_PER_DAY; if (add >= .5) refills.push({ at: r2(t + step), add: r2(add) }); }
    if (t + step >= next - 1e-9) { points.push([r2(t + step), r2(sum())]); next += every; }
  }
  return { points, refills, uses: r2(uses), out, hours, perHour };
}

// The API credit. Each key gets a monthly grant; a grant lasts 33 days, so what is left of the old one expires 3 days after the new one
// lands. A key whose source says when its grant expires (`expiresAt`) uses that day. Spend goes on at the pace since each key's last grant,
// on the grant that expires first. Answers { points, refills: [{ at, add }], expires: [{ at, lost }], day, hours }.
export const GRANT_USD = 200, GRANT_LEAD_DAYS = 3, GRANT_DAYS = 33;
export function creditAhead(credit, now = Date.now(), hours = 30 * HOURS_PER_DAY, every = 24) {
  const keys = (credit?.keys ?? []).filter(k => Number.isFinite(k.usd) && Number.isFinite(k.nextAt));
  if (!keys.length) return null;
  const lots = [], due = []; let day = 0;
  for (const k of keys) {
    const next = (k.nextAt - now) / HOUR + 12, since = GRANT_DAYS - GRANT_LEAD_DAYS - next / HOURS_PER_DAY;
    day += Math.max(0, GRANT_USD - k.usd) / Math.max(1, since);
    const told = Number.isFinite(k.expiresAt) && k.expiresAt > now ? (k.expiresAt - now) / HOUR : null;
    lots.push({ left: k.usd, end: told ?? next + GRANT_LEAD_DAYS * HOURS_PER_DAY, told: told !== null }); due.push(next);
  }
  const sum = () => lots.reduce((n, l) => n + l.left, 0), points = [[0, r2(sum())]], refills = [], expires = [];
  for (let t = 1; t <= hours; t++) {
    let need = day / HOURS_PER_DAY;
    for (const l of lots.sort((a, b) => a.end - b.end)) { const take = Math.min(l.left, need); l.left -= take; need -= take; }
    for (const l of lots) if (l.end <= t && l.end > t - 1) { if (l.left >= .5) expires.push({ at: t, lost: r2(l.left), told: l.told }); l.left = 0; }
    for (const d of due) if (d <= t && d > t - 1) { lots.push({ left: GRANT_USD, end: d + GRANT_DAYS * HOURS_PER_DAY, told: false }); refills.push({ at: t, add: GRANT_USD }); }
    if (t % every === 0) points.push([t, r2(sum())]);
  }
  return { points, refills, expires, day: r2(day), hours };
}

// The work the factory filed itself while it judged an outcome over the last `hours` (the Home page's selfFiled): a fix a review or a proof
// check filed on its outcome while it ran. A part a build left undone or a fault it found is filed by that build. runs: [started, ended or
// null, ticket, job]. Answers { review, proof, open, n, hours } in agent-hours.
const BUILD = t => /^Build what \S+ left undone/.test(t.title ?? '') || /^Found by [A-Z]+-\d+/m.test(t.body ?? '') || /^Revert: /.test(t.title ?? '');
export function filedWhileJudging(tickets, runs, now, hoursOf = FIXED, hours = 168) {
  const from = now - hours * HOUR, by = new Map(), out = { review: 0, proof: 0, open: 0, n: 0, hours };
  for (const r of runs) (by.get(r[2]) ?? by.set(r[2], []).get(r[2])).push(r);
  for (const t of tickets) {
    if (!(t.created >= from) || !t.parent || t.intent === 'cancelled' || !t.roles?.includes('engine') || BUILD(t)) continue;
    const run = (by.get(t.parent) ?? []).filter(r => r[0] <= t.created && (r[1] ?? now) + 5000 >= t.created).sort((a, b) => b[0] - a[0])[0]; if (!run) continue;
    const h = hoursOf[t.job] ?? hoursOf.build; out[run[3] === 'review' ? 'review' : 'proof'] += h; out.n++; if (t.stage !== 'done') out.open += h;
  }
  for (const k of ['review', 'proof', 'open']) out[k] = r2(out[k]);
  return out;
}

// The outcomes finished over the last `hours` that the expected work needs: for each, its count of Done-when lines and the end of its last
// run (the Home page's maybeFinished and factsOf). ended(id): the end of its last run, or null. lines(id): its count of lines.
export function finishedOutcomes(tickets, now, ended, lines, hours = 168) {
  const heads = new Set(tickets.filter(t => t.parent && t.kind !== 'gate').map(t => t.parent));
  return tickets.filter(t => t.stage === 'done' && heads.has(t.id) && t.updated >= now - hours * HOUR).map(t => ({ id: t.id, lines: lines(t.id), ended: ended(t.id) || t.updated }));
}
