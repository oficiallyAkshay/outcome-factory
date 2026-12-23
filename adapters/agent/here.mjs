// The mark that keeps a ticket on the engine machine (HERE, ./remote.mjs) with its kind, its time and the versions of the engine and
// of the job runner when it was set. The mark's text stays in HERE; the rest is one record beside it (HEREMETA).
// A mark whose cause the runner or the engine's own data can end is tried again once after that part has a new version (liftMarks):
// the ticket may take a remote or burst cell once, and when the same reason comes back the mark is set again with the new versions,
// so the same version never tries twice. A mark that names a real Mac need, a time limit or another cause stays until its ticket ends.
import { spawn } from 'node:child_process';
import { HERE } from './remote.mjs';

export const HEREMETA = 'heremeta:'; // heremeta:<ticket id> = { kind, at, engine, runner }
export const VERSIONS = 'versions:'; // versions:engine, versions:runner = the version each part has now (noteVersions)
export const KINDS = ['runner', 'data', 'mac', 'limit', 'other'];
const PART = { runner: 'runner', data: 'engine' }; // the kinds a new version of a part may end: the version that counts for each

// The kind of a mark from its text: the one an old mark, which holds nothing else, gets.
export function kindOfText(text) {
  const t = String(text ?? '');
  if (/job runner refused/i.test(t)) return 'runner';
  if (/-minute limit|time limit/i.test(t)) return 'limit';
  if (/\bmac\b|screen|simulator|xcode|\bios\b|desktop app/i.test(t)) return 'mac';
  if (/sign-in|signed-in|1password|browser|engine|database|\bdata\b|\bfiles?\b|\bstate\b|keychain/i.test(t)) return 'data';
  return 'other';
}

export const versionsOf = db => ({ engine: db.kv(`${VERSIONS}engine`), runner: db.kv(`${VERSIONS}runner`) });
export function noteVersions(db, { engine = null, runner = null }) {
  for (const [k, v] of [['engine', engine], ['runner', runner]]) if (v && db.kv(`${VERSIONS}${k}`) !== String(v)) db.kv(`${VERSIONS}${k}`, String(v));
}
export function metaOf(db, id) { try { return JSON.parse(db.kv(`${HEREMETA}${id}`) ?? 'null'); } catch { return null; } }

// Keep the ticket here: its reason, its kind (from the reason when none is given), the time and the versions now.
export function markHere(db, id, why, kind = kindOfText(why)) {
  db.kv(`${HERE}${id}`, why);
  db.kv(`${HEREMETA}${id}`, JSON.stringify({ kind, at: db.now(), ...versionsOf(db) }));
}
// Lift the mark of a ticket whose cause is a part that has a new version since the mark was set. True when it was lifted.
export function liftMark(db, id) {
  const text = db.kv(`${HERE}${id}`);
  if (text === null) return false;
  const meta = metaOf(db, id), part = PART[meta?.kind ?? kindOfText(text)], now = part ? versionsOf(db)[part] : null;
  if (!now || meta?.[part] === now) return false;
  db.kvDelete(`${HERE}${id}`); db.kvDelete(`${HEREMETA}${id}`);
  return true;
}
// The open tickets kept here, by kind (GET /api/cells keptHere). A mark with only its text counts by the kind its text gives.
export function keptHere(db) {
  const out = Object.fromEntries(KINDS.map(k => [k, 0]));
  for (const key of db.kvKeys(HERE)) {
    const id = key.slice(HERE.length), kind = metaOf(db, id)?.kind ?? kindOfText(db.kv(key));
    out[KINDS.includes(kind) ? kind : 'other']++;
  }
  return out;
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
