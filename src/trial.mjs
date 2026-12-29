// The trial guard for the memory changes. Each change ships off and turns on only with a passed trial record that is still valid.
//
// One state file (trial.json beside the engine database) holds, per change: the trial record { version, checks, mismatches, result,
// at }, whether the change is on, an owner override (only "off" exists), and the live readings { ok, detail, at } the change gave.
// A record is valid while its version, a hash of the change's own files, is the version those files have now: an engine or app
// update that leaves the files as they were keeps it; an update that touches them makes it stale, and the quick trial runs again
// before the new way takes over (decide). Every read goes to the file again, so a fault that switches a change off takes effect with
// no restart.
import { readFileSync, writeFileSync, renameSync, mkdtempSync, cpSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';

export const CHANGES = ['jobs', 'watcher', 'changes', 'reader', 'light-window', 'sleep'];
import { DAY } from './time.mjs';
export const DAY_MS = DAY;
const BURST_MS = 10_000;

// The files each change owns, relative to the engine folder. The tickets that build a change list its files here.
// The changes whose pass stays valid when an update changes their files: no trial runs at an update. The load test and the replay in
// the gate, and the live samples, watch them after it. Their record keeps the version it was made at.
export const STABLE = new Set(['reader']);
// The changes whose every clean live reading counts (a sample is a real case, however close to the last): the proof counts them one by one.
export const EACH = new Set(['reader']);

export const OWN_FILES = { jobs: ['adapters/agent/deny.mjs', 'src/trial-jobs.mjs'], watcher: ['src/job-watcher.mjs'], changes: ['src/held-rows.mjs'], reader: ['src/front.mjs', 'src/front-helper.mjs'], 'light-window': ['src/trial-window.mjs'], sleep: ['src/trial-window.mjs'] };

export function known(change) {
  if (!CHANGES.includes(change)) throw new Error(`unknown change "${change}"; the changes are ${CHANGES.join(', ')}`);
  return change;
}

// The version of a change: a hash of its own files' bytes (a missing file hashes as missing).
export function versionOf(change, root, own = OWN_FILES) {
  const h = createHash('sha256');
  for (const f of own[known(change)] ?? []) { const p = join(root, f); h.update(`${f}\0${existsSync(p) ? readFileSync(p) : 'missing'}\0`); }
  return h.digest('hex').slice(0, 16);
}

// The live readings each change gives: a measurement in, { ok, detail } out.
export const READERS = {
  jobs: m => ({ ok: m.leftOutServers === 0 && m.missingToolFailures === 0, detail: `${m.leftOutServers} job(s) lack the board's server, ${m.missingToolFailures} failed for a missing tool` }),
  watcher: m => ({ ok: m.watchers === 1 && m.bytes < 50 * 1024 * 1024 && m.orphans === 0, detail: `${m.watchers} watcher(s), ${m.bytes} bytes, ${m.orphans} process(es) of ended jobs alive` }),
  changes: m => ({ ok: m.differences === 0, detail: `${m.differences} difference(s) between the held board and a full read` }),
  reader: m => ({ ok: m.front === 1 && m.slowReads === 0 && m.bytes < 200 * 1024 * 1024 && (m.differences ?? 0) === 0 && (m.behindMs ?? 0) <= 2000, detail: `${m.front} front process(es), ${m.slowReads} read(s) over 500 ms, ${m.bytes} bytes, ${m.differences ?? 0} difference(s), ${m.behindMs ?? 0} ms behind` }),
  'light-window': m => ({ ok: m.differences === 0, detail: `${m.differences} difference(s) between the short list and a full read` }),
  sleep: m => ({ ok: m.differences === 0 && m.reads === 0, detail: `${m.reads} read(s) while hidden, ${m.differences} difference(s) after waking` }),
};

export function trialGuard({ file, root = '.', own = OWN_FILES, now = Date.now, alarm = () => {} }) {
  const load = () => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; } };
  const save = s => { const t = `${file}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(s, null, 2)); renameSync(t, file); };
  const entry = (s, c) => (s[c] ??= { on: false, record: null, override: null, readings: [] });
  const edit = (c, f) => { const s = load(); const r = f(entry(s, known(c))); save(s); return r; };
  const get = c => entry(load(), known(c));

  const valid = c => { const r = get(c).record; return !!r && r.result === 'passed' && (STABLE.has(c) || r.version === versionOf(c, root, own)); };
  const guard = {
    valid,
    // Every change has its entry in the file, off, from the first start: a proof that reads one finds it even before its trial runs.
    register() { const s = load(); const missing = CHANGES.filter(c => !s[c]); if (missing.length) { CHANGES.forEach(c => entry(s, c)); save(s); } return missing; },
    // The stored entry of a change: its record, switch and override.
    entry: c => get(known(c)),
    // The trial's result for the change as its files are now. No checks run is a failure, never a pass.
    record(c, { checks, mismatches, ...detail }) {
      const record = { ...detail, version: versionOf(known(c), root, own), checks, mismatches, result: checks > 0 && mismatches === 0 ? 'passed' : 'failed', at: now() };
      edit(c, e => { e.record = record; if (record.result !== 'passed') e.on = false; });
      return record;
    },
    // On only with a valid passed record; never against an owner's off.
    turnOn(c) {
      if (!valid(c)) throw new Error(`${c} stays off: no valid passed trial record`);
      if (get(c).override === 'off') throw new Error(`${c} stays off: the owner turned it off`);
      edit(c, e => { e.on = true; });
    },
    turnOff(c) { edit(c, e => { e.on = false; }); },
    // The owner's override can turn a change off, never on.
    override(c, value) {
      if (value !== 'off' && value !== null) throw new Error('an owner override can only turn a change off');
      edit(c, e => { e.override = value; if (value === 'off') e.on = false; });
    },
    // The way that runs now: the new way only when the change is on, the record is valid and no override is off.
    active(c) { const e = get(c); return e.on && e.override !== 'off' && valid(c); },
    // An engine or app update: a change that is on with a stale record runs its quick trial again before it takes over; the old way
    // runs while that trial fails. `quick` returns { checks, mismatches }.
    async decide(c, quick) {
      if (guard.active(c)) return 'new';
      const e = get(c);
      if (!e.on || e.override === 'off' || valid(c) || !quick) return 'old';
      let r;
      try { r = await quick(); } catch { return 'old'; }
      guard.record(c, r);
      return guard.active(c) ? 'new' : 'old';
    },
    // A change a fault (or no passed trial yet) left off: its quick trial runs again at the next start, and a pass switches it on. `decide`
    // never does this: it leaves an off change off, so one fault kept the change off for good. A failed record rests a day; an owner's off stays.
    async revive(c, quick) {
      if (guard.active(c)) return 'new';
      const e = get(c);
      if (e.override === 'off' || !quick) return 'old';
      if (e.record?.result === 'failed' && now() - e.record.at < DAY_MS) return 'old';
      let r;
      try { r = await quick(); } catch { return 'old'; }
      guard.record(c, r);
      if (valid(c)) guard.turnOn(c);
      return guard.active(c) ? 'new' : 'old';
    },
    // A fault after the switch: the old way is back at the next read, with no restart, and one alarm is raised.
    fault(c, e) {
      let was = false;
      edit(c, x => { was = x.on; x.on = false; });
      if (was) alarm({ key: `trial:${c}`, text: `${c} switched off after a fault: ${e?.message ?? e}` });
      return was;
    },
    // A live reading, kept with its time; readings older than a day go.
    reading(c, { ok, detail = '', each = false }) {
      // A clean reading that follows a clean one within 10 seconds takes its place, so a burst (a job's every start) does not fill the
      // file. `each` keeps every reading (the changes check gives one for each change the board sends): the proof counts them one by one.
      edit(c, e => { const t = now(), rs = e.readings.filter(r => t - r.at < DAY_MS), last = rs.at(-1); if (!each && !EACH.has(c) && ok && last?.ok && t - last.at < BURST_MS) rs.pop(); e.readings = [...rs, { ok: !!ok, detail, at: t }]; });
    },
    // `trial check <change>`: 1 only when on, valid and every reading of the last 24 hours is clean. No reading in that time is an error.
    check(c) {
      known(c);
      if (!guard.active(c)) return 0;
      const t = now(), recent = get(c).readings.filter(r => t - r.at < DAY_MS);
      if (!recent.length) throw new Error(`${c} has no live reading in the last 24 hours`);
      return recent.every(r => r.ok) ? 1 : 0;
    },
    // `trial check --unproved`: how many changes are on without a valid record.
    unproved() { return CHANGES.filter(c => get(c).on && !valid(c)).length; },
    // The trial runs on a copy of the board; `run(copyDir)` never sees the live folder, which is left as it was.
    async trial(boardDir, run) {
      const copy = mkdtempSync(join(tmpdir(), 'of-trial-'));
      try { cpSync(resolve(boardDir), copy, { recursive: true }); return await run(copy); }
      finally { rmSync(copy, { recursive: true, force: true }); }
    },
  };
  return guard;
}

export const trialFile = dbPath => join(dirname(resolve(dbPath)), 'trial.json');
