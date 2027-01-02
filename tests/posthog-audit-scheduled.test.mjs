// A counted repository with no PostHog record gets an audit filed on the engine's own clock, and that audit's done result stores the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileAudits, owed, titleOf, auditHolds } from '../src/posthog-audit.mjs';
import { keepPosthog, reportsNow, recordsOfRepo } from '../src/posthog-record.mjs';
import { COUNTED_REPOS as COUNTED_FOR_OWNER } from '../src/posthog-record.mjs';
const O = COUNTED_FOR_OWNER[0].split('/')[0]; // the owner's name on GitHub

const repoInfo = { engine: { github: (O + '/outcome-factory') }, mac: { github: COUNTED_FOR_OWNER[1] }, other: { github: 'acme/other' } };
const T0 = Date.parse('2026-12-29T12:00:00Z');
const tracker = () => { let n = 0; const calls = []; return { calls, name: 'local', create: async a => { calls.push(a); return { id: `A-${++n}`, source: 'local', title: a.title }; } }; };
const reading = repo => ({ repo, from: '2026-12-23T16:46:00Z', to: new Date(T0).toISOString(), complete: true, reports: 3, installs: 2, bad: 0, tickets: [], fixes: [] });

test('the scheduled audit files one audit for each counted repository with no record, and its result stores the record', async () => {
  const db = open(':memory:', { now: () => T0 }), t = tracker();
  assert.equal(reportsNow(db), 2, 'two repositories with no record read 2');
  assert.deepEqual(owed(db, repoInfo).map(o => o.key), ['engine', 'mac'], 'a repository off the list is owed nothing');
  const made = await fileAudits({ db, tracker: t, repoInfo });
  assert.equal(made.length, 2);
  assert.deepEqual(t.calls.map(c => [c.title, c.job, c.repo]), [[titleOf('engine'), 'audit', 'engine'], [titleOf('mac'), 'audit', 'mac']]);
  assert.deepEqual(owed(db, repoInfo), [], 'an open audit is not filed twice');
  assert.deepEqual(await fileAudits({ db, tracker: t, repoInfo }), []);
  for (const [i, repo] of [(O + '/outcome-factory'), COUNTED_FOR_OWNER[1]].entries()) keepPosthog(db, { ticket: made[i], run: 'r1', repo, posthog: reading(repo), now: new Date(T0).toISOString() });
  assert.equal(recordsOfRepo(db, (O + '/outcome-factory')).length, 1);
  assert.equal(reportsNow(db), 0, 'both records stored: faults --reports reads 0');
});

test('a repository whose newest record nears the stale age is owed a new audit', () => {
  const db = open(':memory:', { now: () => T0 });
  const gh = (O + '/outcome-factory');
  keepPosthog(db, { ticket: 'A-1', run: 'r', repo: gh, posthog: { ...reading(gh), to: new Date(T0 - 7 * 86_400_000).toISOString() }, now: new Date(T0).toISOString() });
  assert.deepEqual(owed(db, { engine: repoInfo.engine }).map(o => o.key), ['engine']);
});

test('with a board that holds the Mac app under its current name and no record, one audit of it is filed', async () => {
  const db = open(':memory:', { now: () => T0 }), t = tracker();
  const info = { app: { github: COUNTED_FOR_OWNER[1] } };
  assert.deepEqual(owed(db, info).map(o => o.key), ['app']);
  assert.equal((await fileAudits({ db, tracker: t, repoInfo: info })).length, 1);
  assert.deepEqual(t.calls.map(c => c.title), [titleOf('app')]);
});

test('faults --reports --list names a counted repository the board does not hold', async () => {
  const { reportsLines } = await import('../src/posthog-record.mjs');
  const db = open(':memory:', { now: () => T0 });
  const lines = reportsLines(db, T0, { engine: repoInfo.engine, old: { github: (O + "/outcome-factory-mac") } });
  assert.ok(lines.includes('board: no repository of the board matches ' + COUNTED_FOR_OWNER[1]));
  assert.ok(!lines.some(l => l.includes('matches ' + O + '/outcome-factory\n')));
  assert.equal(lines[0], '2', 'the number is unchanged');
});

test('the audit body names one part, the read of PostHog, and no screen part', async () => {
  const db = open(':memory:', { now: () => T0 }), t = tracker();
  await fileAudits({ db, tracker: t, repoInfo });
  assert.match(t.calls[0].body, /one part: the read of PostHog/);
  assert.doesNotMatch(t.calls[0].body, /main view|product look/i);
});

test('an audit that closed today with no record is followed by a new one under a new key, not by its own closed ticket', async () => {
  const db = open(':memory:', { now: () => T0 }), keys = [];
  const t = { name: 'local', create: async a => { keys.push(a.key); return { id: `B-${keys.length}`, source: 'local', title: a.title }; } };
  const info = { engine: repoInfo.engine };
  const [first] = await fileAudits({ db, tracker: t, repoInfo: info });
  db.upsertTicket({ title: titleOf('engine'), blockers: [], job: 'audit', id: first, source: 'local', intent: 'closed' }, { by: 'engine' });
  assert.deepEqual(owed(db, info).map(o => o.key), ['engine'], 'a closed audit with no record leaves the repository owed');
  const [second] = await fileAudits({ db, tracker: t, repoInfo: info });
  assert.notEqual(second, first);
  assert.equal(new Set(keys).size, 2, 'the second filing carries its own key');
});

test('faults --reports --list names the open audit of a repository with no record and what holds it', () => {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'FIX-1', source: 'local', job: 'build', intent: 'open', title: 'Fix the fault' });
  db.upsertTicket({ id: 'AUD-1', source: 'local', job: 'audit', intent: 'open', title: titleOf('mac'), blockers: ['FIX-1'] });
  const lines = auditHolds(db, repoInfo);
  assert.equal(lines[0], `audit: ${O}/outcome-factory has no record and no open audit`);
  assert.match(lines[1], /^audit: .+ has no record; AUD-1 is \w+, held by FIX-1$/);
});

test('an open audit held by an unfinished blocker does not keep the repository from a new audit, and the new one holds the next pass off', async () => {
  const db = open(':memory:', { now: () => T0 }), t = tracker();
  const info = { mac: { github: COUNTED_FOR_OWNER[1] } };
  db.upsertTicket({ id: 'FIX-9', source: 'local', job: 'build', intent: 'open', title: 'Fix the fault that stopped the audit' });
  db.upsertTicket({ id: 'AUD-9', source: 'local', job: 'audit', intent: 'open', title: titleOf('mac'), blockers: ['FIX-9'] });
  assert.equal(reportsNow(db), 2, 'no record: the count reads 2 behind the held audit');
  assert.deepEqual(owed(db, info).map(o => o.key), ['mac'], 'the held audit reads nothing, so a new one is owed');
  assert.equal((await fileAudits({ db, tracker: t, repoInfo: info })).length, 1);
  assert.deepEqual(owed(db, info), [], 'the new audit has no blocker and holds the next pass off');
  db.upsertTicket({ id: 'FIX-9', source: 'local', job: 'build', intent: 'closed', title: 'Fix the fault that stopped the audit' });
  assert.deepEqual(owed(db, info), [], 'a blocker done makes the old audit runnable, and the new one is still open');
});
