// Done reports: one typed shape (schemas/report.json), checked before the engine saves a report in its database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { SCHEMAS } from '../src/schema.mjs';

const full = () => ({
  outcome: 'OUT-1', kind: 'full', at: '2026-12-07T21:11:00Z', title: 'Publish and integrate a package',
  started: '2026-11-28T17:28:00Z', ended: '2026-12-07T21:11:00Z', buildingMs: 202_080_000,
  achieved: 'Agent jobs waited on one login. Now every agent job goes through the pool.',
  missed: [{ text: 'The site is approved but not published.', line: 'has-a-readme' }],
  changed: {
    pullRequests: [{ repo: 'example/pool', number: 12, title: 'Route every job through the pool', merged: '2026-12-07T17:00:00Z' }],
    releases: [{ package: 'pool', version: '0.1.0', at: '2026-12-07T17:17:00Z' }],
    files: [{ repo: 'example/pool', path: 'src/engine.mjs', what: 'The column order.' }],
    settings: [{ name: 'lane', what: 'Points at the new package.' }],
  },
  lines: [{ line: 1, key: 'runs-every-agent', text: 'Runs every agent job', detail: 'Through the one command.', state: 'met',
    evidence: 'The parity tests pass on main.', repos: ['pool'], now: 'Credit first, then the subscription.', changes: ['Built the pool.'] }],
  impact: [
    { group: 'How the pool ran your agent jobs', label: 'Agent jobs sent through the pool', value: 593, unit: 'jobs',
      source: { kind: 'runlog', ref: 'OUT-1', metric: 'runs', from: '2026-12-07T00:00:00Z', to: '2026-12-11T00:00:00Z' } },
    { label: 'Downloads from npm', value: 517, unit: 'downloads', source: { kind: 'npm', ref: 'pool' }, read: '2026-12-11T12:00:00Z' },
  ],
  constraints: [{ text: 'Keep every behaviour', result: 'Every parity test passes.' }],
  repos: [{ name: 'pool', what: 'New repository, 0.1.0 released' }],
  work: { ticketsDone: 54, filed: 45, fixes: 12, reviews: 118, cancelled: 10, outcomesFiled: 0 },
  timeline: [{ at: '2026-11-28T17:28:00Z', text: 'Filed' }],
  fixes: [{ group: 'factory', text: 'A failed label step says why.' }],
  learnings: [{ group: 'Workflow', text: 'Read the limits first.', where: 'runbooks', at: '2026-12-05T00:00:00Z', ref: 'The credit-first rule' }],
  plans: [{ text: 'Strategy and architecture, version 3', at: '2026-11-28T00:00:00Z', ref: 'plan.md' }],
  answers: [{ text: 'Release with no wait.' }],
});
const short = () => ({
  outcome: 'OUT-2', kind: 'short', at: '2026-12-08T10:00:00Z', title: 'A stopped outcome',
  why: 'The owner cancelled it: the need went away.', done: ['The plan was approved.'], left: ['The build.', 'The release.'],
});

test('a valid full report and a valid short report are saved and read back unchanged', () => {
  const db = open();
  for (const r of [full(), short()]) {
    const before = structuredClone(r);
    assert.deepEqual(db.saveReport(r), before);
    assert.deepEqual(db.report(r.outcome), before);
  }
  assert.deepEqual(db.reports().map(r => r.outcome).sort(), ['OUT-1', 'OUT-2']);
  assert.equal(db.report('none'), null);
});

test('a newer report of the same outcome replaces the older one', () => {
  const db = open();
  db.saveReport(full());
  const again = { ...full(), at: '2026-12-09T00:00:00Z', achieved: 'Written again.' };
  db.saveReport(again);
  assert.deepEqual(db.report('OUT-1'), again);
  assert.equal(db.reports().length, 1);
});

