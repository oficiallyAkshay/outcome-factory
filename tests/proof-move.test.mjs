// The move of the live Proof rows to typed proofs (src/proof-move.mjs), on a store copy in the live shape: each old kind, a row that maps
// to no type, a row the two mappers disagree on going to the judge, kept check-ins, and a second run that changes nothing.
// Live shape (read from the engine's GET /api/tickets, 2026-12-20, counts only): 164 Proof rows on open outcomes, none typed, 63
// descriptions with proof text, 34 lines marked late; kinds Happen 65, Reach 18, Hold 71, Match 10; 83 rows with no window and 60 with
// 3 days; triggers Clock every 6 hours 58, every 5 minutes 22, every hour 14, and 59 Event rows, most of names the engine does not hear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { proofMoveStep, moveCounts, countLine, sameMapping, keepTarget, fallbackOf, oldTarget, oldTrigger, MOVE_KEY, MOVE_BY } from '../src/proof-move.mjs';
import { PROOF_ROW } from '../src/proof-write.mjs';
import { proofFaults } from '../src/proof-typed.mjs';
import { lineState, lateAt, readRow } from '../src/proof.mjs';
import { createController } from '../src/controller.mjs';
import { DONE_KEY } from '../src/proof-audit.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const T0 = Date.UTC(2026, 11, 20, 15);
const HOUR = 3_600_000;
const machines = ['dev Mac'];

const BODY = ['Make the engine steady.', '', '## Done when',
  '- The fix is merged [merged]', '      Proof: Happen >= 1 merge; the pull request web#12 is merged; Clock every 5 minutes',
  '- Fifteen PRs land [fifteen]', '      Proof: Reach >= 15 merged PRs; GitHub pull requests of web; Event pull-request-merged',
  '- Disk stays free [disk]', '      Proof: Hold >= 10 % free; 3 days; free space the df command reports on the dev Mac; Clock every 6 hours',
  '- The flag is on [flag]', '      Proof: Match = 1; 3 days; the flag in the config file on the dev Mac; Clock every 6 hours',
  '- Users like it [like]', '      Proof: Happen >= 1 note; the owner says so; Event owner-comment',
  '- The page reads well [page]', '      Proof: Happen >= 1 look; the page on the site; Clock every 1 hour',
  '- The code line [code]'].join('\n');

const P = {
  merged: { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'pull-request', repo: 'web', number: 12 }, readOn: 'anywhere' },
  fifteen: { target: { comparison: '>=', number: 15, unit: 'count' }, window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'github-query', repo: 'web', query: 'is:pr is:merged' }, readOn: 'anywhere' },
  disk: { target: { comparison: '>=', number: 10, unit: 'percent' }, window: { count: 3, unit: 'days', reason: 'free space must hold through a week of builds' }, trigger: { type: 'clock', every: 6, unit: 'hours' }, source: { type: 'command', command: 'df -h /', read: 'free percent' }, readOn: 'dev Mac' },
  flag: { target: 'yes', window: null, trigger: { type: 'event', event: 'pr-merged' }, source: { type: 'file', path: '~/app/config.json', read: 'the flag is on' }, readOn: 'dev Mac' },
  like: { target: 'yes', window: null, trigger: { type: 'event', event: 'ticket-done' }, source: { type: 'judged-text', text: 'the owner\'s comments', question: 'Does he like it?' }, readOn: 'anywhere' },
  page: { target: 'yes', window: null, trigger: { type: 'event', event: 'release-published' }, source: { type: 'web-page', url: 'https://example.com', read: 'reads well' }, readOn: 'anywhere' },
};
// The reviewer maps every row as the mapper does, except: "fifteen" with a looser target (it still agrees? no: the target differs, so it goes to
// the judge), and "page" from a different source. "like" is judged text in both, so it goes to the judge too.
const REVIEW = { ...P, fifteen: { ...P.fifteen, target: { comparison: '>=', number: 10, unit: 'count' } }, page: { ...P.page, source: { type: 'metric', provider: 'posthog', name: 'page reads' } } };
// The judge: "fifteen" loosened to 5 (never applied: the old target stays), "like" stays judged text, "page" needs no proof.
const JUDGE = {
  fifteen: { call: 'source', proof: { ...P.fifteen, target: { comparison: '>=', number: 5, unit: 'count' } }, reason: 'The merged pull requests are counted on GitHub.' },
  like: { call: 'judged-text', proof: P.like, reason: 'No source reads what the owner thinks.' },
  page: { call: 'no-proof', proof: null, reason: 'The merged page change shows it.' },
};
const KEYS = ['merged', 'fifteen', 'disk', 'flag', 'like', 'page', 'code'];

