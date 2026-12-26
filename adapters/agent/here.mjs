// The mark that keeps a ticket on the engine machine (HERE, ./remote.mjs) with its kind, its time and the versions of the engine and
// of the job runner when it was set. The mark's text stays in HERE; the rest is one record beside it (HEREMETA).
// Each start decides the place again (src/place.mjs dropMarks): a mark is lifted once when a thing that took its cause away happened
// (a new version of the engine or the runner, a repository added to the runner's map, a tool, skill or sign-in added to the cells, a new
// step, a changed ticket text, an owner's answer, a day). The ticket may then take a remote or burst cell once; when the same thing is
// missing again the mark is set again with what is known now and waits for the next change. A real Mac need goes with its step only.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { HERE } from './remote.mjs';
import { DAY } from '../../src/time.mjs';
import { ENDED_RUN } from '../../src/stage.mjs';

export const HEREMETA = 'heremeta:'; // heremeta:<ticket id> = { kind, thing, step, at, engine, runner, repos, has, text, answers }
export const HERETRY = 'heretry:'; // heretry:<ticket id> = { sig, n }: how often the same cause (kind, thing lacked, step; no version) was marked since a change that can cure it
export const VERSIONS = 'versions:'; // versions:engine, versions:runner, versions:repos, versions:has = what each part has now (noteVersions)
export const KINDS = ['runner', 'data', 'tool', 'signin', 'mac', 'limit', 'other'];
// What takes a mark away, by kind. A real Mac need goes only with its step: the rest of the ticket may run on a cell.
const TRIGGERS = {
  runner: ['runner', 'repos', 'step', 'text', 'answers', 'day'],
  data: ['engine', 'step', 'text', 'answers', 'day'],
  tool: ['has', 'engine', 'step', 'text', 'answers', 'day'],
  signin: ['has', 'engine', 'step', 'text', 'answers', 'day'],
  limit: ['runner', 'step', 'text', 'answers', 'day'],
  other: ['engine', 'runner', 'step', 'text', 'answers', 'day'],
  mac: ['step'],
};
// The versions that can cure a kind itself: a runner refusal and a time limit are the runner's, so each new runner version is one more try.
// For every other kind a new engine or runner version lifts the mark once for a cause; when the same cause is marked again only a change that can cure it does.
const CURES = { runner: ['runner'], limit: ['runner'] };
const VERSION_TRIGGERS = ['engine', 'runner'];
const cures = (kind, trigger) => !VERSION_TRIGGERS.includes(trigger) || (CURES[kind] ?? []).includes(trigger);
// The thing lacked, compared by name: the same sign-in, tool or file named in two different sentences is one thing.
const lackedKey = thing => String(thing ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// The kind of a mark from its text: the one an old mark, which holds nothing else, gets.
export function kindOfText(text) {
  const t = String(text ?? '');
  if (/job runner refused/i.test(t)) return 'runner';
  if (/-minute limit|time limit/i.test(t)) return 'limit';
  if (/\bmac\b|screen|simulator|xcode|\bios\b|desktop app/i.test(t)) return 'mac';
  if (/sign-in|signed-in|1password|keychain|credential|login/i.test(t)) return 'signin';
  if (/\b(tool|skill|command|binary|cli)\b|not installed|not found/i.test(t)) return 'tool';
  if (/browser|engine|database|\bdata\b|\bfiles?\b|\bstate\b/i.test(t)) return 'data';
  return 'other';
}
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
    const run = db.runsOf(id).filter(r => !ENDED_RUN.includes(r.state)).at(-1);
    return run ? db.runSteps(run.id).at(-1)?.id ?? null : null;
  } catch { return null; }
}

// Keep the ticket here: its reason, its kind (from the reason when none is given), the thing lacked, the step, the time, the versions now
// and what the ticket said and was answered at this moment.
export function markHere(db, id, why, kind = kindOfText(why), { thing, step } = {}) {
  const v = versionsOf(db), t = db.ticket(id);
  const meta = { kind, thing: thing ?? thingOf(why, kind, t?.repo), step: step ?? stepOf(db, id), at: db.now(), ...v, text: ticketText(db, id), answers: answersOf(db, id) };
  db.kv(`${HERE}${id}`, why);
  db.kv(`${HEREMETA}${id}`, JSON.stringify(meta));
  const sig = JSON.stringify([kind, lackedKey(meta.thing), meta.step]);
  let prev = null; try { prev = JSON.parse(db.kv(`${HERETRY}${id}`) ?? 'null'); } catch {}
  db.kv(`${HERETRY}${id}`, JSON.stringify({ sig, n: prev?.sig === sig ? prev.n + 1 : 1 }));
}

// What took the mark of this ticket away, or null when nothing did. An old mark with only text has no baseline: only a new engine or runner ends it, and a day never does. Parts that have a
// value now counts as changed once. A day or a new engine or runner version (unless it cures the kind) counts only until the same cause was marked twice.
export function liftReason(db, id) {
  const text = db.kv(`${HERE}${id}`);
  if (text === null) return null;
  const meta = metaOf(db, id), kind = meta?.kind ?? kindOfText(text), now = versionsOf(db);
  if (!meta && kind === 'mac') return null;
  const differs = (base, cur) => cur !== null && cur !== undefined && cur !== '[]' && base !== cur; // an empty list is nothing the cells have
  let try_ = null; try { try_ = JSON.parse(db.kv(`${HERETRY}${id}`) ?? 'null'); } catch {}
  const repeated = (try_?.n ?? 1) >= 2;
  for (const trigger of TRIGGERS[kind] ?? TRIGGERS.other) {
    if (repeated && !cures(kind, trigger) && trigger !== 'day') continue; // the same cause marked again: a new version alone cannot cure it
    if (trigger === 'day') { if (meta && (db.now() - meta.at >= DAY && (try_?.n ?? 1) < 2)) return 'day'; }
    else if (trigger === 'step') { if (meta && differs(meta.step, stepOf(db, id))) return 'step'; }
    else if (trigger === 'text') { if (meta && differs(meta.text, ticketText(db, id))) return 'text'; }
    else if (trigger === 'answers') { if (meta && answersOf(db, id) > (meta.answers ?? 0)) return 'answers'; }
    else if (differs(meta?.[trigger], now[trigger]) && (meta || trigger === 'engine' || trigger === 'runner')) return trigger; // a text-only mark has no baseline for the repositories or the cells' tools: only a new engine or runner ends it
  }
  return null;
}
// Lift the mark when something took its cause away. True when it was lifted.
export function liftMark(db, id) {
  const why = liftReason(db, id);
  if (!why) return false;
  const kind = metaOf(db, id)?.kind ?? kindOfText(db.kv(`${HERE}${id}`));
  db.kvDelete(`${HERE}${id}`); db.kvDelete(`${HEREMETA}${id}`);
  if (why !== 'day' && cures(kind, why)) db.kvDelete(`${HERETRY}${id}`); // a change that can cure it is a new start; a day or a version alone keeps the count, so the same cause is not tried a third time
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
    const k = KINDS.includes(meta?.kind) ? meta.kind : kindOfText(text);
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
