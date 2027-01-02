// The start of a run from saved work (the ticket's newest `saved:` entry, written by src/controller.mjs recordSaved). The branch comes
// from ./worktree.mjs open (local and remote copies, main taken in); this file puts the kept files back, builds the handover the prompt
// holds with no model call, and writes the `resumed:<run>:<n>` entry. The daily test stop (src/stops-unsaved.mjs) runs the same path.
import { fenced } from './fence.mjs';
import { recordMoved } from './fold-saved.mjs';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RUN_FOLDERS } from '../../src/documents.mjs';

// The five named parts of the handover, in order. A part with nothing in it says `none`.
export const HANDOVER_PARTS = ['Why the run stopped and when', 'What changed since', 'The saved commits and changed files', 'The note files', 'The last message of the session'];

// The newest saved entry of a ticket: { key, at, ...body }, or null.
export function newestSaved(db, ticket) {
  const e = db?.entries?.(ticket, 'saved')?.at(-1);
  return e ? { key: e.key, at: e.at, ...e.body } : null;
}

const copyFile = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); };

// The files the save kept outside the commit, put back at their paths (never over a file that is already there), uncommitted.
// Returns { put, missing }: the paths put back (or there already) and the paths that could not be.
export function restoreKept(dir, saved, { copy = copyFile } = {}) {
  const put = [], missing = [];
  for (const f of saved?.files ?? []) {
    if (f.where !== 'kept') continue;
    const from = saved.kept ? join(saved.kept, f.path) : null, to = join(dir, f.path);
    if (existsSync(to)) { put.push(f.path); continue; }
    try { if (!from || !existsSync(from)) throw new Error('gone'); copy(from, to); if (!existsSync(to)) throw new Error('not written'); put.push(f.path); } catch { missing.push(f.path); }
  }
  return { put, missing };
}

// How the saved notes (the kept files of the entry) reach the run: none, on this machine, or in the prompt of a step on another machine.
export const notesHow = saved => ((saved?.files ?? []).some(f => f.where === 'kept') ? 'on this machine' : 'none');
// The run's newest `resumed` entry says how the notes went once the step is placed (adapters/agent/cli.mjs).
export function setNotesHow(db, ticket, run, how) {
  const e = db?.entries?.(ticket, 'resumed')?.filter(x => x.body.run === run).at(-1);
  if (!e || e.body.notes === how) return false;
  return db.rewriteEntry(e.key, { ...e.body, notes: how });
}

// One instruction in the handover, whole up to INSTRUCTION_CHARS. An answer (src/questions.mjs answerInstruction) puts the choice and the
// words first and the question after; a long question loses its end. Any other long instruction keeps its end and says what was left out.
export const INSTRUCTION_CHARS = 4000;
const ANSWER = /^You asked: ([\s\S]*?)\nThe owner answered: ([\s\S]*)$/;
export function instructionText(i, max = INSTRUCTION_CHARS) {
  const t = String(i), m = ANSWER.exec(t);
  if (m) {
    const [, q, a] = m, room = Math.max(0, max - a.length);
    const asked = q.length <= room ? q : `${q.slice(0, room)} [${q.length - room} characters of the question left out]`;
    return `The owner answered: ${a}\nYou had asked: ${asked}`;
  }
  return t.length <= max ? t : `[the first ${t.length - max} characters are left out] ${t.slice(-max)}`;
}
const fromOwner = i => ANSWER.test(String(i));

const list = (a, n = 30) => (a.length ? a.slice(0, n).join(', ') + (a.length > n ? ` and ${a.length - n} more` : '') : 'none');

// The instructions of the owner and the answers first, newest first; the others after them in the order they came.
const ordered = all => [...all.filter(fromOwner).reverse(), ...all.filter(i => !fromOwner(i))];