// A fake model: the map and review prompts get their tables, the judge its own; calls are recorded by role.
function agent({ fail = 0 } = {}) {
  const calls = [];
  return { calls, complete: async prompt => {
    const role = prompt.startsWith('You judge') ? 'judge' : prompt.startsWith('You map') ? 'review' : 'map';
    calls.push({ role, prompt });
    if (fail-- > 0) throw new Error('the model is busy');
    const lines = [...prompt.matchAll(/"line":(\d+)/g)].map(m => Number(m[1]));
    const table = role === 'judge' ? JUDGE : role === 'review' ? REVIEW : P;
    return JSON.stringify({ rows: lines.map(n => ({ line: n, ...(role === 'judge' ? JUDGE[KEYS[n - 1]] : { proof: table[KEYS[n - 1]] ?? null }) })) });
  } };
}

function store() {
  const db = open(':memory:', { now: () => T0 });
  db.upsertTicket({ id: 'P', source: 'local', job: 'review', intent: 'open', title: 'Steady engine', body: BODY });
  db.upsertTicket({ id: 'Q', source: 'local', job: 'review', intent: 'open', title: 'Done already', body: '## Done when\n- Kept typed [kept]' });
  // An open repair ticket the old late path filed under the outcome, and one already done.
  db.upsertTicket({ id: 'P-9', source: 'local', parent: 'P', job: 'build', intent: 'open', title: 'Find why no reading came' });
  db.upsertTicket({ id: 'P-8', source: 'local', parent: 'P', job: 'build', intent: 'closed', title: 'An old fix' });
  db.addEntry({ ticket: 'P', kind: 'made', key: 'proofheal:P:disk:1', body: { id: 'P-9' } });
  db.addEntry({ ticket: 'P', kind: 'made', key: 'prooffix:P:flag:1', body: { id: 'P-8' } });
  db.addCheckIns('P', 3, [{ value: 40, made: T0 - 2 * HOUR }, { value: 38, made: T0 - HOUR }]);
  db.markLine('P', 3, { state: 'late', count: 0, needed: 12, reason: 'no reading since', since: T0 - 3 * 24 * HOUR });
  db.markLine('P', 6, { state: 'late', count: 0, needed: 1, reason: 'no reading since', since: T0 - 3 * 24 * HOUR });
  return db;
}

test('each old kind moves to its typed form; a disagreement goes to the judge; a looser target is never applied', async () => {
  const db = store(), a = agent();
  assert.deepEqual(moveCounts(db), { untyped: 6, described: 1, late: 2 });
  const r = await proofMoveStep(db, { agent: a }, { machines });
  assert.equal(r.id, 'P');
  const ls = db.lines('P'), by = k => ls.find(l => l.key === k);
  // Happen (a 5-minute clock) and Hold (a window about time) agreed: as mapped.
  assert.deepEqual(by('merged').typed, P.merged, 'the 5-minute clock becomes the merge event');
  assert.deepEqual(by('disk').typed, P.disk, 'a claim about time keeps its window, with its reason');
  // Match = 1 for 3 days on a one-time fact: the window is gone, one check-in closes it.
  assert.deepEqual(by('flag').typed, P.flag);
  // Reach: the two differ, so the judge decides; his looser 5 is not applied, the old 15 stays.
  assert.deepEqual(by('fifteen').typed.target, { comparison: '>=', number: 15, unit: 'count' });
  assert.equal(by('fifteen').typed.source.type, 'github-query');
  // Judged text in both mappers: the judge keeps it; the line the judge says needs no proof has none.
  assert.equal(by('like').typed.source.type, 'judged-text');
  assert.equal(by('page').typed ?? null, null);
  assert.equal(by('page').proof ?? null, null);
  for (const l of ls.filter(x => x.typed)) {
    assert.deepEqual(proofFaults(l.typed, { machines }), [], l.key);
    assert.deepEqual(l.edits.map(e => [e.by, e.at]), [[MOVE_BY, T0]], 'the move is recorded on the line as an edit of its old row');
  }
  // The agents: one map and one review call that never sees the map answer, then one judge call for the three disputed rows.
  assert.deepEqual(a.calls.map(c => c.role).sort(), ['judge', 'map', 'review']);
  assert.doesNotMatch(a.calls.find(c => c.role === 'review').prompt, /"first"|is:pr is:merged|df -h/, 'the reviewer never sees the map answer');
  const judged = JSON.parse(a.calls.find(c => c.role === 'judge').prompt.match(/^Outcome: (.*)$/m)[1]).rows;
  assert.deepEqual(judged.map(x => x.line), [2, 5, 6]);
  assert.deepEqual(judged[0].second.target, { comparison: '>=', number: 10, unit: 'count' }, 'the judge sees both mappings');
  // The record: each row's old text, its typed form, and the judge's reason.
  const row = n => r.rows.find(x => x.line === n);
  assert.equal(row(1).how, 'agreed');
  assert.match(row(1).was, /^Happen >= 1 merge; .*Clock every 5 minutes$/);
  assert.equal(row(2).how, 'judged');
  assert.match(row(2).kept, /the old target is kept/);
  assert.equal(row(6).reason, 'The merged page change shows it.');
  assert.equal(row(6).proof, null);
});

