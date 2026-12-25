// A wait ends when what it waits for is gone (the ticket "End a wait when what it waits for is gone"). Each waiting step names its thing,
// typed (src/thing.mjs). The engine reads each thing while the run waits: board things (ticket, question, process) on every tick, a
// repository, pull request or release at most once an hour. A thing found gone ends the wait at once: the work is saved, and the step goes
// on with an instruction that says what ended and how. A read that fails (network, rate limit, no permission) is never `gone`: the wait
// stays and is read again, and the last read that succeeded is recorded. A thing found gone twice acts once (the instruction's key).
import { hostname } from 'node:os';
import { thingFault, describe } from './thing.mjs';
import { time } from './until.mjs';
import { startOf } from './proc-start.mjs';
import { OPEN_RUN } from './stage.mjs';
import { WATCHABLE } from './thing.mjs';
import { LOOK_MAX_MS } from './look-again.mjs';
import { HOUR } from './time.mjs';

export { HOUR };
// The things read at most once an hour: each needs a call to another service.
export const SLOW = ['pull-request', 'repository', 'release'];
export const CHECK_KEY = 'moot:check', CHECK_EVERY_MS = 60_000;
export const readKey = run => `moot:read:${run}`;

const ENDED = t => !t || t.stage === 'done' || t.stage === 'stopped' || t.intent === 'closed' || t.intent === 'cancelled';

// One read of a thing: { state: 'open' | 'gone' | 'unread', why }. `readers` (all optional; one missing reads as unread):
//   ticket(id) -> the tracker's ticket or null, for a ticket the board does not hold
//   pr(repo, number) -> 'open' | 'merged' | 'closed' | 'missing'
//   repo(repo) -> 'present' | 'gone'
//   release(thing) -> true while the release can still come
//   machine: the name of this machine
export async function readThing(db, t, readers = {}) {
  const open = { state: 'open' }, gone = why => ({ state: 'gone', why }), unread = why => ({ state: 'unread', why });
  try {
    switch (t.type) {
      case 'time': return open;
      case 'ticket': {
        const row = db.ticket(t.id);
        if (row) return ENDED(row) ? gone(`${t.id} is ${row.stage === 'stopped' || row.intent === 'cancelled' ? 'cancelled' : 'done'}`) : open;
        if (!readers.ticket) return gone(`${t.id} is not on the board`);
        return (await readers.ticket(t.id)) ? open : gone(`${t.id} is on neither the board nor the tracker`);
      }
      case 'question': {
        const row = db.ticket(t.ticket);
        if (!row) return readers.ticket && (await readers.ticket(t.ticket)) ? open : gone(`${t.ticket} is on neither the board nor the tracker`);
        if (t.answer) return open; // a failure's own question ends only at its answer (src/controller.mjs ended); a closed ticket holds it too
        if (ENDED(row)) return gone(`${t.ticket} is ${row.stage === 'stopped' || row.intent === 'cancelled' ? 'cancelled' : 'done'}, so its card shows no question`);
        const answered = db.entries(t.ticket, 'answer').some(a => a.round === t.round) || db.entrySeq(`decided:${t.ticket}:${t.round}`) > 0;
        return answered ? gone(`question ${t.round} of ${t.ticket} is answered`) : db.openQuestion(t.ticket)?.round === t.round ? open : gone(`question ${t.round} of ${t.ticket} is closed, so the card shows no question to answer`);
      }
      case 'process': {
        if (t.machine !== (readers.machine ?? hostname())) return unread(`process on ${t.machine}: another machine`);
        if (t.job) { const r = db.run(t.job); return r && OPEN_RUN.includes(r.state) ? open : gone(`job ${t.job} ${r ? `ended (${r.state})` : 'is not in the database'}`); }
        return startOf(t.pid) === t.started ? open : gone(`process ${t.pid} has ended`);
      }
      case 'pull-request': {
        if (!readers.pr) return unread('no pull request reader');
        const v = await readers.pr(t.repo, t.number);
        return v === 'open' ? open : gone(v === 'missing' ? `pull request ${t.number} of ${t.repo} does not exist` : `pull request ${t.number} of ${t.repo} is ${v}`);
      }
      case 'release': return !readers.release ? unread('no release reader') : (await readers.release(t)) ? open : gone(`the release of ${t.tool} cannot come: its tool is off the updater list`);
      case 'repository': {
        if (!readers.repo) return unread('no repository reader');
        return (await readers.repo(t.repo)) === 'gone' ? gone(`repository ${t.repo} no longer exists`) : open;
      }
      default: return unread(`unknown thing ${t.type}`);
    }
  } catch (e) { return unread(String(e?.message ?? e).split('\n')[0].slice(0, 200)); }
}

