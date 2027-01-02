// The PostHog record of an audit is kept whole on its ticket, and three counts of `faults` read it (src/posthog-record.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { auditPosthog } from '../src/end-checks.mjs';
import { owed, titleOf } from '../src/posthog-audit.mjs';
import { givenText, keepPosthog, reportsNow, reportsLines, reportsDetail, recordsAll, auditReads, rootTickets, stayedGone, FIRST_FROM, LATE, NO_READ } from '../src/posthog-record.mjs';
import { COUNTED_REPOS as COUNTED_FOR_OWNER } from '../src/posthog-record.mjs';
const O = COUNTED_FOR_OWNER[0].split('/')[0]; // the owner's name on GitHub

const ENGINE = (O + '/outcome-factory'), MAC = COUNTED_FOR_OWNER[1];
const day = n => new Date(Date.UTC(2026, 11, 23 + n, 16, 46)).toISOString();
const rec = (repo, a, b, more = {}) => ({ repo, from: day(a), to: day(b), complete: true, reports: 3, installs: 2, bad: 0, tickets: [], fixes: [], ...more });
let n = 0;
function board() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', title: 'Outcome' });
  const keep = (repo, a, b, more) => { const id = `A-${++n}`; db.upsertTicket({ id, source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Audit', repo: 'x' }); keepPosthog(db, { ticket: id, run: `${id}#1`, repo, posthog: rec(repo, a, b, more), now: day(b) }); return { id, run: `${id}#1` }; };
  // A ticket the audit filed: the filing receipt holds it under the plan key and the ticket key.
  const file = (at, key, id, { cancelled = false, done = false } = {}) => {
    db.upsertTicket({ id, source: 's', job: 'build', intent: cancelled ? 'cancelled' : done ? 'closed' : 'open', parent: 'O', title: `Fix ${id}` });
    db.addEntry({ ticket: 'O', kind: 'made', key: `filing:${at.id}:${at.run}:plan1:${key}`, body: { id } });
  };
  const fix = id => db.addEntry({ ticket: 'O', kind: 'made', key: `diagnose:${id}:r:s:c`, body: { id } });
  return { db, keep, file, fix };
}

test('the posthog object of a done audit is stored whole and read back unchanged; a wrong field sends the result back once', async () => {
  const { db } = board();
  db.upsertTicket({ id: 'AUD', source: 's', job: 'build', intent: 'open', title: 'Audit', repo: 'k' });
  const p = rec(ENGINE, 0, 1, { tickets: [{ key: 'a', faults: ['f1'], verdict: 'held' }], fixes: [{ ticket: 'F-1', faults: ['f1'], version: '1.2.3', ran: 2, returned: 0 }] });
  const ctx = out => { const sent = []; return { sent, c: { step: { kind: 'agent' }, out: { status: 'done', ...out }, runbook: { id: 'audit' }, db, ticket: { id: 'AUD' }, adapters: {}, outputs: {}, run: 'AUD#1', at: 1, refuse: (k, t) => { sent.push(t); return true; } } }; };
  const ok = ctx({ posthog: p });
  assert.deepEqual(await auditPosthog(ok.c), { go: true });
  assert.deepEqual(db.entries('AUD', 'posthog').map(e => e.body), [p]);
  assert.equal(db.entries('AUD', 'posthog')[0].key, 'posthog:AUD:AUD#1');
  const { posthog: _x, ...rest } = p;
  for (const bad of [{ ...p, installs: undefined }, { ...p, from: 'soon' }, { ...p, tickets: [{ key: 'a', faults: ['f'] }] }, { ...p, fixes: [{ ticket: 'F', faults: [], version: '1', ran: '2', returned: 0 }] }]) {
    const t = ctx({ posthog: bad }), r = await auditPosthog(t.c);
    assert.ok(r.back, JSON.stringify(bad).slice(0, 40));
    assert.match(r.back.text, /"posthog" object has a fault/);
  }
});

test('--audit-reads: the lower in-row count of two repositories, 0 after a bad read, 0 with no record', () => {
  const { db, keep } = board();
  assert.equal(auditReads(db), 0, 'no record at all reads 0, never an error');
  keep(ENGINE, 0, 1); keep(ENGINE, 1, 2); keep(ENGINE, 2, 3);
  assert.equal(auditReads(db), 0, 'the Mac app has no record');
  keep(MAC, 0, 2); keep(MAC, 2, 3);
  assert.equal(auditReads(db), 2, 'the lower of 3 and 2');
  keep('other/repo', 0, 1);
  assert.equal(auditReads(db), 2, 'another repository is not counted');
  keep(MAC, 3, 4, { complete: false, gap: 'one query was cut at its row limit' });
  assert.equal(auditReads(db), 0, 'a partial read');
  keep(MAC, 3, 5); keep(MAC, 5, 6);
  assert.equal(auditReads(db), 2, 'the newest two in a row after the partial one');
  const late = keep(MAC, 7, 8);
  assert.equal(db.entries(late.id, 'posthog')[0].body.complete, false, 'a read that started after the PostHog from it was given');
  assert.equal(auditReads(db), 0);
  db.addEntry({ ticket: late.id, kind: 'posthog', key: `posthog:${late.id}:x`, body: rec(MAC, 8, 9) });
  assert.equal(auditReads(db), 1, 'the row is the one complete record after the late one');
  db.addEntry({ ticket: late.id, kind: 'posthog', key: `posthog:${late.id}:y`, body: rec(MAC, 10, 11) });
  assert.equal(auditReads(db), 0, 'a complete record whose from is later than the to of the record before it is not in the row');
});

test('a read that started late, or an audit that gave no read, is stored with complete false', () => {
  const { db, keep } = board();
  const late = keep(MAC, 2, 3); // the Mac app has no record: PostHog from is the watcher's last look, day 0
  assert.equal(db.entries(late.id, 'posthog')[0].body.complete, false);
  assert.equal(db.entries(late.id, 'posthog')[0].body.gap, LATE);
  const first = keep(ENGINE, 0, 1);
  assert.equal(db.entries(first.id, 'posthog')[0].body.complete, true);
  db.upsertTicket({ id: 'N-1', source: 's', job: 'build', intent: 'open', parent: 'O', title: 'Audit' });
  const none = keepPosthog(db, { ticket: 'N-1', run: 'N-1#1', repo: ENGINE, posthog: undefined, now: day(5) });
  assert.equal(none.complete, false); assert.equal(none.gap, NO_READ);
  assert.equal(keepPosthog(db, { ticket: 'N-1', run: 'N-1#2', repo: 'other/new', posthog: undefined, now: day(5) }), null, 'no earlier record: nothing is stored');
  assert.equal(auditReads(db), 0);
});

test('the instruction to an audit holds PostHog from and a row for each done fault ticket, for a repository with records or on the list', () => {
  const { db, keep, file, fix } = board();
  assert.equal(givenText(db, 'other/new'), '', 'neither on the list nor with a record');
  assert.equal(givenText(db, ENGINE), `PostHog from: ${FIRST_FROM}\n`);
  assert.equal(givenText(db, MAC), `PostHog from: ${FIRST_FROM}\n`);
  const a = keep(ENGINE, 0, 1, { tickets: [{ key: 'a', faults: ['fp1'], verdict: 'held' }, { key: 'b', faults: ['fp2'], verdict: 'held' }] });
  file(a, 'a', 'F-1', { done: true }); fix('F-1');
  file(a, 'b', 'F-2'); fix('F-2');
  const text = givenText(db, ENGINE);
  assert.match(text, new RegExp(`^PostHog from: ${day(1)}\\n`));
  assert.equal(text.split('\n').filter(l => l.startsWith('- ')).length, 1, 'only the done fault ticket');
  assert.match(text, /- F-1 /);
  keep('other/new', 0, 1);
  assert.match(givenText(db, 'other/new'), /^PostHog from: /, 'a repository with a record is given one');
  assert.equal(givenText(db, MAC).includes('F-1'), false);
});

test('--root-tickets counts the held tickets the board holds, leaves out a cancelled one and prints the lower repository', () => {
  const { db, keep, file } = board();
  const e = keep(ENGINE, 0, 1, { tickets: [{ key: 'a', faults: [], verdict: 'held' }, { key: 'b', faults: [], verdict: 'held' }, { key: 'c', faults: [], verdict: 'held' }, { key: 'd', faults: [], verdict: 'fell' }, { key: 'gone', faults: [], verdict: 'held' }] });
  file(e, 'a', 'R-1'); file(e, 'b', 'R-2'); file(e, 'c', 'R-3', { cancelled: true }); file(e, 'd', 'R-4');
  assert.equal(rootTickets(db), 0, 'the Mac app has no record');
  const m = keep(MAC, 0, 1, { tickets: [{ key: 'a', faults: [], verdict: 'held' }] });
  file(m, 'a', 'R-5');
  assert.equal(rootTickets(db), 1, 'the engine has 2, the Mac app 1; the cancelled, the fallen and the unknown ticket are left out');
});

test('--stayed-gone counts a fix once, is 0 after a returned fault and ignores a fix nobody ran', () => {
  const { db, keep } = board();
  const f = (ticket, ran, returned) => ({ ticket, faults: ['x'], version: '1.0.0', ran, returned });
  keep(ENGINE, 0, 1, { fixes: [f('F-1', 0, 0), f('F-2', 3, 0)] });
  keep(ENGINE, 1, 2, { fixes: [f('F-1', 1, 0), f('F-2', 4, 0)] });
  assert.equal(stayedGone(db), 2, 'F-2 counts once; F-1 first ran in the second record; the 0 of its first record is no case');
  keep(ENGINE, 2, 3, { fixes: [f('F-3', 2, 1), f('F-1', 5, 9)] });
  assert.equal(stayedGone(db), 0, 'the newest case is a miss; F-1 keeps its first case');
  keep(ENGINE, 3, 4, { fixes: [f('F-4', 1, 0), f('F-5', 1, 0)] });
  assert.equal(stayedGone(db), 2, 'the newest good cases in a row');
  keep(ENGINE, 4, 5, { fixes: [f('F-6', 0, 0)], complete: false, gap: 'a query failed' });
  assert.equal(stayedGone(db), 2, 'a partial record and a fix nobody ran add no case');
  assert.equal(recordsAll(db).length, 5);
});

test('a first audit of a listed repository that gives no posthog object still leaves a record, so the count no longer reads "no record yet"', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'F-1', source: 's', job: 'build', intent: 'open', title: 'Audit' });
  assert.equal(reportsNow(db, Date.parse(day(5))), 2, 'both listed repositories lack a record');
  for (const [i, repo] of [ENGINE, MAC].entries()) {
    const kept = keepPosthog(db, { ticket: 'F-1', run: `F-1#${i}`, repo, posthog: undefined, now: day(5) });
    assert.equal(kept.gap, NO_READ);
  }
  assert.equal(reportsNow(db, Date.parse(day(5))), 0);
});