test('the description loses its Proof rows, the late marks clear, the repair ticket closes, and the readings are kept', async () => {
  const db = store();
  await proofMoveStep(db, { agent: agent() }, { machines });
  const body = db.ticket('P').body;
  assert.doesNotMatch(body, PROOF_ROW);
  assert.match(body, /- The fix is merged \[merged\]\n- Fifteen PRs land/, 'only the Proof rows go; the lines stay');
  assert.ok(db.kv('send:body:P'), 'the new description is owed to the tracker');
  assert.deepEqual(db.lines('P').map(l => l.typed ? l.key : null).filter(Boolean), ['merged', 'fifteen', 'disk', 'flag', 'like'], 'the typed proofs stay when the text is read again');
  assert.deepEqual(db.lines('P').filter(l => l.mark?.state === 'late'), []);
  assert.deepEqual(db.checkIns('P', 3).map(x => x.value), [40, 38], 'no check-in is deleted');
  assert.equal(db.lines('P')[2].mark.from, T0, 'the count starts again from the move');
  assert.equal(db.ticket('P-9').intent, 'cancelled', 'the open repair ticket is closed');
  assert.match(db.entries('P-9', 'note')[0].body.text, /now a typed proof/);
  assert.equal(db.ticket('P-8').intent, 'closed', 'a repair ticket already closed is left alone');
  assert.deepEqual(moveCounts(db), { untyped: 0, described: 0, late: 0 });
  assert.equal(countLine(moveCounts(db)), 'proofs not typed 0, descriptions with proof text 0, lines marked late 0');
});