// The instruction the step goes on with.
export const mootCame = (t, why) => `What you waited for is gone: ${describe(t)} (${why}). It can no longer end your wait, and no timer or person ended it. Your work is saved. Read the state of it now: when its result is in the repository, use it, then finish the work and end done. When the work cannot go on without it, end with the real fault. Never wait on it again.`;

// The record of a thing's reads, kept for the run: { sig, ok (last read that succeeded), tried (last try), gone (since), why }.
export function readOf(db, run) { try { return JSON.parse(db.kv(readKey(run))); } catch { return null; } }

// One pass over the waiting runs. `save(run)` keeps the work of a run; `repoGone(run, thing, why)` ends a run whose repository is gone
// and asks. Returns { read, unread, ended }. The pass is recorded each time (at most once a minute), also when nothing waits.
export async function mootCheck(db, { readers = {}, save = async () => {}, repoGone = async () => {}, live = new Set() } = {}) {
  const now = db.now(), out = { read: 0, unread: 0, ended: [] };
  for (const r of db.runsIn('waiting')) {
    if (live.has(r.id)) continue;
    const held = db.waitingStep(r.id), t = held?.output?.thing;
    if (!t || thingFault(t) || t.type === 'time') continue;
    const sig = JSON.stringify(t);
    let rec = readOf(db, r.id);
    if (rec?.sig !== sig || rec.at !== held.at) rec = { sig, at: held.at, ok: null, tried: 0, gone: null, why: null };
    if (SLOW.includes(t.type) && rec.tried > now - HOUR) continue;
    const res = await readThing(db, t, readers);
    rec.tried = now; out.read++;
    if (res.state === 'unread') { rec.why = res.why; out.unread++; db.kv(readKey(r.id), JSON.stringify(rec)); continue; }
    rec.ok = now; rec.why = null; rec.gone = res.state === 'gone' ? rec.gone ?? now : null;
    db.kv(readKey(r.id), JSON.stringify(rec));
    if (res.state !== 'gone') continue;
    const key = `moot:${r.id}:${held.id}:${held.at}`;
    if (db.entries(r.ticket, 'instruction').some(e => e.key === key) || db.entries(r.ticket, 'note').some(e => e.key === key)) continue; // found gone twice: acts once
    await save(r);
    if (t.type === 'repository') {
      db.tx(() => db.addEntry({ ticket: r.ticket, kind: 'note', key, body: { text: `Ends: ${mootCame(t, res.why).split('. ')[0]}. Nothing can run there, so the run ends and the owner is asked.` } }));
      await repoGone(r, t, res.why);
    } else {
      db.tx(() => {
        db.addEntry({ ticket: r.ticket, kind: 'instruction', key, body: { text: mootCame(t, res.why) } });
        db.setStep(r.id, held.id, 'waiting', { ...held.output, moot: { thing: t, why: res.why, at: now }, thing: { type: 'time', at: now, ...(t.repo ? { repo: t.repo } : {}) }, until: time(now) });
      });
    }
    out.ended.push({ run: r.id, thing: t, why: res.why });
  }
  if (!db.kv(CHECK_KEY) || now - Number(db.kv(CHECK_KEY)) >= CHECK_EVERY_MS) db.kv(CHECK_KEY, String(now));
  return out;
}

// The waits stored before things existed get theirs from their `until` when the engine starts (db.setStep types a step as it is written;
// a stored step that fits no type, an event wait of no ticket repository, runs its step once: its wait becomes a time of now).
export function typeWaits(db) {
  const once = [];
  for (const r of db.runsIn('waiting')) {
    const held = db.waitingStep(r.id);
    if (!held) continue;
    const o = held.output ?? {};
    if (o.thing && !thingFault(o.thing)) continue;
    db.setStep(r.id, held.id, 'waiting', o); // setStep writes the thing its `until` names
    if (!db.waitingStep(r.id)?.output?.thing) { db.setStep(r.id, held.id, 'waiting', { ...o, until: time(db.now()) }); once.push(r.id); }
  }
  return { once };
}

