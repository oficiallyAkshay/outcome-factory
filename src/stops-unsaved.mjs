// `outcome-factory stops --hours <n> --unsaved`: one number, read only (docs/reference/stops.md). It counts the cuts of a run whose work is
// not known to be kept, plus 1 while no self-test stop saved whole in the last 24 hours. A cut is a `stopped` entry (db.cutRun); a save
// is a `saved` entry marked whole (src/controller.mjs recordSaved). The self-test is one throwaway stop a day through the real save.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { HOUR, DAY } from './time.mjs';
const KEY = 'stops:selftest', RETRY = HOUR;

// The stopped entries of the last `hours` with no whole save of the same run written at or after the stop.
export function unsavedCuts(db, hours = 24) {
  const from = db.now() - hours * HOUR;
  const rows = (kind, since) => db.raw.prepare(`SELECT key, body, at, rowid FROM entries WHERE kind=? AND at>=? ORDER BY rowid`).all(kind, since).map(r => ({ ...r, body: JSON.parse(r.body) }));
  const cuts = rows('stopped', from);
  // The saves are read by the two fields they are judged by, never their whole bodies (files, commits, leftOut): a save holds a long file list,
  // and one pass of the sweep held the engine's main thread for 0.77 s writing them out of the database (live 2026-12-30).
  const wholeAt = new Map(); // run -> time of its newest whole save: one pass, not a walk of every save for each cut
  for (const s of db.raw.prepare(`SELECT json_extract(body,'$.run') AS run, max(at) AS at FROM entries WHERE kind='saved' AND at>=? AND json_extract(body,'$.whole')=1 GROUP BY run`).all(from)) wholeAt.set(s.run, s.at);
  const seen = new Set(), out = [];
  for (const c of cuts) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    // A whole save after a later stop of the same run also follows this one: the run was cut twice with no save between (a step that
    // failed, then a fix), and the save after the second cut holds the work of the first.
    if (!((wholeAt.get(c.body.run) ?? -Infinity) >= c.at)) out.push(c);
  }
  return out;
}
export const unsavedStops = (db, hours = 24) => unsavedCuts(db, hours).length;

// The last self-test: { at, whole, files, error? }, or null.
export function selfTestRecord(db) {
  try { return db.kvJson(KEY); } catch { return null; }
}
// Did the last test stop also start again from its saved work whole (the number of `stops --cold` adds 1 when not)?
export const selfTestResumed = (db, ms = DAY) => { const r = selfTestRecord(db); return r?.resumed === true && r.at >= db.now() - ms; };
export const selfTestPassed = (db, ms = DAY) => { const r = selfTestRecord(db); return !!r?.whole && r.at >= db.now() - ms; };

// The number the command prints: unsaved stops, plus 1 when no self-test saved whole in the last 24 hours (a quiet day is proven, never assumed).
export const unsavedCount = (db, hours = 24) => unsavedStops(db, hours) + (selfTestPassed(db) ? 0 : 1);

// The test stop's setting from the engine config: on unless the config says `selfTest: false`; an object passes its options to the test stop.
export const selfTestSetting = config => (config?.selfTest === false ? false : config?.selfTest && typeof config.selfTest === 'object' ? config.selfTest : true);

// A self-test is due when none ran in a day, or the last one failed more than an hour ago.
export function selfTestDue(db) {
  const r = selfTestRecord(db);
  return !r || r.at < db.now() - (r.whole && r.resumed !== false ? DAY : RETRY);
}

// A throwaway repository and run folder in the scratch space: a tracked edit, an untracked file, an ignored file, a `.proof/` file and a
// file that holds a key shape (built here, never written in a source file) are stopped through the same save a real stop calls
// (adapters/agent/worktree.mjs save), then each file is read back. Starts no agent and takes no run slot. The folder is removed at the end,
// and a leftover of a self-test a restart cut is removed at the start. Returns { whole, files, error? }; it never throws.
export async function runSelfTest({ scratch = join(tmpdir(), 'of-stops-selftest'), copy, words, resumeCopy } = {}) {
  const { worktrees } = await import('../adapters/agent/worktree.mjs');
  const { exec } = await import('../adapters/exec.mjs');
  const files = [];
  let resumed = null;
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
    const wt = worktrees({ repo, dir: join(scratch, 'wt'), base: 'main', copy, words: words ?? (async () => []) });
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
    // The stop is real: the worktree is removed and the branch stays. Main moves, and the run starts again through the real resume path
    // (adapters/agent/resume.mjs): the commit, each kept file and the five parts of the handover must be there. No agent runs.
    await wt.close(run, { ticket });
    writeFileSync(join(repo, 'main.txt'), 'moved\n');
    await git('add', '-A'); await git('commit', '-q', '-m', 'main moves');
    const { resumeStart, handoverWhole } = await import('../adapters/agent/resume.mjs');
    const entry = { key: 'saved:SELFTEST-1:1', at: Date.now(), run, cause: 'self-test', head: saved.head, files: saved.files, kept: saved.kept, commits: saved.commits };
    const again = await resumeStart({ wt, run: 'SELFTEST-2', ticket: { id: ticket }, saved: entry, ...(resumeCopy && { copy: resumeCopy }) });
    const back = [];
    for (const [p, body] of Object.entries(text)) {
      if (['tracked.txt', 'untracked.txt'].includes(p)) back.push({ path: p, ok: readFileSync(join(again.path, p), 'utf8') === body });
      else back.push({ path: p, ok: existsSync(join(again.path, p)) && readFileSync(join(again.path, p), 'utf8') === body });
    }
    back.push({ path: 'main.txt', ok: existsSync(join(again.path, 'main.txt')) });
    back.push({ path: 'handover', ok: handoverWhole(again.handover) });
    back.push({ path: 'holds', ok: again.entry?.body?.holds === true });
    resumed = { whole: back.every(f => f.ok), files: back };
    return { whole, files, resumed, ...(whole ? {} : { error: `not read back: ${files.filter(f => !f.ok).map(f => f.path).join(', ')}` }),
      ...(resumed.whole ? {} : { resumeError: `not resumed whole: ${back.filter(f => !f.ok).map(f => f.path).join(', ')}` }) };
  } catch (e) {
    return { whole: false, files, resumed, error: String(e?.message ?? e).slice(0, 300) };
  } finally {
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* the next self-test removes it */ }
  }
}

// Runs the self-test and records its result and time; a failure raises one alarm, a pass clears it.
export async function selfTest(db, opts = {}) {
  const r = await runSelfTest(opts);
  const resumed = r.resumed?.whole === true;
  db.kvJson(KEY, { at: db.now(), whole: r.whole, resumed, files: r.files.map(f => `${f.path}:${f.ok ? 'ok' : 'bad'}`), ...(r.error && { error: r.error }), ...(r.resumeError && { resumeError: r.resumeError }) });
  if (r.whole && resumed) db.clearAlarm('engine:stops-selftest');
  else db.alarm({ key: 'engine:stops-selftest', text: r.whole ? `The daily test stop saved its work, but the start from it did not bring it back whole, so a real next run may start without it: ${r.resumeError ?? 'the start did not run'}` : `The daily test stop did not save all its work, so a real stop may lose work: ${r.error}` });
  return r;
}
