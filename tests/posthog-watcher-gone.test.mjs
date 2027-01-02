// The PostHog watcher is retired (the weekly audit reads PostHog). Its names stay out of the code, a database that still holds its
// table opens, its six skipped engine faults are kept in posthog-skips.json, and `faults --reports` counts from the audit records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open, SCHEMA_VERSION } from '../src/db.mjs';
import { keepPosthog, reportsLines, reportsNow, reportsDetail } from '../src/posthog-record.mjs';
import { COUNTED_REPOS as COUNTED_FOR_OWNER } from '../src/posthog-record.mjs';
const O = COUNTED_FOR_OWNER[0].split('/')[0]; // the owner's name on GitHub

const ROOT = join(import.meta.dirname, '..');
const join2 = (a, b) => a + b; // each name is built from two parts, so this file names none of them
const GONE = [join2('posthog-', 'watch'), join2('posthog', 'Look'), join2('posthog.', 'look'), join2('POSTHOG_', 'RUNBOOK'),
  join2('regroup', 'Once'), join2('group', 'Context'), join2('ask', 'Findings'), join2('answer', 'Findings')];

function files(dir) {
  const out = [];
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (f === 'node_modules' || f === '.git') continue;
    if (statSync(p).isDirectory()) out.push(...files(p)); else out.push(p);
  }
  return out;
}