// The readers of the engine's adapters: the tracker for a ticket the board lacks, the code host for a repository or a pull request.
export function readersOf({ db, adapters = {}, rules = {} }) {
  const hubOf = (repo, run) => { try { const t = db.tickets().find(x => x.repo === repo); return adapters.githubFor?.(t ?? { repo }, run) ?? adapters.github; } catch { return adapters.github; } };
  return {
    ticket: async id => (adapters.tracker?.read ? (await adapters.tracker.read(id)) ?? null : null),
    pr: async (repo, n) => { const hub = hubOf(repo), v = hub.prState ? { state: await hub.prState(n) } : await hub.pr(n); return v?.state ? (v.state === 'open' ? 'open' : v.state === 'merged' ? 'merged' : 'closed') : 'missing'; },
    prHealth: async (repo, n) => { const v = await hubOf(repo).pr(n); return v ? { state: v.state === 'open' ? 'open' : v.state === 'merged' ? 'merged' : 'closed', failing: (v.checks?.failing?.length ?? 0) > 0, conflicting: !!v.conflicting } : { state: 'missing' }; },
    repo: async repo => { try { await hubOf(repo).archived(); return 'present'; } catch (e) { if (e?.status === 404 || /\b404\b|not found|could not resolve to a repository/i.test(String(e?.message ?? e))) return 'gone'; throw e; } },
    release: t => !rules.updaters?.length || rules.updaters.some(u => u.tool === t.tool && (!t.machine || u.machine === t.machine)),
  };
}

// A wait only for time to pass (no ticket, pull request, release or process ends it): { type: 'time', at } with `at` a time in the future,
// as epoch milliseconds or an ISO date, and the reason the result gives. It must end within a day, so it never goes on for ever. The wait
// is held until `at` ({ thing, ms }); a time that has passed, one too far off or one with no reason is a fault.
export const PAST_TIME = 'the time to wait for has already passed, so a wait would end at once: go on with the work';
function timeLook(db, w, reason) {
  const at = typeof w.at === 'string' ? Date.parse(w.at) : w.at, now = db.now();
  if (!Number.isFinite(at)) return { fault: 'a time to wait for names no end time: give "at" as a date or as milliseconds' };
  if (!String(reason ?? '').trim()) return { fault: 'a wait for time gives no reason: say in "result" what the time is for' };
  if (at <= now) return { fault: PAST_TIME };
  if (at - now > LOOK_MAX_MS) return { fault: 'the time to wait for is more than a day away: a wait for time ends within 24 hours, and looks again then' };
  return { thing: { type: 'time', at }, ms: at - now };
}

// What a "look-again" result names as the thing it watches (`watches`): { thing } when it is a ticket, pull request, release or process that
// is still open; { fault } when it names no typed thing; { gone, thing } when the thing has ended (the agent gets its state and where its result is).
export const NO_THING = 'it names no thing';
// An agent often sends its one thing in a wrapper: a list of one, or a JSON text. Both name the thing; anything else names none.
export function oneThing(w) {
  if (typeof w === 'string') { try { w = JSON.parse(w); } catch { return null; } }
  if (Array.isArray(w)) w = w.length === 1 ? w[0] : null;
  return w && typeof w === 'object' && !Array.isArray(w) ? w : null;
}
export async function lookThing(db, w, { readers = {}, ticket, machine = hostname(), reason = '' } = {}) {
  w = oneThing(w);
  if (!w) return { fault: NO_THING };
  const t = { ...w };
  if (t.type === 'process') {
    t.machine ??= machine;
    if (Number.isInteger(t.pid) && !t.started && t.machine === machine) { t.started = startOf(t.pid); if (!t.started) return { gone: `process ${t.pid} has already ended`, thing: t }; }
  }
  if (t.type === 'pull-request' || t.type === 'release') t.repo ??= ticket?.repo ?? '';
  if (t.type === 'time') return timeLook(db, w, reason);
  if (!WATCHABLE.includes(t.type)) return { fault: `a look-again watches a ticket, pull-request, release or process, not "${String(t.type).slice(0, 40)}"` };
  const f = thingFault(t);
  if (f) return { fault: f };
  if (t.type === 'ticket' && t.id === ticket?.id) return { fault: 'a ticket cannot watch itself' };
  const res = await readThing(db, t, readers);
  return res.state === 'gone' ? { gone: res.why, thing: t } : { thing: t };
}
