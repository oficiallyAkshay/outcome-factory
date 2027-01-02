// The trial guard for the memory changes. Each change ships off and turns on only with a passed trial record that is still valid.
//
// One state file (trial.json beside the engine database) holds, per change: the trial record { version, checks, mismatches, result,
// at }, whether the change is on, an owner override (only "off" exists), and the live readings { ok, detail, at } the change gave.
// Clean `each` readings with the same detail that start within 5 minutes of each other are one row { ok, detail, at (newest), from
// (first), n }, so frequent looks do not grow the file (not for EACH changes, and a bad reading is always its own row).
// A record is valid while its version, a hash of the change's own files, is the version those files have now: an engine or app
// update that leaves the files as they were keeps it; an update that touches them makes it stale, and the quick trial runs again
// before the new way takes over (decide). The engine asks several times a second, so the parsed file is kept and read again only when its
// stat shows another file: a fault or another process that switches a change off still takes effect with no restart.
import { readFileSync, writeFileSync, renameSync, mkdtempSync, cpSync, rmSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';

export const CHANGES = ['jobs', 'changes', 'reader', 'light-window', 'sleep'];
import { DAY, MINUTE } from './time.mjs';
export const DAY_MS = DAY;
const BURST_MS = 10_000;
const JOIN_MS = 5 * MINUTE;

// The files each change owns, relative to the engine folder. The tickets that build a change list its files here.
// The changes whose pass stays valid when an update changes their files: no trial runs at an update. The load test and the replay in
// the gate, and the live samples, watch them after it. Their record keeps the version it was made at.
export const STABLE = new Set(['reader']);
// The changes whose every clean live reading counts (a sample is a real case, however close to the last): the proof counts them one by one.
export const EACH = new Set(['reader']);

export const OWN_FILES = { jobs: ['adapters/agent/deny.mjs', 'src/trial-jobs.mjs'], changes: ['src/held-rows.mjs'], reader: ['src/front.mjs', 'src/front-helper.mjs'], 'light-window': ['src/trial-window.mjs'], sleep: ['src/trial-window.mjs'] };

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
  changes: m => ({ ok: m.differences === 0, detail: `${m.differences} difference(s) between the held board and a full read` }),
  reader: m => ({ ok: m.front === 1 && m.slowReads === 0 && m.bytes < 200 * 1024 * 1024 && (m.differences ?? 0) === 0 && (m.behindMs ?? 0) <= 2000, detail: `${m.front} front process(es), ${m.slowReads} read(s) over 500 ms, ${m.bytes} bytes, ${m.differences ?? 0} difference(s), ${m.behindMs ?? 0} ms behind` }),
  'light-window': m => ({ ok: m.differences === 0, detail: `${m.differences} difference(s) between the short list and a full read` }),
  sleep: m => ({ ok: m.differences === 0 && m.reads === 0, detail: `${m.reads} read(s) while hidden, ${m.differences} difference(s) after waking` }),
};

// The parsed state file, by resolved path: every guard of this process on one file shares it.
const KEPT = new Map();
// What tells one version of a file from the next without reading it; null for no file.
function stamp(path) {
  try { const s = statSync(path, { bigint: true }); return `${s.mtimeNs}:${s.ino}:${s.size}`; } catch { return null; }
}
const blank = () => ({ on: false, record: null, override: null, readings: [] });
// Adds a reading to the rows: a clean one that follows a clean one with the same detail joins it while that row is under JOIN_MS old.
function joinRow(rows, r) {
  const last = rows.at(-1);
  if (r.ok && last?.ok && last.detail === r.detail && r.at - (last.from ?? last.at) < JOIN_MS) rows[rows.length - 1] = { ok: true, detail: r.detail, at: r.at, from: last.from ?? last.at, n: (last.n ?? 1) + (r.n ?? 1) };
  else rows.push(r);
  return rows;
}

// A database lock is a held write, gone in moments: never a difference from a full read, so it never switches a change off.
export const LOCK_REST_MS = 2 * 60_000;
// A trial stopped for memory is no verdict on the change: it rests this long, not a day, and is tried again by itself.
export const STOPPED_REST_MS = 30 * 60_000;
export const isLock = e => /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(`${e?.code ?? ''} ${e?.errstr ?? ''} ${e?.message ?? e ?? ''}`);

