// The mark that keeps a ticket on the engine machine (HERE, ./remote.mjs) with its kind, its time and the versions of the engine and
// of the job runner when it was set. The mark's text stays in HERE; the rest is one record beside it (HEREMETA).
// Each start decides the place again (src/place.mjs dropMarks): a mark is lifted once when a thing that took its cause away happened
// (a new version of the runner, a repository added to the runner's map, a tool, skill or sign-in added to the cells, a new step, a changed
// ticket text, an owner's answer, a day). The ticket may then take a remote or burst cell once; when the same thing is missing again the
// mark is set again with what is known now and waits for the next change.
// The kind is what the caller knows, never a guess from the words of the reason. A new engine version lifts no mark, and a mark with no
// record beside it (an old one) is never lifted by itself: an update never lets old marks go all at once. `outcome-factory slots holds` lists them.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { HERE } from './remote.mjs';
import { DAY } from '../../src/time.mjs';

export const HEREMETA = 'heremeta:'; // heremeta:<ticket id> = { kind, thing, step, at, engine, runner, repos, has, text, answers }
export const HERETRY = 'heretry:'; // heretry:<ticket id> = { sig, n }: how often the same cause (kind, thing lacked, step; no version; the kind alone for `engine` and `limit`) was marked since a change that can cure it
export const VERSIONS = 'versions:'; // versions:engine, versions:runner, versions:repos, versions:has = what each part has now (noteVersions)
// The kinds a mark is made with now: `browser` (the step needs the signed-in browser), `engine` (the step said that it needs the engine
// machine), `limit` (its job there was stopped at the time limit), `runner` (the job runner refused the call) and `other` (its branch
// cannot go out). `data`, `tool`, `signin` and `mac` are on marks of earlier versions only.
export const KINDS = ['runner', 'data', 'tool', 'signin', 'mac', 'limit', 'browser', 'engine', 'other'];
// What takes a mark away, by kind.
// `engine` is the one rule for a step that truly needs this machine (the desktop app, live board data): it runs here, and the rest of the
// ticket may run elsewhere. The second time a step of the ticket says so, the ticket stays here until its text changes or the owner
// answers: at most two jobs are lost to it, and it never goes round between machines. `limit` has the same rule, and a new runner ends it too.
const TRIGGERS = {
  runner: ['runner', 'repos', 'step', 'text', 'answers', 'day'],
  data: ['step', 'text', 'answers', 'day'],
  tool: ['has', 'step', 'text', 'answers', 'day'],
  signin: ['has', 'step', 'text', 'answers', 'day'],
  limit: ['runner', 'step', 'text', 'answers', 'day'],
  other: ['step', 'text', 'answers', 'day'],
  mac: ['step'],
  browser: ['text', 'answers'],
  engine: ['step', 'text', 'answers'],
};
// Can the trigger end the cause itself? The next step of the ticket does not: the step that needs this machine, or more time, still does
// when it runs again.
const BY_STEP = ['engine', 'limit'];
const cures = (kind, trigger) => !(BY_STEP.includes(kind) && trigger === 'step');
// The thing lacked, compared by name: the same sign-in, tool or file named in two different sentences is one thing.
const lackedKey = thing => String(thing ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// The thing a step lacked, by name: the repository for a runner refusal, else the first quoted or backticked name, else the first words.
export function thingOf(text, kind, repo = null) {
  if (kind === 'runner' && repo) return repo;
  const t = String(text ?? '');
  return (/[`'"“‘]([^`'"”’]{2,60})[`'"”’]/.exec(t)?.[1] ?? t.replace(/\s+/g, ' ').slice(0, 60)) || null;
}

export const versionsOf = db => ({ engine: db.kv(`${VERSIONS}engine`), runner: db.kv(`${VERSIONS}runner`), repos: db.kv(`${VERSIONS}repos`), has: db.kv(`${VERSIONS}has`) });
// What the engine knows now: its version, the job runner's, the repositories the runner's map holds, what the cells have (tools, skills, sign-ins).
export function noteVersions(db, parts) {
  for (const k of ['engine', 'runner', 'repos', 'has']) {
    const v = parts[k];
    if (v === undefined || v === null) continue;
    const text = typeof v === 'string' ? v : JSON.stringify([...v].map(String).sort());
    if (db.kv(`${VERSIONS}${k}`) !== text) db.kv(`${VERSIONS}${k}`, text);
  }
}
export function metaOf(db, id) { try { return JSON.parse(db.kv(`${HEREMETA}${id}`) ?? 'null'); } catch { return null; } }

const hash = t => createHash('sha1').update(String(t ?? '')).digest('hex').slice(0, 12);
const ticketText = (db, id) => { const t = db.ticket(id); return t ? hash(`${t.title}\n${t.body ?? ''}`) : null; };
const answersOf = (db, id) => { try { return db.entries(id, 'answer').length; } catch { return 0; } };
// The step the ticket's open run is in, or null.
export function stepOf(db, id) {
  try {
    const run = db.runsOf(id).filter(r => !['done', 'failed', 'cancelled', 'superseded'].includes(r.state)).at(-1);
    return run ? db.runSteps(run.id).at(-1)?.id ?? null : null;
  } catch { return null; }
}

// Keep the ticket here: its reason, its kind, the thing lacked, the step, the time, the versions now and what the ticket said and was
// answered at this moment.
export function markHere(db, id, why, kind = 'other', { thing, step } = {}) {
  const v = versionsOf(db), t = db.ticket(id);
  const meta = { kind, thing: thing ?? thingOf(why, kind, t?.repo), step: step ?? stepOf(db, id), at: db.now(), ...v, text: ticketText(db, id), answers: answersOf(db, id) };
  db.kv(`${HERE}${id}`, why);
  db.kv(`${HEREMETA}${id}`, JSON.stringify(meta));
  const sig = JSON.stringify(BY_STEP.includes(kind) ? [kind] : [kind, lackedKey(meta.thing), meta.step]); // those are counted for the ticket: each answer says it in other words
  let prev = null; try { prev = JSON.parse(db.kv(`${HERETRY}${id}`) ?? 'null'); } catch {}
  db.kv(`${HERETRY}${id}`, JSON.stringify({ sig, n: prev?.sig === sig ? prev.n + 1 : 1 }));
}

// What took the mark of this ticket away, or null when nothing did. An old mark with only text has nothing to compare with, so nothing here
// ends it. Parts that have a value now count as changed once. A day, or a trigger that does not cure the kind, counts only until the same
// cause was marked twice.
export function liftReason(db, id) {
  const meta = metaOf(db, id);
  if (db.kv(`${HERE}${id}`) === null || !meta) return null;
  const { kind } = meta, now = versionsOf(db);
  const differs = (base, cur) => cur !== null && cur !== undefined && cur !== '[]' && base !== cur; // an empty list is nothing the cells have
  let try_ = null; try { try_ = JSON.parse(db.kv(`${HERETRY}${id}`) ?? 'null'); } catch {}
  const repeated = (try_?.n ?? 1) >= 2;
  for (const trigger of TRIGGERS[kind] ?? TRIGGERS.other) {
    if (repeated && (trigger === 'day' || !cures(kind, trigger))) continue; // the same cause marked again
    if (trigger === 'day') { if (db.now() - meta.at >= DAY) return 'day'; }
    else if (trigger === 'step') { if (differs(meta.step, stepOf(db, id))) return 'step'; }
    else if (trigger === 'text') { if (differs(meta.text, ticketText(db, id))) return 'text'; }
    else if (trigger === 'answers') { if (answersOf(db, id) > (meta.answers ?? 0)) return 'answers'; }
    else if (differs(meta[trigger], now[trigger])) return trigger;
  }
  return null;
}
// Lift the mark when something took its cause away. True when it was lifted.
export function liftMark(db, id) {
  const why = liftReason(db, id);
  if (!why) return false;
  const { kind } = metaOf(db, id);
  db.kvDelete(`${HERE}${id}`); db.kvDelete(`${HEREMETA}${id}`);
  if (why !== 'day' && cures(kind, why)) db.kvDelete(`${HERETRY}${id}`); // a change that can cure it is a new start; a day, or the next step, keeps the count, so the same cause is not tried a third time
  return true;
}
// The open tickets kept here (GET /api/cells keptHere): counted by kind. pinnedHere lists them by kind: each with the thing it lacks, its step and the time.
export function keptHere(db) {
  const out = Object.fromEntries(KINDS.map(k => [k, 0]));
  for (const k of Object.keys(pinnedHere(db))) out[k] = pinnedHere(db)[k].length;
  return out;
}
export function pinnedHere(db) {
  const by = Object.fromEntries(KINDS.map(k => [k, []]));
  for (const key of db.kvKeys(HERE)) {
    const id = key.slice(HERE.length), meta = metaOf(db, id), text = db.kv(key);
    const k = KINDS.includes(meta?.kind) ? meta.kind : 'other';
    by[k].push({ ticket: id, lacks: meta?.thing ?? thingOf(text, k, db.ticket(id)?.repo), step: meta?.step ?? null, since: meta?.at ?? null });
  }
  return by;
}

// The job runner's version: the first line `<cmd> --version` prints, or null when it prints none within a few seconds.
export function runnerVersion(cmd, { spawner = spawn, waitMs = 5000 } = {}) {
  return new Promise(resolve => {
    let out = '', timer;
    const end = v => { clearTimeout(timer); resolve(v); };
    try {
      const c = spawner(cmd[0], [...cmd.slice(1), '--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
      timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} end(null); }, waitMs);
      c.stdout.on('data', d => { out += d; });
      c.on('error', () => end(null));
      c.on('close', code => end(code === 0 ? out.trim().split('\n')[0].slice(0, 80) || null : null));
    } catch { end(null); }
  });
}