// The handover text. saved: the entry used. info: what open did (worktree.mjs resumed). restored: restoreKept's result.
// changed: { instructions: [...], ticketChanged: bool }. last: the last message the engine saw from the session (masked), or null.
export function handoverText({ saved, info = {}, restored = { put: [], missing: [] }, changed = {}, last = null, start = null }) {
  const at = saved.at ? new Date(saved.at).toISOString() : 'an unknown time';
  const why = `${saved.cause ?? 'unknown'} at ${at}${saved.machine ? ` on ${saved.machine}` : ''}${saved.minutes != null ? `, after ${saved.minutes} minutes` : ''}`;
  const since = [
    changed.ticketChanged ? (changed.ticket ? `the ticket changed since the save. Its new title: ${changed.ticket.title ?? ''}\nIts new text, whole:\n${changed.ticket.body ?? ''}\n` : 'the ticket text or its fields changed') : null,
    ...ordered(changed.instructions ?? []).map(i => `instruction: ${instructionText(i)}`),
    info.brought?.length ? `main brought in ${info.brought.length} commit${info.brought.length > 1 ? 's' : ''}: ${list(info.brought, 8)}` : null,
    info.conflicts?.length ? `taking in main conflicted and was undone, so the branch stays at the saved work; the conflicting files are ${list(info.conflicts)}. Settle them first` : null,
    info.reachedMain ? 'the work of the branch already reached main, so this run starts from main' : null,
    info.dropped?.length ? `${info.dropped.length} commit${info.dropped.length > 1 ? 's' : ''} of an earlier save were dropped from the branch: ${info.dropped.map(d => d.why).join('; ')}` : null,
    info.parted?.length ? `a second copy of the branch was kept under ${list(info.parted)}` : null,
  ].filter(Boolean);
  const files = (saved.files ?? []).map(f => `${f.path} (${f.where})`);
  const notes = (saved.files ?? []).filter(f => RUN_FOLDERS.some(d => f.path.startsWith(`${d}/`))).map(f => f.path);
  const commits = (saved.commits ?? []).map(c => String(c).slice(0, 12));
  const parts = [
    why,
    since.length ? since.join('; ') : 'none',
    `commits ${commits.length ? list(commits) : saved.head ? String(saved.head).slice(0, 12) : 'none'}; files ${list(files)}${start ? `; this run starts at ${String(start).slice(0, 12)}` : ''}${restored.put.length ? `; put back uncommitted: ${list(restored.put)}` : ''}${restored.missing.length ? `; could not be put back: ${list(restored.missing)}` : ''}`,
    list(notes),
    last ? `\n${fenced(String(last).slice(0, 1500))}` : 'none',
  ];
  return `Handover from the run that stopped before this one: go on from here, do not redo what these commits hold.\n${HANDOVER_PARTS.map((n, i) => `${i + 1}. ${n}: ${parts[i]}`).join('\n')}\n`;
}

// Every named part is in the text.
export const handoverWhole = text => typeof text === 'string' && HANDOVER_PARTS.every((n, i) => text.includes(`${i + 1}. ${n}:`));

// A session of the stopped run is cut off on the machine of its stop: the start that writes its record before the agent call says so until the
// call goes on in that session (adapters/agent/cli.mjs), so a start stopped on the way (a shutdown, a kill) still gives its reason.
export const UNBEGUN = 'the start was stopped before the session began';
export const unbegunWhy = (db, ticket, saved) => (saved?.run && cutSessionOf(db.entries(ticket, 'session'), db.entries(ticket, 'proof'), { machine: saved.machine, runs: [saved.run], before: saved.at }).length ? UNBEGUN : undefined);

