// What the Home page takes from the board, the slots, the work streams, the questions and the meters, in one small answer
// (the `home` part of GET /api/throughput). It is worked out from what the engine already holds: it starts no read and no work.
// HOME_VALUES lists every value the page draws; each is in the answer (`in`) or stays in its own small read (`read`).
import { CLOSED_STAGE } from './stage.mjs';

export const URGENT_MAX = 30, TITLE_MAX = 80, BUSY_MAX = 60;

export const HOME_VALUES = [
  { value: 'urgent fixes', in: 'home.urgent' },
  { value: 'state of each urgent fix', in: 'home.urgent[].state' },
  { value: 'work stream of each busy slot', in: 'home.busy[].stream' },
  { value: 'outcome title of each busy slot', in: 'home.busy[].outcome' },
  { value: 'minutes of each busy slot', in: 'home.busy[].minutes' },
  { value: 'slot limits', in: 'home.slots' },
  { value: 'name of each work stream', in: 'home.streams[].name' },
  { value: 'slots of each work stream', in: 'home.streams[].slots' },
  { value: 'questions of each work stream', in: 'home.streams[].questions' },
  { value: 'stop signs of each work stream', in: 'home.streams[].signs' },
  { value: 'ideas of each work stream', in: 'home.streams[].ideas' },
  { value: 'the pause', in: 'home.paused' },
  { value: 'units left', in: 'home.units' },
  { value: 'credit left', in: 'home.credit' },
  { value: 'the machine meters (load, memory, disk)', read: 'GET /api/meters' },
  { value: 'the tickets of one outcome', read: 'GET /api/tickets/:id' },
];

const cut = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const usd = c => (c?.keys ?? []).reduce((n, k) => n + (Number.isFinite(k.usd) ? k.usd : 0), 0);

// all: the board's tickets. lanes: [{ id, name, slots }]. streamOf(t): the work stream of a ticket's outcome. asking: ids with an open question.
// runs: the runs at work now ({ ticket, started }). slots: { used, total, burst }. meters: { units, credit } as GET /api/meters reads them.
export function homeRead({ all, lanes, streamOf, asking, runs, slots, paused, meters = {}, now }) {
  const byId = new Map(all.map(t => [t.id, t]));
  const urgent = all.filter(t => t.priority === 1 && !CLOSED_STAGE.includes(t.stage) && t.intent !== 'cancelled').slice(0, URGENT_MAX).map(t => ({ id: t.id, title: cut(t.title, TITLE_MAX), state: t.stage }));
  const busy = runs.slice(0, BUSY_MAX).map(r => {
    const t = byId.get(r.ticket), head = t && byId.get(t.outcome ?? t.parent ?? t.id);
    return { ticket: r.ticket, stream: (t && streamOf(t)) ?? null, outcome: cut(head?.title ?? t?.title ?? r.ticket, TITLE_MAX), started: r.started, minutes: Math.max(0, Math.round((now - r.started) / 60000)) }; // the page counts the minutes up from `started`; a passing minute is no change
  });
  const sum = new Map(lanes.map(l => [l.id, { questions: 0, signs: 0, ideas: 0 }]));
  const of = t => sum.get(streamOf(t));
  for (const id of asking) { const t = byId.get(id), s = t && of(t); if (s) s.questions++; }
  for (const t of all) {
    if (CLOSED_STAGE.includes(t.stage) || t.parent || t.intent === 'cancelled') continue; // an outcome head
    const s = of(t); if (!s) continue;
    if (t.signed) s.signs++; else if (t.stage === 'new') s.ideas++;
  }
  const u = meters.units;
  return {
    urgent, busy, slots, paused: !!paused,
    streams: lanes.map(l => ({ id: l.id, name: l.name ?? l.id, slots: l.slots, ...sum.get(l.id) })),
    units: u ? { left: u.left, total: u.total } : null,
    credit: meters.credit ? { left: Math.round(usd(meters.credit) * 100) / 100 } : null,
  };
}
