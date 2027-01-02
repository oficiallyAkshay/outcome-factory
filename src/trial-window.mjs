// The trials of the two light window changes, in the shape of the "changes" trial (src/trial-changes.mjs):
//   light-window: a window reads the list with closed=short, so a closed ticket comes without its text. The short list and the full
//                 list must give equal counts, the same tickets in the same order, and the same stage, intent, blockers (waits) and
//                 times for each; a closed ticket carries no text.
//   sleep: a hidden window ends its stream and reads nothing; when it shows again the board reads the same as before it slept.
// Both run on a copy of the work database, never the live one. While the change is on, the serving engine takes a live reading
// (liveReading) every LIVE_EVERY_MS.
import { withCopy, serveCopy, readAll } from './trial-changes.mjs';
import { READERS, isLock } from './trial.mjs';
import { MINUTE } from './time.mjs';

export const LIVE_EVERY_MS = 10 * MINUTE;
const HEAD = { authorization: 'Bearer trial' };
const SHORT_FIELDS = ['id', 'title', 'stage', 'intent', 'parent', 'line', 'created', 'opened', 'updated', 'blockers'];
const TEXT = ['body', 'lines', 'reasons'];

const changeOf = async (base, h) => (await fetch(`${base}/api/tickets?limit=1`, { headers: h })).headers.get('x-change');

// One pass: the short list, then the full read; gives the differences, each naming its ticket and field.
async function lightPass(base, token, h) {
  const short = [];
  for (;;) {
    const r = await fetch(`${base}/api/tickets?closed=short&limit=1000&offset=${short.length}`, { headers: h });
    const page = await r.json(); short.push(...page);
    if (page.length < 1000) break;
  }
  const full = await readAll(base, token), diffs = [];
  if (short.length !== full.length) diffs.push({ field: 'count', short: short.length, full: full.length });
  full.forEach((t, i) => {
    const s = short[i];
    if (!s || s.id !== t.id) { diffs.push({ ticket: t.id, field: 'order' }); return; }
    if (s.short) { // a closed row: the short fields equal the full ones, and no text comes with it
      for (const k of SHORT_FIELDS) if (JSON.stringify(s[k]) !== JSON.stringify(t[k])) diffs.push({ ticket: t.id, field: k });
      for (const k of TEXT) if (k in s) diffs.push({ ticket: t.id, field: k, why: 'text in a short row' });
    } else if (JSON.stringify(s) !== JSON.stringify(t)) diffs.push({ ticket: t.id, field: 'record' });
  });
  return { diffs, full: full.length, short: short.filter(x => x.short).length };
}

// Reads the short and the full list of the board at `base`; gives { checks, mismatches, detail } for one look.
// The two reads take time, so a board change between them makes the lists differ for a reason that is no fault. A pass counts only when
// the change number is the same before and after it; a pass that moved is read again, and a board that keeps moving through every try
// counts no difference. A difference that stays on a still board is real: it names the ticket and the field.
export async function lightLook(base, token = 'trial', tries = 5) {
  const h = { authorization: `Bearer ${token}` };
  let r = null, moved = false;
  for (let i = 0; i < tries; i++) {
    const before = await changeOf(base, h);
    r = await lightPass(base, token, h);
    moved = before !== await changeOf(base, h);
    if (!moved) break;
  }
  const diffs = moved ? [] : r.diffs;
  return { checks: 1 + r.full, mismatches: diffs.length, tickets: r.full, short: r.short, moved, detail: diffs.slice(0, 5) };
}

// A hidden window: opens the stream, ends it (it sleeps), then wakes and reads the list. Nothing is read while it sleeps, and the list
// it reads then is the one it read before when the board did not change.
export async function sleepLook(base, token = 'trial') {
  const h = { authorization: `Bearer ${token}` }, one = async () => { const r = await fetch(`${base}/api/tickets?limit=1000`, { headers: h }); return { change: r.headers.get('x-change'), body: await r.text() }; };
  // A read made while the board changes can hold an older list under a newer change number (the number is written after the list is built).
  // A reading counts only when two reads in a row agree on both, so a change that lands in the middle of one read is no fault; a list that
  // stays different after waking still shows as a difference.
  const settled = async () => { let last = await one(); for (let i = 0; i < 5; i++) { const next = await one(); if (next.change === last.change && next.body === last.body) return next; last = next; } return last; };
  const before = await settled(), ac = new AbortController();
  const stream = await fetch(`${base}/api/stream`, { signal: ac.signal, headers: h });
  ac.abort(); try { await stream.body?.cancel(); } catch { /* ended */ }
  const after = await settled();
  const moved = before.change !== after.change; // the board changed while it slept: the readings differ for a reason, no fault
  return { checks: 2, mismatches: moved || before.body === after.body ? 0 : 1, reads: 0, moved };
}