test('a done audit of each counted repository that gives no posthog object still keeps a record, found by the board key in the rules', async () => {
  const db = open(':memory:');
  const repoInfo = { engine: { github: ENGINE }, mac: { github: MAC } };
  assert.equal(reportsNow(db), 2, 'both counted repositories read as no record');
  for (const [key, github] of [['engine', ENGINE], ['mac', MAC]]) {
    db.upsertTicket({ id: `AUD-${key}`, source: 's', job: 'audit', intent: 'open', title: 'Audit', repo: key });
    const c = { step: { kind: 'agent' }, out: { status: 'done' }, runbook: { id: 'audit' }, db, ticket: { id: `AUD-${key}` }, adapters: {}, rules: { repoInfo }, outputs: {}, run: `AUD-${key}#1`, at: 1, refuse: () => false };
    assert.deepEqual(await auditPosthog(c), { go: true });
    const [kept] = recordsAll(db).filter(r => r.body.repo === github);
    assert.equal(kept.body.gap, NO_READ, `${github} keeps a record that says the audit gave no read`);
  }
  assert.equal(reportsNow(db), 0, 'faults --reports no longer reads no record yet');
});

test('a done audit keeps its record under the GitHub name of its ticket repository, whether the agent gave the board key, the GitHub name or no repo', async () => {
  const repoInfo = { 'outcome-factory-engine': { github: ENGINE }, 'outcome-factory-app': { github: MAC } };
  const cases = [['outcome-factory-engine', ENGINE], ['outcome-factory-app', MAC]];
  for (const how of ['key', 'github', 'none']) {
    const db = open(':memory:');
    for (const [key, github] of cases) {
      const id = `AUD-${how}-${key}`;
      db.upsertTicket({ id, source: 's', job: 'audit', intent: 'open', title: titleOf(key), repo: key });
      const given = { ...rec(github, 0, 1), repo: how === 'key' ? key : github };
      if (how === 'none') delete given.repo;
      const c = { step: { kind: 'agent' }, out: { status: 'done', posthog: given }, runbook: { id: 'audit' }, db, ticket: { id }, adapters: {}, rules: { repoInfo }, outputs: {}, run: `${id}#1`, at: 1, refuse: () => false };
      const res = await auditPosthog(c);
      if (how === 'none') { assert.notDeepEqual(res, { go: true }, 'a posthog object without a repo is sent back'); continue; }
      assert.deepEqual(res, { go: true });
      assert.equal(recordsAll(db).find(r => r.ticket === id).body.repo, github, `${key} given as ${how} is stored under the GitHub name`);
    }
    if (how !== 'none') {
      assert.equal(auditReads(db), 1, `auditReads reads the records given as ${how}`);
      assert.deepEqual(owed(db, repoInfo, Date.parse(day(2))), [], `nothing is owed after records given as ${how}`);
    }
  }
});