// The newest NOTED entries of a list the file keeps for tracing (every switch-off, every skipped reading).
const NOTED = 50;
const noted = (list, entry) => [...(list ?? []), entry].slice(-NOTED);

export function trialGuard({ file, root = '.', own = OWN_FILES, now = Date.now, alarm = () => {} }) {
  const at = resolve(file);
  // The kept state itself: nothing may change it in place. Reads hand out copies and edits copy what they change.
  const load = () => {
    const key = stamp(at);
    let kept = KEPT.get(at);
    if (key !== null && kept?.key === key) return kept.state;
    try { kept = { key, state: JSON.parse(readFileSync(at, 'utf8')) }; } catch { KEPT.delete(at); return {}; }
    KEPT.set(at, kept);
    return kept.state;
  };
  // The stamp is taken before the rename (which keeps it), so a write by another process just after ours is never taken for ours.
  const save = s => { const t = `${file}.${process.pid}.tmp`; writeFileSync(t, JSON.stringify(s)); const key = stamp(t); renameSync(t, file); KEPT.set(at, { key, state: s }); };
  const peek = c => load()[known(c)] ?? blank(); // for reading only
  const edit = (c, f) => { const s = { ...load() }, e = s[known(c)] ?? blank(); s[c] = { ...e, readings: [...e.readings] }; const r = f(s[c]); save(s); return r; };
  // valid() is asked far more often than a change's files move: their hash is kept until one of their stats differs.
  const versions = new Map();
  const versionNow = c => {
    const key = (own[c] ?? []).map(f => stamp(join(root, f))).join(' ');
    let v = versions.get(c);
    if (v?.key !== key) versions.set(c, v = { key, version: versionOf(c, root, own) });
    return v.version;
  };

  const valid = c => { const r = peek(c).record; return !!r && r.result === 'passed' && (STABLE.has(c) || r.version === versionNow(c)); };
  const guard = {
    valid,
    // Every change has its entry in the file, off, from the first start: a proof that reads one finds it even before its trial runs.
    register() { const s = { ...load() }; const missing = CHANGES.filter(c => !s[c]); if (missing.length) { for (const c of missing) s[c] = blank(); save(s); } return missing; },
    // The stored entry of a change: its record, switch and override.
    entry: c => structuredClone(peek(c)),
    // The trial's result for the change as its files are now. No checks run is a failure, never a pass.
    record(c, { checks, mismatches, ...detail }) {
      const record = { ...detail, version: versionOf(known(c), root, own), checks, mismatches, result: checks > 0 && mismatches === 0 ? 'passed' : 'failed', at: now() };
      // A trial a database lock failed found no difference: it neither switches a change off nor takes a passed record away (it once did, so the reader
      // went off at each update or start that met a held write). The lock is noted and the passed record stands.
      if (detail.lock && record.result !== 'passed' && peek(c).record?.result === 'passed') { edit(c, e => { e.lockedAt = record.at; }); return { ...peek(c).record, lock: true, kept: true }; }
      edit(c, e => {
        e.record = JSON.parse(JSON.stringify(record));
        if (record.result !== 'passed') {
          if (e.on) e.switchOffs = noted(e.switchOffs, { why: `trial failed: ${mismatches} difference(s) in ${checks} check(s)${detail.error ? `, ${String(detail.error).slice(0, 120)}` : ''}${detail.stopped ? `, stopped: ${String(detail.stopped).slice(0, 80)}` : ''}`, at: now() });
          e.on = false;
        }
      });
      return record;
    },
    // On with no trial: a change that no trial found a difference in (none ran, or one ended with no verdict). The live readings watch it.
    trust(c) {
      const e = peek(c), r = e.record;
      if (e.override === 'off' || e.differedAt || r?.mismatches || r?.result === 'passed') return false;
      edit(c, x => { x.record = { version: versionOf(known(c), root, own), checks: 0, mismatches: 0, result: 'passed', trusted: true, at: now() }; x.on = true; });
      return true;
    },
    // On only with a valid passed record; never against an owner's off.
    turnOn(c) {
      if (!valid(c)) throw new Error(`${c} stays off: no valid passed trial record`);
      if (peek(c).override === 'off') throw new Error(`${c} stays off: the owner turned it off`);
      edit(c, e => { e.on = true; });
    },
    turnOff(c) { edit(c, e => { if (e.on) e.switchOffs = noted(e.switchOffs, { why: 'turned off by a call of turnOff', at: now() }); e.on = false; }); },
    // A difference from a full read: the change is off and stays off until a trial passes that is newer than the difference.
    differ(c, why = 'a difference from a full read') { let was = false; edit(c, e => { was = e.on; e.on = false; e.differedAt = now(); if (was) e.switchOffs = noted(e.switchOffs, { why: String(why).slice(0, 200), at: now() }); }); return was; },
    // A change a difference turned off waits for a newer passed trial; any other off change with a valid record and no override may go on.
    mayTurnOn(c) { const e = peek(c); return !e.on && e.override !== 'off' && valid(c) && !(e.differedAt > e.record.at); },
    // A difference that no later live reading repeats was a passing one (the held board and the full read were taken at two moments of a busy board): a clean reading taken
    // at least `afterMs` after the difference ends it and switches the change on again, so one passing difference no longer leaves the engine answering every read until a restart.
    settle(c, { afterMs = 30_000 } = {}) {
      const e = peek(c), last = e.readings.at(-1);
      if (e.on || e.override === 'off' || !valid(c) || !(e.differedAt > e.record.at) || !last?.ok || last.at - e.differedAt < afterMs) return false;
      edit(c, x => { delete x.differedAt; x.on = true; });
      return true;
    },
    // The owner's override can turn a change off, never on.
    override(c, value) {
      if (value !== 'off' && value !== null) throw new Error('an owner override can only turn a change off');
      edit(c, e => { e.override = value; if (value === 'off') { if (e.on) e.switchOffs = noted(e.switchOffs, { why: 'the owner turned it off', at: now() }); e.on = false; } });
    },
    // The way that runs now: the new way only when the change is on, the record is valid and no override is off.
    active(c) { const e = peek(c); return e.on && e.override !== 'off' && valid(c); },
    // An engine or app update: a change that is on with a stale record runs its quick trial again before it takes over; the old way
    // runs while that trial fails. `quick` returns { checks, mismatches }.
    async decide(c, quick) {
      if (guard.active(c)) return 'new';
      const e = peek(c);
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
      const e = peek(c);
      if (e.override === 'off' || !quick) return 'old';
      if (guard.rests(c)) return 'old';
      let r;
      try { r = await quick(); } catch (err) {
        // A lock is a held write, gone in moments: the trial is tried again within LOCK_REST_MS, never a day later.
        if (isLock(err)) guard.record(c, { checks: 0, mismatches: 0, lock: true, error: String(err?.message ?? err).slice(0, 200) });
        return 'old';
      }
      guard.record(c, r);
      if (valid(c)) guard.turnOn(c);
      return guard.active(c) ? 'new' : 'old';
    },
    // A trial a lock stopped while a difference stood: the passed record was kept and only `lockedAt` noted, so it waits for its short retry.
    lockPending(c) { const e = peek(c); return !!e.record && (!!e.record.lock || e.lockedAt > e.record.at); },
    // A failed record rests a day before the next trial; one a database lock caused rests LOCK_REST_MS.
    rests(c) { const r = peek(c).record; return r?.result === 'failed' && now() - r.at < (r.lock ? LOCK_REST_MS : r.stopped ? STOPPED_REST_MS : DAY_MS); },
    // Why a change is not the one that answers now, in words (null when it is): the owner's off, no record, a failed or stale record, a
    // difference that no newer pass has followed, or a switch that stands off. The reader's window rows say `reader-off`; this says why.
    whyOff(c) {
      const e = peek(c), r = e.record;
      if (guard.active(c)) return null;
      if (e.override === 'off') return 'the owner turned it off';
      if (!r) return 'no trial has run yet, so there is no record';
      if (r.result !== 'passed') return `the last trial failed (${r.checks ?? 0} check(s), ${r.mismatches ?? 0} difference(s)${r.stopped ? `, stopped: ${String(r.stopped).slice(0, 80)}` : ''}${r.error ? `, ${String(r.error).slice(0, 80)}` : ''})${guard.rests(c) ? ', and it rests before the next one' : ''}`;
      if (!valid(c)) return 'its passed record is for other files than the engine holds now';
      if (e.differedAt > r.at) return `a difference from a full read turned it off after the last passed trial${e.switchOffs?.at(-1)?.why ? `: ${e.switchOffs.at(-1).why}` : ''}`;
      return `a passed record stands and it is switched off${e.switchOffs?.at(-1)?.why ? `: ${e.switchOffs.at(-1).why}` : ''}`;
    },
    // What a reader of the engine's answers needs to see of a change: its switch, its record, its newest reasons, and why it is off.
    summary(c) {
      const e = peek(c), r = e.record;
      return { on: guard.active(c), switched: !!e.on, valid: valid(c), override: e.override ?? null, why: guard.whyOff(c), rests: guard.rests(c),
        record: r ? { result: r.result, at: r.at, checks: r.checks ?? 0, mismatches: r.mismatches ?? 0, ...(r.error && { error: String(r.error).slice(0, 200) }), ...(r.stopped && { stopped: String(r.stopped).slice(0, 200) }), ...(r.lock && { lock: true }) } : null,
        differedAt: e.differedAt ?? null, switchOffs: (e.switchOffs ?? []).slice(-5), readings: e.readings.slice(-3).map(x => ({ ok: x.ok, at: x.at, detail: String(x.detail ?? '').slice(0, 160) })) };
    },
    // A fault after the switch: the old way is back at the next read, with no restart, and one alarm is raised.
    fault(c, e) {
      if (isLock(e)) { guard.skip(c, e); return false; } // retried at the next read: a lock is no fault of the change
      let was = false;
      edit(c, x => { was = x.on; x.on = false; if (was) x.switchOffs = noted(x.switchOffs, { why: String(e?.message ?? e).slice(0, 200), at: now() }); });
      if (was) alarm({ key: `trial:${c}`, text: `${c} switched off after a fault: ${e?.message ?? e}` });
      return was;
    },
    // A reading a lock stopped: no difference and no bad reading, so the streak and the switch stay as they are. Its reason and time are kept
    // in the trial file (`skips`, the newest 50), as each switch-off is (`switchOffs`), so a later miss can be traced.
    skip(c, e) { edit(c, x => { x.skips = noted(x.skips, { why: String(e?.message ?? e).slice(0, 200), at: now() }); }); return false; },
    // A live reading, kept with its time; readings older than a day go.
    reading(c, { ok, detail = '', each = false }) {
      // `each` readings (one for each look or each change the board sends) all count: clean ones join into a counted row (joinRow), which
      // also folds the rows an older engine left one by one. Without it, a clean reading that follows a clean one within 10 seconds takes
      // its place, so a burst (a job's every start) does not fill the file; a counted row is never replaced. EACH changes keep every one.
      edit(c, e => {
        const t = now(), next = { ok: !!ok, detail, at: t }, rs = e.readings.filter(r => t - r.at < DAY_MS), last = rs.at(-1);
        if (each && !EACH.has(c)) { e.readings = [...rs, next].reduce(joinRow, []); return; }
        if (!each && !EACH.has(c) && ok && last?.ok && !last.n && t - last.at < BURST_MS) rs.pop();
        e.readings = [...rs, next];
      });
    },
    // `trial check <change>`: 1 only when on, valid and every reading of the last 24 hours is clean. No reading in that time is an error.
    check(c) {
      known(c);
      if (!guard.active(c)) return 0;
      const t = now(), recent = peek(c).readings.filter(r => t - r.at < DAY_MS);
      if (!recent.length) throw new Error(`${c} has no live reading in the last 24 hours`);
      return recent.every(r => r.ok) ? 1 : 0;
    },
    // `trial check --unproved`: how many changes are on without a valid record.
    unproved() { return CHANGES.filter(c => peek(c).on && !valid(c)).length; },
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