const READ = { 'light-window': lightLook, sleep: sleepLook };

async function trial(name, { guard, dbFile, lanes = [{ id: 'main', catchAll: true, slots: 1 }], serve = serveCopy, switchOn = true, now = Date.now }) {
  const r = await withCopy(dbFile, async copy => {
    const s = await serve(copy, lanes);
    try {
      const steps = [];
      for (const id of ['TRIAL-A1', 'TRIAL-A2']) if (name === 'light-window') s.db.upsertTicket({ id, source: s.db.tracker() ?? 'trial', title: id, job: 'build', body: 'Some text.', intent: 'closed' });
      steps.push(await READ[name](s.base));
      return { checks: steps.reduce((n, x) => n + x.checks, 0), mismatches: steps.reduce((n, x) => n + x.mismatches, 0), steps };
    } finally { await s.close(); }
  });
  const record = guard.record(name, { ...r, at: now() });
  guard.reading(name, { ok: r.mismatches === 0 && r.checks > 0, detail: `${r.mismatches} difference(s) on the copy of the board` });
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn(name); on = true; }
  return { record, on };
}
export const runLightWindowTrial = o => trial('light-window', o);
export const runSleepTrial = o => trial('sleep', o);

// The live look at the short list: one read of all of it. The route compares the rows it sends with the full rows of the same list and
// writes the reading itself (src/api.mjs lightDiff), so no board change can fall between two reads. Reading both lists in pages here
// never found a big board still, so it started over without end and compared nothing.
async function lightLive(base, token) {
  const r = await fetch(`${base}/api/tickets?closed=short&all=1`, { headers: { authorization: `Bearer ${token}` } });
  if (!r.ok) { await r.body?.cancel(); throw new Error(`the list answered ${r.status}`); }
  for await (const part of r.body) void part; // read to its end, kept nowhere
}

// One live reading of `name` against the serving engine; written to the trial file by the guard. Never throws.
// The board's change marker is read from one row first: when it has not moved since the last reading, nothing is read or written.
const seen = new WeakMap();
export async function liveReading(guard, name, base, token) {
  if (!guard.active(name)) return null;
  try {
    const marker = (await fetch(`${base}/api/tickets?limit=1`, { headers: { authorization: `Bearer ${token}` } })).headers.get('x-change');
    const last = seen.get(guard) ?? seen.set(guard, {}).get(guard);
    if (marker !== null && last[name] === marker) return true;
    last[name] = marker;
    if (name === 'light-window') { await lightLive(base, token); return true; }
    const r = await READ[name](base, token);
    guard.reading(name, { ...READERS[name]({ differences: r.mismatches, reads: r.reads ?? 0 }), each: true });
  } catch (e) { if (!isLock(e)) guard.reading(name, { ok: false, detail: `the reading failed: ${String(e?.message ?? e).slice(0, 120)}`, each: true }); }
  return true;
}

// At each engine start: a window change with no valid record for its files (a first start, or an update that touched them) runs its
// trial on a copy of the board, which writes the change's section of the trial file with its record and first reading and, on a pass,
// switches it on, so the live readings that follow have a section to join. An owner's off is kept. Never throws.
export async function windowTrialAtStart({ guard, name = 'sleep', dbFile, lanes, serve, now }) {
  try {
    guard.register();
    if (guard.valid(name) || guard.entry(name).override === 'off') return guard.active(name) ? 'new' : 'old';
    await (name === 'sleep' ? runSleepTrial : runLightWindowTrial)({ guard, dbFile, lanes, serve, now });
  } catch (e) {
    // A trial that throws leaves no record by itself, so the file would show nothing and the cause would be lost: keep a failed record
    // (no check ran) and one false reading that name the cause. The next start tries again, since a failed record is no valid one.
    try { guard.record(name, { checks: 0, mismatches: 0, error: String(e?.message ?? e).slice(0, 200), ...(isLock(e) && { lock: true }) }); if (!isLock(e)) guard.reading(name, { ok: false, detail: `the trial did not run: ${String(e?.message ?? e).slice(0, 120)}` }); } catch { /* the file cannot be written */ }
  }
  return guard.active(name) ? 'new' : 'old';
}