test('a posthog repo that names another repository than the ticket repository is sent back', async () => {
  const repoInfo = { 'outcome-factory-engine': { github: ENGINE }, 'outcome-factory-app': { github: MAC } };
  const db = open(':memory:');
  db.upsertTicket({ id: 'AUD-x', source: 's', job: 'audit', intent: 'open', title: 'Audit', repo: 'outcome-factory-engine' });
  const c = { step: { kind: 'agent' }, out: { status: 'done', posthog: rec(MAC, 0, 1) }, runbook: { id: 'audit' }, db, ticket: { id: 'AUD-x' }, adapters: {}, rules: { repoInfo }, outputs: {}, run: 'AUD-x#1', at: 1, refuse: () => true };
  const res = await auditPosthog(c);
  assert.ok(res.back, 'sent back');
  assert.match(res.back.text, /repo/);
  assert.equal(recordsAll(db).length, 0);
});

test('a PostHog audit that gives no posthog object goes back once; a second result with none keeps the no-read record', async () => {
  const repoInfo = { 'outcome-factory-engine': { github: ENGINE } };
  const db = open(':memory:');
  db.upsertTicket({ id: 'AUD-m', source: 's', job: 'audit', intent: 'open', title: titleOf('outcome-factory-engine'), repo: 'outcome-factory-engine' });
  const c = refuse => ({ step: { kind: 'agent' }, out: { status: 'done' }, runbook: { id: 'audit' }, db, ticket: { id: 'AUD-m' }, adapters: {}, rules: { repoInfo }, outputs: {}, run: 'AUD-m#1', at: 1, refuse });
  const first = await auditPosthog(c(() => true));
  assert.match(first.back.text, /no "posthog" object/);
  assert.equal(recordsAll(db).length, 0, 'nothing is kept while the audit is sent back');
  const second = await auditPosthog(c(() => false));
  assert.equal(typeof second.back.settle, 'function', 'a second result settles into the fallback');
  second.back.settle();
  assert.equal(recordsAll(db)[0].body.gap, NO_READ);
});