test('no line of src, bin, template, adapters, tests or scripts names the retired watcher or its grouping and question', () => {
  const hits = [];
  for (const d of ['src', 'bin', 'template', 'adapters', 'tests', 'scripts']) {
    for (const p of files(join(ROOT, d))) {
      const text = readFileSync(p, 'utf8');
      for (const name of GONE) if (text.includes(name)) hits.push(`${p.slice(ROOT.length + 1)}: ${name}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('a database that holds the old watch_findings table opens and loses it, and the open keeps every ticket', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-gone-'));
  try {
    const path = join(dir, 'w.db');
    let db = open(path);
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Goal' });
    db.raw.exec(`CREATE TABLE watch_findings (outcome TEXT NOT NULL, fingerprint TEXT NOT NULL, title TEXT, detail TEXT, measure REAL NOT NULL,
      seen TEXT, state TEXT NOT NULL DEFAULT 'new', skipMeasure REAL, fix TEXT, fixedIn TEXT, looks INTEGER NOT NULL DEFAULT 1, at INTEGER NOT NULL, PRIMARY KEY (outcome, fingerprint))`);
    db.raw.exec(`INSERT INTO watch_findings (outcome, fingerprint, measure, at) VALUES ('G', 'engine_fault:loop', 68, 1)`);
    db.close();
    db = open(path);
    const tables = db.raw.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map(r => r.name);
    assert.ok(!tables.includes('watch_findings'), 'the table is dropped');
    assert.equal(db.ticket('G').title, 'Goal');
    assert.equal(db.meta('version'), String(SCHEMA_VERSION));
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('posthog-skips.json holds the six skipped engine faults', () => {
  const rows = JSON.parse(readFileSync(join(ROOT, 'posthog-skips.json'), 'utf8'));
  assert.deepEqual(rows, [
    { fingerprint: 'engine_fault:loop', events: 68, installs: 1 },
    { fingerprint: 'engine_fault:crash:src/db.mjs#verdictResults', events: 1, installs: 1 },
    { fingerprint: 'engine_fault:slow:bin/of.mjs#timed', events: 4, installs: 1 },
    { fingerprint: 'engine_fault:stuck:agent', events: 25, installs: 1 },
    { fingerprint: 'engine_fault:stuck:code.github.push', events: 1, installs: 1 },
    { fingerprint: 'daily_usage:slow-runs', events: 1, installs: 1 }]);
});

const ENGINE = (O + '/outcome-factory'), MAC = COUNTED_FOR_OWNER[1], DAY = 86_400_000, NOW = Date.UTC(2026, 11, 28);
const rec = (repo, ago, bad) => ({ repo, from: new Date(NOW - ago * DAY - 7 * DAY).toISOString(), to: new Date(NOW - ago * DAY).toISOString(), complete: true, reports: 3, installs: 2, bad, tickets: [], fixes: [] });
function board(records) {
  const db = open(':memory:', { now: () => NOW });
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  records.forEach((r, i) => { const id = `A-${i + 1}`; db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Audit', repo: 'x' }); keepPosthog(db, { ticket: id, run: `${id}#1`, repo: r.repo, posthog: r, now: new Date(NOW).toISOString() }); });
  return db;
}

test('faults --reports sums the bad count of the newest record of each repository', () => {
  const db = board([rec(ENGINE, 20, 9), rec(ENGINE, 2, 3), rec(MAC, 1, 4)]);
  assert.deepEqual(reportsLines(db), ['7', 'bad: 7 bad reports in the newest record of each repository']);
  assert.equal(reportsNow(db), 7);
});

test('faults --reports adds 1 for a newest record older than 8 days', () => {
  const db = board([rec(ENGINE, 9, 0), rec(MAC, 10, 0)]);
  assert.deepEqual(reportsLines(db), ['1', 'record: the newest record is older than 8 days']);
  assert.equal(reportsNow(board([rec(ENGINE, 8, 0), rec(MAC, 8, 0)])), 0, '8 days is not older than 8 days');
});

test('faults --reports adds 1 when the engine or the Mac app has no record yet', () => {
  assert.deepEqual(reportsLines(board([rec(ENGINE, 1, 2)])), ['3', 'bad: 2 bad reports in the newest record of each repository', `record: ${MAC} has no record yet`]);
  assert.equal(reportsNow(board([])), 2, 'no record at all: both are missing');
});

test('faults --reports --list names each repository record: age, bad count and whether complete', () => {
  const db = board([rec(ENGINE, 3, 2), { ...rec(MAC, 1, 0), complete: false, gap: 'the audit gave no read' }]);
  assert.deepEqual(reportsDetail(db), ['reports: 2 bad reports, 0 mixed groups, 0 silent senders in the newest record of each repository', `repo: ${ENGINE.toLowerCase()} newest record 3 days old, bad 2, complete`, `repo: ${MAC.toLowerCase()} newest record 1 days old, bad 0, incomplete (the audit gave no read)`]);
});

test('faults --reports --list counts mixed groups and silent senders without adding them to the number', () => {
  const db = board([{ ...rec(ENGINE, 3, 1), mixed: 2, silent: 3 }, rec(MAC, 1, 0)]);
  assert.equal(reportsNow(db), 1);
  assert.equal(reportsDetail(db)[0], 'reports: 1 bad reports, 2 mixed groups, 3 silent senders in the newest record of each repository');
});

test('with no record for the two listed repositories the 2 is the missing records, not bad reports', () => {
  const db = board([]);
  assert.deepEqual(reportsLines(db), ['2', `record: ${ENGINE} has no record yet`, `record: ${MAC} has no record yet`]);
  assert.equal(reportsDetail(db)[0], 'reports: 0 bad reports, 0 mixed groups, 0 silent senders in the newest record of each repository');
});

test('faults --reports prints one number a proof can read; --list adds the parts', async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'reports-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'r.db' }));
  const db = open(join(dir, 'r.db'));
  db.close();
  const run = (...a) => spawnSync(process.execPath, ['--no-warnings', 'bin/of.mjs', 'faults', '--reports', '--config', cfg, ...a], { encoding: 'utf8', cwd: ROOT });
  assert.equal(run().stdout, '2\n');
  const listed = run('--list').stdout.trim().split('\n');
  assert.equal(listed[0], '2');
  assert.ok(listed.length > 1);
  rmSync(dir, { recursive: true, force: true });
});

test('faults --reports on a database that does not exist prints nothing and exits 1, never the 2 of an empty board', async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFileSync, existsSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'reports-none-'));
  const cfg = join(dir, 'of.json');
  writeFileSync(cfg, JSON.stringify({ db: 'missing.db' }));
  const r = spawnSync(process.execPath, ['--no-warnings', 'bin/of.mjs', 'faults', '--reports', '--config', cfg], { encoding: 'utf8', cwd: ROOT });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /no database at/);
  assert.equal(existsSync(join(dir, 'missing.db')), false, 'the check creates no database');
  rmSync(dir, { recursive: true, force: true });
});
