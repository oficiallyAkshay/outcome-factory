// `outcome-factory stops --hours <n> --unsaved`: one number, read only (docs/reference/stops.md). It counts the cuts of a run whose work is
// not known to be kept, plus 1 while no self-test stop saved whole in the last 24 hours. A cut is a `stopped` entry (db.cutRun); a save
// is a `saved` entry marked whole (src/controller.mjs recordSaved). The self-test is one throwaway stop a day through the real save.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOUR = 3_600_000, DAY = 24 * HOUR, KEY = 'stops:selftest', RETRY = HOUR;

// The stopped entries of the last `hours` with no whole save of the same run written at or after the stop and before the run's next cut.
export function unsavedStops(db, hours = 24) {
  const from = db.now() - hours * HOUR;
  const rows = kind => db.raw.prepare(`SELECT key, body, at, rowid FROM entries WHERE kind=? ORDER BY rowid`).all(kind).map(r => ({ ...r, body: JSON.parse(r.body) }));
  const cuts = rows('stopped'), saves = rows('saved').filter(e => e.body.whole === true);
  const seen = new Set();
  let n = 0;
  for (const c of cuts) {
    if (c.at < from || seen.has(c.key)) continue;
    seen.add(c.key);
    const next = cuts.find(x => x.body.run === c.body.run && x.rowid > c.rowid && x.at > c.at)?.at ?? Infinity;
    if (!saves.some(s => s.body.run === c.body.run && s.at >= c.at && s.at < next)) n++;
  }
  return n;
}

// The last self-test: { at, whole, files, error? }, or null.
export function selfTestRecord(db) {
  try { return JSON.parse(db.kv(KEY)); } catch { return null; }
}
export const selfTestPassed = (db, ms = DAY) => { const r = selfTestRecord(db); return !!r?.whole && r.at >= db.now() - ms; };

// The number the command prints: unsaved stops, plus 1 when no self-test saved whole in the last 24 hours (a quiet day is proven, never assumed).
export const unsavedCount = (db, hours = 24) => unsavedStops(db, hours) + (selfTestPassed(db) ? 0 : 1);

// A self-test is due when none ran in a day, or the last one failed more than an hour ago.
export function selfTestDue(db) {
  const r = selfTestRecord(db);
  return !r || r.at < db.now() - (r.whole ? DAY : RETRY);
}

// A throwaway repository and run folder in the scratch space: a tracked edit, an untracked file, an ignored file, a `.proof/` file and a
// file that holds a key shape (built here, never written in a source file) are stopped through the same save a real stop calls
// (adapters/agent/worktree.mjs save), then each file is read back. Starts no agent and takes no run slot. The folder is removed at the end,
// and a leftover of a self-test a restart cut is removed at the start. Returns { whole, files, error? }; it never throws.
export async function runSelfTest({ scratch = join(tmpdir(), 'of-stops-selftest'), copy, words } = {}) {
  const { worktrees } = await import('../adapters/agent/worktree.mjs');
  const { exec } = await import('../adapters/exec.mjs');
  const files = [];
  try {
    rmSync(scratch, { recursive: true, force: true });
    const repo = join(scratch, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...a) => exec('git', ['-C', repo, '-c', 'user.name=selftest', '-c', 'user.email=none', '-c', 'commit.gpgsign=false', ...a], { timeout: 60_000 });
    await git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, '.gitignore'), 'ignored.txt\n');
    writeFileSync(join(repo, 'tracked.txt'), 'one\n');
    await git('add', '-A');
    await git('commit', '-q', '-m', 'start');
    const wt = worktrees({ repo, dir: join(scratch, 'wt'), base: 'HEAD', copy, words: words ?? (async () => []) });
    const run = 'SELFTEST-1', ticket = 'SELFTEST';
    const path = await wt.open(run, ticket);
    const key = ['sk', 'ant', 'x'.repeat(40)].join('-');
    const text = { 'tracked.txt': 'two\n', 'untracked.txt': 'new\n', 'ignored.txt': 'ignored\n', '.proof/note.txt': 'note\n', 'key.txt': `${key}\n` };
    mkdirSync(join(path, '.proof'), { recursive: true });
    for (const [p, body] of Object.entries(text)) writeFileSync(join(path, p), body);
    const saved = await wt.save(run, ticket);
    if (!saved?.whole) throw new Error('the save was not whole');
    const kept = join(scratch, 'kept', ticket, run), branch = wt.branch(run, ticket);
    const show = p => git('show', `${branch}:${p}`).then(String, () => null);
    // Where each file must be: the two ordinary edits in the commit; the others (never committed) in the kept folder; the key file in no commit.
    for (const [p, body] of Object.entries(text)) {
      const inCommit = ['tracked.txt', 'untracked.txt'].includes(p);
      const there = inCommit ? await show(p) : existsSync(join(kept, p)) ? readFileSync(join(kept, p), 'utf8') : null;
      const leaked = !inCommit && await show(p) !== null;
      files.push({ path: p, where: inCommit ? 'commit' : 'kept', ok: there === body && !leaked });
    }
    const whole = files.every(f => f.ok);
    return { whole, files, ...(whole ? {} : { error: `not read back: ${files.filter(f => !f.ok).map(f => f.path).join(', ')}` }) };
  } catch (e) {
    return { whole: false, files, error: String(e?.message ?? e).slice(0, 300) };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* the next self-test removes it */ }
  }
}

// Runs the self-test and records its result and time; a failure raises one alarm, a pass clears it.
export async function selfTest(db, opts = {}) {
  const r = await runSelfTest(opts);
  db.kv(KEY, JSON.stringify({ at: db.now(), whole: r.whole, files: r.files.map(f => `${f.path}:${f.ok ? 'ok' : 'bad'}`), ...(r.error && { error: r.error }) }));
  if (r.whole) db.clearAlarm('engine:stops-selftest');
  else db.alarm({ key: 'engine:stops-selftest', text: `The daily test stop did not save all its work, so a real stop may lose work: ${r.error}` });
  return r;
}