// Opens the worktree through the real resume path. db: when given, the entry is written and the alarm is raised. Returns
// { path, handover, entry } (handover and entry are null when the ticket has no saved entry, or this start was already written).
// open: (saved) => path; wt: the worktrees object.
export async function resumeStart({ db, wt, run, ticket, note, saved = db ? newestSaved(db, ticket.id) : null, copy, instructions = [], last = null, recordFault }) {
  let path;
  // An entry with no commit and no file has nothing to find on a branch.
  const empty = saved && !saved.commits?.length && !(saved.files ?? []).length;
  const newest = saved;
  const alarmKey = k => `saved:missing:${k}`;
  try { path = await wt.open(run, ticket.id, note, saved && empty ? { ...saved, head: null } : saved); }
  catch (e) {
    if (!e?.missingSaved) throw e;
    // The newest saved commit is on no branch: the run goes on from the newest older entry whose commit is reachable.
    const lost = e;
    for (const old of db?.entries ? db.entries(ticket.id, 'saved').filter(x => x.key !== saved?.key).reverse() : []) {
      const older = { key: old.key, at: old.at, ...old.body };
      if (!older.head) continue;
      try { path = await wt.open(run, ticket.id, note, older); saved = older; break; }
      catch (again) { if (!again?.missingSaved) throw again; }
    }
    if (path) {
      if (db?.clearAlarm && lost.missingSaved) db.clearAlarm(alarmKey(newest?.key ?? lost.missingSaved));
    } else {
      // No older entry is reachable: the lost commit cannot be found again, so the run goes on from the branch or main and the loss is named.
      path = await wt.open(run, ticket.id, note, { ...saved, head: null });
      // The loss is settled once: the dead head comes off the entry, so no later start tries it again, raises it again or counts it as new.
      if (db?.rewriteEntry && saved?.key && saved.head) db.rewriteEntry(saved.key, { ...(db.entries(ticket.id, 'saved').find(x => x.key === saved.key)?.body ?? {}), head: null, lost: lost.missingSaved });
      if (db) {
        const text = `the saved commit ${lost.missingSaved} of ${ticket.id} is on neither the local branch nor the remote branch; the run goes on without it`;
        // `recordFault` comes from the engine (src/engine.mjs): an adapter imports no engine file but a leaf.
        recordFault?.(db, { code: 'saved-commit-missing', ticket: ticket.id, run, sid: 'resume/start', e: Object.assign(new Error(text), { notThrown: true }), key: `fault:${run}:resume/start:saved-missing`, source: 'saved-missing' });
        db.alarm?.({ key: alarmKey(saved?.key ?? lost.missingSaved), ticket: ticket.id, text: `${ticket.id}: the saved commit ${lost.missingSaved} is on neither the local branch nor the remote branch, and no older saved entry is reachable. The run goes on from the branch without it. The work may be lost.` });
      }
    }
  }
  if (!saved) return { path, handover: null, entry: null };
  const info = wt.resumed?.(run) ?? {};
  // A rebase wrote the saved commits again: the new ids go on the saved entry, so a later start still finds them.
  if (info.rewritten && db?.rewriteEntry) {
    const map = new Map(info.rewritten.from.length === info.rewritten.to.length ? info.rewritten.from.map((c, i) => [c, info.rewritten.to[i]]) : []);
    const tip = info.rewritten.from.at(-1);
    const now = c => map.get(c) ?? (c === tip ? info.rewritten.to.at(-1) : c);
    // Every saved entry of the ticket follows, not only the newest: an older entry is the way back when the newest one is lost.
    recordMoved(db, ticket.id, now);
    const row = db.entries(ticket.id, 'saved').find(e => e.key === saved.key);
    if (row) saved = { ...saved, commits: row.body.commits, head: row.body.head };
  }
  const restored = restoreKept(path, saved, copy ? { copy } : {});
  const before = db?.entries?.(ticket.id, 'resumed').filter(e => e.body.run === run) ?? [];
  const again = before.some(e => e.body.saved === saved.key);
  const handover = handoverText({ saved, info, restored, changed: { instructions, ticket, ticketChanged: !!(saved.at && ticket.updated && ticket.updated > saved.at) }, last, start: info.head });
  // A save with no commit of its own has only the branch base as its head: nothing of the run rides on that head, so it need not be an ancestor.
  const bare = Array.isArray(saved.commits) && saved.commits.length === 0;
  const holds = restored.missing.length === 0 && (!saved.head || bare || info.reachedMain === true || (!!info.head && await wt.ancestor(run, saved.head, info.head)) || !!info.rewritten?.from.includes(saved.head));
  const body = { run, saved: saved.key, start: info.head, handover, how: 'handover', holds, notes: notesHow(saved), ...(db && { why: unbegunWhy(db, ticket.id, saved) }), ...(!holds && { heldNot: restored.missing.length ? `kept files could not be put back: ${list(restored.missing, 5)}` : 'the saved head is not part of the start' }) };
  let entry = null;
  if (db && !again) {
    entry = writeResumed(db, ticket.id, run, body);
    nameOlder(db, ticket, run, saved, handover);
  }
  return { path, handover: again ? null : handover, entry: entry ?? { body }, restored };
}

// The one writer of a `resumed` entry: the key counts the run's entries, and the body takes its defaults (no start, the handover way, holds).
// count: the run's entries so far, from a caller that writes many and has counted them: each read parses every entry of the ticket.
export function writeResumed(db, ticket, run, body, count = db.entries(ticket, 'resumed').filter(e => e.body.run === run).length) {
  const entry = { ticket, kind: 'resumed', key: `resumed:${run}:${count + 1}`, body: { run, saved: null, start: null, how: 'handover', holds: true, ...body } };
  db.addEntry(entry);
  return entry;
}

// Every earlier saved stop of the ticket that no start names is named by this start too, so a stop saved after a newer one (or while a
// start was under way) never reads as a start with no resumed record (src/stops-cold.mjs).
function nameOlder(db, ticket, run, saved, handover) {
  // Both lists are read once: a ticket may hold thousands of saved stops, and a read for each got the job killed as wedged.
  const all = db.entries(ticket.id, 'resumed');
  const named = new Set(all.map(r => r.body.saved));
  const older = db.entries(ticket.id, 'saved').filter(e => e.key !== saved.key && e.body.run !== run && !named.has(e.key));
  if (!older.length) return;
  const count = all.filter(r => r.body.run === run).length, notes = notesHow(saved);
  // One write for them all: a commit for each is as many waits for the disk.
  db.tx(() => older.forEach((e, i) => writeResumed(db, ticket.id, run, { saved: e.key, handover, why: 'a later saved stop of the ticket carries this work on', notes }, count + i)));
}