test('the 2 on the report check is the 2 counted repositories with no record: a held audit leaves both, a no-read record of each brings it to 0', () => {
  const db = open(':memory:');
  const info = { engine: { github: ENGINE }, app: { github: MAC } };
  // The first audit of the Mac app's repository waits on an unfinished fix ticket, so it runs no read and keeps no record.
  db.upsertTicket({ id: 'FIX-1', source: 's', job: 'build', intent: 'open', title: 'Fix the fault that stopped the audit', repo: 'app' });
  db.upsertTicket({ id: 'AUD-1', source: 's', job: 'audit', intent: 'open', title: titleOf('app'), repo: 'app', blockers: ['FIX-1'] });
  const now = Date.parse(day(5));
  assert.equal(reportsNow(db, now), 2, 'no record for either repository: 2, with no bad report among them');
  assert.deepEqual(reportsLines(db, now, info).slice(1), [`record: ${ENGINE} has no record yet`, `record: ${MAC} has no record yet`]);
  assert.deepEqual(owed(db, info, now).map(o => o.key).sort(), ['app', 'engine'], 'the held audit stands for no audit, so a new one is owed for each');
  // Each new audit ends with no read: its record is kept with complete false, and the count reads 0 with its gap named.
  for (const [i, repo] of [ENGINE, MAC].entries()) keepPosthog(db, { ticket: 'AUD-1', run: `AUD-1#${i}`, repo, posthog: undefined, now: day(5) });
  assert.equal(reportsNow(db, now), 0);
  assert.deepEqual(reportsLines(db, now, info), ['0']);
  assert.ok(reportsDetail(db, now)[0].startsWith('reports: 0 bad reports, 0 mixed groups, 0 silent senders'));
});