test('a second run changes nothing, and the report is kept once none is left', async () => {
  const db = store(), a = agent();
  await proofMoveStep(db, { agent: a }, { machines });
  const lines = JSON.stringify(db.lines('P')), body = db.ticket('P').body, calls = a.calls.length;
  assert.equal(await proofMoveStep(db, { agent: a }, { machines }), null);
  assert.equal(await proofMoveStep(db, { agent: a }, { machines }), null);
  assert.equal(a.calls.length, calls, 'no agent is asked again');
  assert.equal(JSON.stringify(db.lines('P')), lines);
  assert.equal(db.ticket('P').body, body);
  const report = db.kv(MOVE_KEY);
  assert.match(report, /^# Proof move\n\n1 outcome, 6 Proof rows: 3 agreed, 3 judged, 0 judged text with no agent mapping; 1 need no proof; 1 kept the old target\./);
  assert.match(report, /After the move: proofs not typed 0, descriptions with proof text 0, lines marked late 0\./);
  assert.match(report, /\| 6 \| `Proof: Happen >= 1 look; the page on the site; Clock every 1 hour` \| no proof \| judged \| The merged page change shows it\. \|/);
  assert.match(report, /1 repair tickets closed, 2 late marks cleared\./);
  assert.match(report, /Repair tickets closed: P-9\./);
});

test('a row no agent maps becomes judged text, after the agents fail 3 times', async () => {
  const db = store(), a = agent({ fail: 99 });
  for (let i = 0; i < 2; i++) await assert.rejects(proofMoveStep(db, { agent: a }, { machines }), /the model is busy/);
  assert.match(db.ticket('P').body, PROOF_ROW, 'a failed try changes nothing');
  const r = await proofMoveStep(db, { agent: a }, { machines });
  assert.match(r.failed, /the model is busy/);
  assert.ok(r.rows.every(x => x.how === 'fallback'));
  const ls = db.lines('P');
  assert.ok(ls.filter(l => l.key !== 'code').every(l => l.typed?.source.type === 'judged-text'));
  assert.deepEqual(ls[0].typed.target, 'yes');
  assert.deepEqual(ls[1].typed.target, { comparison: '>=', number: 15, unit: 'count' });
  assert.deepEqual(ls[2].typed.window, { count: 3, unit: 'days', reason: 'the old Proof row held it this long' });
  assert.deepEqual(ls[1].typed.trigger, { type: 'clock', every: 6, unit: 'hours' }, 'an event the engine does not hear is read every 6 hours');
  assert.deepEqual(moveCounts(db), { untyped: 0, described: 0, late: 0 });
});

test('the mapping rules: agreement, the old target, the fallback', () => {
  assert.ok(sameMapping(P.disk, { ...P.disk, source: { ...P.disk.source, read: 'other words' }, window: { ...P.disk.window, reason: 'x' } }), 'free text differs, the mapping agrees');
  assert.ok(!sameMapping(P.disk, { ...P.disk, window: null }));
  assert.ok(!sameMapping(P.merged, null));
  const reach = { proof: readRow('Reach >= 15 merged PRs; GitHub; Event pr-merged').proof };
  assert.equal(keepTarget(reach, { ...P.fifteen, target: { comparison: '>=', number: 20, unit: 'count' } }).kept, null, 'a tighter target stands');
  assert.match(keepTarget(reach, { ...P.fifteen, target: 'yes' }).kept, /changes kind or unit/);
  assert.equal(oldTarget(readRow('Happen >= 1 merge; x; Event pr-merged').proof), 'yes');
  assert.deepEqual(oldTarget(readRow('Hold >= 10 % free; 3 days; x on the dev Mac; Clock every 6 hours').proof), { comparison: '>=', number: 10, unit: 'percent' });
  assert.deepEqual(oldTrigger({ type: 'Event', event: 'proof-met:disk' }), { type: 'event', event: 'proof-met', line: 'disk' });
  assert.deepEqual(oldTrigger({ type: 'Clock', schedule: { every: 1, unit: 'day', at: '04:00', day: 'Monday' } }), { type: 'clock', at: '04:00', day: 'Monday' });
  const f = fallbackOf({ text: 'A line', proof: { reason: 'the kind "Keep" is not one of Hold' }, row: 'Keep = 1; x; y' });
  assert.deepEqual(proofFaults(f), [], 'a row that cannot be read still becomes a valid judged-text proof');
  assert.equal(f.source.text, 'Keep = 1; x; y');
});

test('a line whose work stream is paused is not late: a skipped check-in resets the late clock', () => {
  const spec = readRow('Hold >= 10 % free; 3 days; free space on the dev Mac; Clock every 6 hours').proof;
  assert.equal(lineState(spec, [], T0 + 7 * HOUR, { since: T0 }).state, 'late', 'with no check-in at all it is late');
  assert.equal(lineState(spec, [{ skipped: 'stream paused', value: null, made: T0 + 6 * HOUR }], T0 + 7 * HOUR, { since: T0 }).state, 'needs proof');
  assert.ok(lateAt(spec, [{ skipped: 'stream paused', value: null, made: T0 + 6 * HOUR }], { since: T0 }) > T0 + 12 * HOUR, 'the engine\'s timer counts from the skipped check-in');
});

test('the engine tick runs the move until none is left', async () => {
  const db = store(), a = agent();
  const c = createController(db, { lanes: [{ id: 'l', catchAll: true, slots: 0 }], slots: 0, adapters: { agent: a }, rules: { filing: { machines } } });
  for (let i = 0; i < 10 && db.kv(MOVE_KEY) === null; i++) { await c.tick(); await c.settle(); }
  assert.notEqual(db.kv(DONE_KEY), null, 'the proof audit ran first');
  assert.deepEqual(moveCounts(db), { untyped: 0, described: 0, late: 0 });
  assert.notEqual(db.kv(MOVE_KEY), null);
});

test('outcome-factory proof move prints the three counts, and --report the move report', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-proof-move-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const db = open(join(dir, 'work.db'));
    db.upsertTicket({ id: 'OLD', source: 's', job: 'review', intent: 'open', title: 'Old', body: '## Done when\n- Merged\n  Proof: Happen >= 1; merges on GitHub; Event pr-merged' });
    db.close();
    const env = { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home') };
    const run = (...a) => execFileSync(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), 'proof', 'move', '--config', config, ...a], { env, encoding: 'utf8', stdio: 'pipe' }).trim();
    assert.equal(run(), 'proofs not typed 1, descriptions with proof text 1, lines marked late 0');
    assert.equal(run('--report'), 'The move has not finished: no report yet.');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