// A run with no repository: its kept files come back into its own folder, and one entry is written.
export async function resumeFolder({ db, run, ticket, folder, saved = newestSaved(db, ticket.id), copy, instructions = [], last = null }) {
  if (!saved) return { handover: null, entry: null };
  const restored = restoreKept(folder, saved, copy ? { copy } : {});
  const before = db.entries(ticket.id, 'resumed').filter(e => e.body.run === run);
  const handover = handoverText({ saved, info: {}, restored, changed: { instructions, ticket, ticketChanged: !!(saved.at && ticket.updated && ticket.updated > saved.at) }, last });
  const body = { run, saved: saved.key, start: null, handover, how: 'handover', holds: restored.missing.length === 0, notes: notesHow(saved), why: unbegunWhy(db, ticket.id, saved), ...(restored.missing.length && { heldNot: `kept files could not be put back: ${list(restored.missing, 5)}` }) };
  if (before.some(e => e.body.saved === saved.key)) return { handover: null, entry: null, restored };
  const entry = writeResumed(db, ticket.id, run, body);
  nameOlder(db, ticket, run, saved, handover);
  return { handover, entry, restored };
}

// ---- The agent session of a cut-off step ----
// Every agent call writes a `session:<run>:<step>:<n>` entry when its first (init) line arrives: the session id, the machine, the account and
// the folder it runs in. A session that is killed leaves no result line, so this entry is the only record of its id.
export function recordSession(db, { ticket, run, step, sessionId, machine, account = null, folder = null }) {
  const mine = db.entries(ticket, 'session').filter(e => e.body.run === run && e.body.step === step);
  if (mine.at(-1)?.body.sessionId === sessionId) return null; // a send-back resumes the same session: it is on record
  const entry = { ticket, kind: 'session', key: `session:${run}:${step}:${mine.length + 1}`, body: { run, step, sessionId, machine, account, folder } };
  db.addEntry(entry);
  return entry;
}

// A session ended when the step got an answer from it (its proof entry, written by the runner) or a fatal stop of the session itself. A
// passing fault (a rate limit, an outage, a lost login) leaves it cut off.
const ended = p => !p.isError || /^error_/.test(p.subtype ?? '');

// The newest cut-off session of this step on this machine: one of this run (a restart inside the run) or of the run the saved entry names
// (a new run). A step that ended with an answer or a fatal fault is not continued. since: a number of db.entrySeq; a session begun before it
// worked on what the run has replaced since (./cli.mjs, a design run). Returns the session entry's body, or null.
export function cutSession(db, { ticket, step, run, machine, saved = null, since = 0 }) {
  return cutSessionOf(db.entries(ticket, 'session').filter(e => !since || db.entrySeq(e.key) > since), db.entries(ticket, 'proof'), { step, machine, runs: [run, saved?.run] }).at(-1)?.body ?? null;
}

// The one test for a cut-off session, used by the start (cutSession, with its step) and by `stops --cold` (src/stops-cold.mjs, any step of
// the stopped run on the machine of its stop): the session entries on that machine, of one of `runs`, of `step` when given, that no answer
// or fatal stop of the session ended. before: only sessions begun by then (a session a start of the same run began after the stop is not the
// stopped one). sessions, proofs: entries of one ticket ({ body, at }).
export function cutSessionOf(sessions, proofs, { step, machine, runs, before = null }) {
  const answered = new Map(proofs.filter(e => e.body?.sessionId).map(e => [e.body.sessionId, e.body]));
  return sessions.filter(e => (step === undefined || e.body.step === step) && e.body.machine === machine && runs.some(r => r && e.body.run === r) && (before == null || e.at <= before)
    && !(answered.has(e.body.sessionId) && ended(answered.get(e.body.sessionId))));
}

// Every start writes a record for the newest saved stop, whichever way it began (no repository, or a stop saved after the start's own record).
// A stop that some record already names is left alone. Returns the entry written, or null.
export function ensureResumed({ db, run, ticket, saved, instructions = [], last = null }) {
  if (!saved || db.entries(ticket.id, 'resumed').some(e => e.body.saved === saved.key)) return null;
  const handover = handoverText({ saved, changed: { instructions, ticket, ticketChanged: !!(saved.at && ticket.updated && ticket.updated > saved.at) }, last });
  return writeResumed(db, ticket.id, run, { saved: saved.key, handover, notes: notesHow(saved), why: unbegunWhy(db, ticket.id, saved) });
}

// The `resumed` entry of this run that holds the start: its body is changed in place (`how: session`, or why the session was not continued).
export function patchResumed(db, entry, patch) {
  const now = db.entries(entry.ticket, 'resumed').find(e => e.key === entry.key); // read again: another writer may have patched it since
  if (now) db.rewriteEntry(now.key, { ...now.body, ...patch });
}

// The newest `resumed` entry of a run: { key, body } or null.
export const newestResumed = (db, ticket, run) => db.entries(ticket, 'resumed').filter(e => e.body.run === run).at(-1) ?? null;