const refuses = (r, reason) => {
  const db = open();
  assert.throws(() => db.saveReport(r), e => { assert.match(e.message, reason); assert.ok(e.errors?.length); return true; });
  assert.equal(db.report(r.outcome ?? 'OUT-1'), null);
  assert.deepEqual(db.reports(), []);
  assert.equal(db.raw.prepare('SELECT count(*) n FROM reports').get().n, 0);
};

test('a report with a missing field is refused with its reason, and nothing is saved', () => {
  for (const f of ['outcome', 'kind', 'at', 'achieved', 'missed', 'changed', 'lines', 'impact']) {
    const r = full(); delete r[f];
    refuses(r, new RegExp(`\\$\\.${f}: missing`));
  }
  for (const f of ['why', 'done', 'left']) { const r = short(); delete r[f]; refuses(r, new RegExp(`\\$\\.${f}: missing`)); }
  const r = full(); delete r.lines[0].evidence;
  refuses(r, /\$\.lines\[0\]\.evidence: missing/);
});

test('a measure without a unit or a source, or with an untyped source, is refused with its reason', () => {
  let r = full(); delete r.impact[0].unit; refuses(r, /\$\.impact\[0\]\.unit: missing/);
  r = full(); delete r.impact[1].source; refuses(r, /\$\.impact\[1\]\.source: missing/);
  r = full(); r.impact[0].unit = ''; refuses(r, /\$\.impact\[0\]\.unit: shorter than 1/);
  r = full(); r.impact[1].source = { kind: 'guess', ref: 'x' }; refuses(r, /\$\.impact\[1\]\.source\.kind: not one of/);
  r = full(); r.impact[1].source = 'npm pool'; refuses(r, /\$\.impact\[1\]\.source: expected object/);
});

test('a short report that has impact is refused with its reason', () => {
  refuses({ ...short(), impact: full().impact }, /\$\.impact: unknown field/);
  refuses({ ...short(), impact: [] }, /\$\.impact: unknown field/);
});

test('an unknown kind or a field the shape does not know is refused', () => {
  refuses({ ...full(), kind: 'long' }, /\$\.kind: not one of full, short/);
  refuses({ ...full(), mood: 'good' }, /\$\.mood: unknown field/);
  refuses({ ...full(), at: 'Dec 7' }, /\$\.at: does not match pattern/);
});

test('the shape is one exported schema file that the package ships', () => {
  assert.equal(SCHEMAS.report.$id, 'report');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('schemas/'));
  assert.equal(pkg.exports, undefined, 'no exports map, so schemas/report.json is reachable by path');
});

test('a database at this schema version that has no report table gains it when it opens', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-reports-'));
  try {
    const path = join(dir, 'work.db');
    const first = open(path);
    first.raw.exec('DROP TABLE reports');
    first.close();
    const db = open(path);
    assert.deepEqual(db.saveReport(short()), short());
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a done report never keeps the "Parent:" of an outcome head in its title, saved new or stored before', () => {
  const db = open();
  assert.equal(db.saveReport({ ...short(), title: 'Parent: The pack holds everything known' }).title, 'The pack holds everything known');
  assert.equal(db.report('OUT-2').title, 'The pack holds everything known');
  const dir = mkdtempSync(join(tmpdir(), 'of-reports-'));
  try {
    const path = join(dir, 'work.db');
    const first = open(path);
    first.saveReport(full());
    first.raw.prepare('UPDATE reports SET body=? WHERE outcome=?').run(JSON.stringify({ ...full(), title: 'Parent: Publish and integrate a package' }), 'OUT-1');
    first.raw.prepare('INSERT INTO reports (outcome,kind,at,body) VALUES (?,?,?,?)').run('OUT-2', 'short', short().at, JSON.stringify(short()));
    first.close();
    const db2 = open(path);
    assert.equal(db2.reports().filter(r => /^\s*Parent:/i.test(r.title)).length, 0);
    assert.deepEqual(db2.report('OUT-1'), full());
    assert.deepEqual(db2.report('OUT-2'), short());
    db2.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
