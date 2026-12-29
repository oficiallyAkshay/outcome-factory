import { ticketOver } from './stage.mjs';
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

// tickets: the board's rows. asking: ids with an open question. lanes: [{ id, slots, off }] (work streams, in the app's order). pools:
// [{ id, slots }]. total: the machine's slots. route(t): the place (stream or pool) whose slots t takes, or null. streamOf(t): the
// work stream that holds t. before(a, b): the scheduler's order. used: { place: slots in use }.
export function plan(tickets, { asking = new Set(), lanes = [], pools = [], total = Infinity, route, streamOf, before, used = {}, hours = FIXED, awaiting = new Set() } = {}) {
  const byId = new Map(tickets.map(t => [t.id, t])), kids = new Map(), stream = new Map(lanes.map(l => [l.id, l]));
  for (const t of tickets) if (t.parent) (kids.get(t.parent) ?? kids.set(t.parent, []).get(t.parent)).push(t);
  const cap = new Map([...lanes, ...pools].map(x => [x.id, x.slots]));
  const H = t => hours[t.job], WORK = t => hours[t.job] !== undefined;
  const shut = ticketOver;
  const work = tickets.filter(t => !shut(t) && t.intent === 'open' && WORK(t) && route(t) && stream.has(streamOf(t)));
  const waits = t => (t.blockers ?? []).filter(b => awaiting.has(b) || (!(t.closedBlockers ?? []).includes(b) && !shut(byId.get(b)))); // awaiting: done fault fixes the running engine does not hold yet
  // Why a ticket holds for good, or null.
  const stuck = (t, off) => t.intent !== 'open' ? 'paused' : t.stage === 'stopped' ? 'stopped' : t.stage === 'new' ? 'not ready' : t.job === 'owner' ? 'owner step'
    : WORK(t) && !off && stream.get(streamOf(t))?.off ? 'workstream off' : null;
  // The questions a ticket waits on, itself included, through everything before it (a Set); a string when something else holds it for good.
  const memo = new Map();
  const roots = id => {
    if (memo.has(id)) { const m = memo.get(id); return m === RING ? 'ring' : m; }
    memo.set(id, RING); // a ring of tickets holds itself
    const t = byId.get(id), out = new Set(), fin = v => (memo.set(id, v), v);
    if (awaiting.has(id)) return fin('not released');
    if (shut(t)) return fin(out);
    if (asking.has(id)) out.add(id); else { const why = stuck(t); if (why) return fin(why); }
    const before = [...waits(t), ...(WORK(t) || asking.has(id) ? [] : (kids.get(id) ?? []).filter(k => !shut(k)).map(k => k.id))];
    for (const b of before) { const r = roots(b); if (typeof r === 'string') return fin(r); for (const x of r) out.add(x); }
    return fin(out);
  };
  const can = work.filter(t => typeof roots(t.id) !== 'string'), alone = can.filter(t => !roots(t.id).size), freed = can.filter(t => roots(t.id).size);

  // One pass of the queue: when each ticket starts and ends.
  function play(list) {
    const inPlay = new Set(list.map(t => t.id)), end = new Map(), at = new Map(), taken = new Map(), left = [...list].sort(before), on = [];
    let now = 0;
    const open = (id, seen = new Set()) => { // still open at `now`: work in this pass that has not ended, or an outcome that holds some
      if (seen.has(id)) return false; seen.add(id);
      if (inPlay.has(id)) return !(end.get(id) <= now + 1e-9);
      const t = byId.get(id); if (shut(t) || WORK(t)) return false;
      return waits(t).some(b => open(b, seen)) || (kids.get(id) ?? []).some(k => open(k.id, seen));
    };
    while (left.length || on.length) {
      for (let i = 0; i < left.length && on.length < total;) {
        const t = left[i], p = route(t);
        if ((taken.get(p) ?? 0) >= (cap.get(p) ?? 0) || waits(t).some(b => open(b))) { i++; continue; }
        left.splice(i, 1); const e = now + H(t); at.set(t.id, now); end.set(t.id, e); on.push([e, t]); taken.set(p, (taken.get(p) ?? 0) + 1);
      }
      if (!on.length) break; // what is left can never start
      on.sort((a, b) => a[0] - b[0]); now = on[0][0];
      while (on.length && on[0][0] <= now + 1e-9) { const [, t] = on.shift(); taken.set(route(t), taken.get(route(t)) - 1); }
    }
    return { at, end, hours: Math.max(0, ...end.values()) };
  }
  const first = play(alone), then = play(can);
  const sum = l => l.reduce((n, t) => n + H(t), 0), last = (l, p) => Math.max(0, ...l.map(t => p.end.get(t.id) ?? 0));

  const streams = lanes.map(l => {
    const here = t => streamOf(t) === l.id, mine = alone.filter(here), more = freed.filter(here);
    const base = { id: l.id, ...(l.name && { name: l.name }), slots: l.slots, used: used[l.id] ?? 0 };
    // A paused workstream shows what it would run on its own slots.
    if (l.off) {
      const list = work.filter(t => here(t) && !asking.has(t.id) && !stuck(t, true)), h = l.slots ? sum(list) / l.slots : 0;
      return { ...base, off: true, n: list.length, work: r2(sum(list)), hours: r2(h), run: h ? [[0, r2(h)]] : [], waits: [], holds: [], add: 0 };
    }
    // The stretches it works, and for each pause between two what ended just before the next one could start.
    const spans = mine.filter(t => first.at.has(t.id)).map(t => [first.at.get(t.id), first.end.get(t.id), t]).sort((a, b) => a[0] - b[0]);
    const run = [], gaps = [], min = Math.max(.5, first.hours / 12); // a shorter pause is finer than the estimate: the stretch goes on
    for (const [x, y, t] of spans) {
      const p = run.at(-1);
      const by = waits(t).map(b => byId.get(b)).filter(b => b && Math.abs((first.end.get(b.id) ?? -1) - x) < 1e-6 && streamOf(b) !== l.id)[0];
      const least = by ? .25 : min; // a pause that another workstream causes always shows
      if (p && x - p[1] < least) { p[1] = Math.max(p[1], y); continue; }
      if (p || x >= least) gaps.push({ from: r2(p?.[1] ?? 0), to: r2(x), after: by ? streamOf(by) : null });
      run.push([p || x >= least ? x : 0, y]);
    }
    const held = new Map(); // the stream of the question → agent-hours of this one it holds
    for (const t of more) { const ls = new Set([...roots(t.id)].map(q => streamOf(byId.get(q)))); const k = ls.has(l.id) ? l.id : [...ls][0] ?? null; held.set(k, (held.get(k) ?? 0) + H(t)); }
    const end = run.at(-1)?.[1] ?? 0, add = Math.max(0, last([...mine, ...more], then) - end), all = [...held.values()].reduce((a, b) => a + b, 0);
    return { ...base, off: false, n: mine.length, work: r2(sum(mine)), hours: r2(end), run: run.map(([a, b]) => [r2(a), r2(b)]), waits: gaps, add: r2(add),
      holds: [...held].map(([from, h]) => ({ from, work: r2(h), hours: r2(all ? add * h / all : 0) })) };
  });

  // Held and parked work, by why: parked is work of a paused workstream; the rest holds for the reason of its first stuck link.
  const parked = work.filter(t => stream.get(streamOf(t))?.off), heldBy = {};
  for (const t of work) { const r = roots(t.id); if (typeof r === 'string' && r !== 'workstream off') heldBy[r] = r2((heldBy[r] ?? 0) + H(t)); }
  return { streams, spans: [...first.at].map(([id, x]) => [r2(x), r2(first.end.get(id))]), hours: r2(first.hours), add: r2(Math.max(0, then.hours - first.hours)),
    work: r2(sum(alone)), freed: r2(sum(freed)), n: alone.length, held: work.length - can.length, open: work.length, queued: r2(sum(work)),
    parked: { n: parked.length, hours: r2(sum(parked)) }, heldBy };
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
