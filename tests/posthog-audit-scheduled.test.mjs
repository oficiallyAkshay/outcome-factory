// A counted repository with no PostHog record gets an audit filed on the engine's own clock, and that audit's done result stores the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { fileAudits, owed, titleOf } from '../src/posthog-audit.mjs';
import { keepPosthog, reportsNow, recordsOfRepo } from '../src/posthog-record.mjs';

const repoInfo = { engine: { github: 'oficiallyAkshay/outcome-factory' }, mac: { github: 'oficiallyAkshay/outcome-factory-mac' }, other: { github: 'acme/other' } };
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
  for (const [i, repo] of ['oficiallyAkshay/outcome-factory', 'oficiallyAkshay/outcome-factory-mac'].entries()) keepPosthog(db, { ticket: made[i], run: 'r1', repo, posthog: reading(repo), now: new Date(T0).toISOString() });
  assert.equal(recordsOfRepo(db, 'oficiallyAkshay/outcome-factory').length, 1);
  assert.equal(reportsNow(db), 0, 'both records stored: faults --reports reads 0');
});

test('a repository whose newest record nears the stale age is owed a new audit', () => {
  const db = open(':memory:', { now: () => T0 });
  const gh = 'oficiallyAkshay/outcome-factory';
  keepPosthog(db, { ticket: 'A-1', run: 'r', repo: gh, posthog: { ...reading(gh), to: new Date(T0 - 7 * 86_400_000).toISOString() }, now: new Date(T0).toISOString() });
  assert.deepEqual(owed(db, { engine: repoInfo.engine }).map(o => o.key), ['engine']);
});
