// The done report job (src/report.mjs): an outcome that closes as met gets a full report with impact, a cancelled one a short
// report with none, a report in a bad shape is never saved, and one outcome's report can be written again by id.
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { loadConfig } from '../src/config.mjs';
import { REPORT_RUNBOOK, REPORT_JOB, wantReport, reportsMissing, rulings, fillFacts } from '../src/report.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';

const REVIEW = { id: 'review', steps: [
  { id: 'children', kind: 'code', run: 'outcome.children' },
  { id: 'review', kind: 'agent', index: '/review.md' },
  { id: 'apply', kind: 'code', run: 'outcome.apply' }] };
const BUILD = { id: 'build', steps: [{ id: 'make', kind: 'agent', index: '/build.md' }] };
const LANES = [{ id: 'l', catchAll: true, slots: 2 }];
const BODY = 'Ship it.\n\n## Done when\n- the package is out [package-out]';

const full = id => ({ outcome: id, kind: 'full', at: '2026-12-11T12:00:00Z', achieved: 'The package is out.', missed: [],
  changed: { pullRequests: [{ repo: 'example/pkg', number: 3, title: 'Publish the package' }] },
  lines: [{ line: 1, key: 'package-out', text: 'the package is out', state: 'met', evidence: 'pull request 3 merged' }],
  impact: [{ label: 'Downloads from npm', value: 12, unit: 'downloads', source: { kind: 'npm', ref: 'pkg' }, read: '2026-12-11T12:00:00Z' }] });
const short = id => ({ outcome: id, kind: 'short', at: '2026-12-11T12:00:00Z', why: 'The owner cancelled it.', done: ['The plan.'], left: ['The build.'] });

// reports: what the report agent answers, in turn (the last one repeats). A line's proof is its only judge (src/line-proof.mjs): the
// line's own proof check reads it met once its work is done, and the review that follows closes the outcome.
function world(reports, { review = 'met' } = {}) {
  const db = open(':memory:');
  const seen = [];
  let n = 0;
  const agent = { run: async ({ ticket, step, outputs }) => {
    if (step.id === 'make') return { status: 'done', result: 'built' };
    if (step.id === 'read') return { status: 'done', result: 'read', checkIns: outputs.due.proofs.map(p => ({ line: p.line, made: new Date(db.now()).toISOString(), value: true })) };
    if (step.id === 'report') {
      seen.push(outputs.data);
      const r = reports[Math.min(n++, reports.length - 1)];
      return { status: 'done', result: 'written', report: typeof r === 'function' ? r(ticket.id) : r };
    }
    return { status: 'done', result: 'met', verdict: review, lines: [{ line: 1, result: 'met', value: 'out', evidence: 'pull request 3' }] };
  } };
  const adapters = { agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD, report: REPORT_RUNBOOK, [PROOF_JOB]: structuredClone(PROOF_RUNBOOK) }, code, waits, adapters });
  return { db, c, seen, calls: () => n };
}
// The work under line 1, open: the engine builds it, and its done wakes the line's own proof (a ticket already done when the proof was
// written wakes it only after FIRST_AFTER, src/proof-schedule.mjs).
const building = db => db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
async function drive(c, db, until, max = 20) {
  for (let i = 0; i < max && !until(); i++) { await c.tick(); await c.settle(); }
  return until();
}

test('an outcome that closes as met gets a saved full report with at least one impact measure, and stays done', async () => {
  const { db, c, seen } = world([full]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
  assert.ok(await drive(c, db, () => db.report('G')), 'a report is saved');
  const r = db.report('G');
  assert.equal(r.kind, 'full');
  assert.ok(r.impact.length >= 1);
  assert.equal(r.impact[0].source.kind, 'npm');
  assert.equal(db.ticket('G').stage, 'done', 'the report run does not move the outcome');
  assert.equal(seen[0].kind, 'full');
  assert.equal(seen[0].outcome, 'G');
  assert.deepEqual(seen[0].children.map(k => k.id), ['C1']);
  assert.equal(seen[0].lines[0].state, 'met');
  assert.ok(seen[0].reviews.some(v => v.verdict === 'met'), 'the agent reads the review verdicts');
  // One report per close: more ticks start no second run.
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('G').filter(x => x.job === REPORT_JOB).length, 1);
});

test('the saved report\'s work block holds the six counts of the design, read from the board, never the agent\'s own counts', async () => {
  const fixes = [{ text: 'The engine reads the list once.' }, { text: 'A copy raises an alarm.' }];
  const { db, c } = world([id => ({ ...full(id), work: { tickets: 9, pullRequests: 9, runs: 9 }, fixes })]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
  db.upsertTicket({ id: 'C2', source: 's', parent: 'G', title: 'Drop the old page', job: 'build', intent: 'cancelled' });
  db.upsertTicket({ id: 'C3', source: 's', parent: 'G', title: 'Fix the readme', job: 'build', intent: 'open', line: 1 });
  db.addEntry({ ticket: 'G', kind: 'made', key: 'made:r1:0', body: { id: 'C1' } }); // the first review round files the start plan
  db.addEntry({ ticket: 'G', kind: 'made', key: 'made:r2:0', body: { id: 'C3' } }); // a later round files on the way
  db.upsertTicket({ id: 'N', source: 's', title: 'A new outcome', body: BODY, job: 'review', intent: 'held' });
  db.addEntry({ ticket: 'C1', kind: 'made', key: 'outcome:C1:outcome', body: { id: 'N' } }); // a new outcome a child filed
  assert.ok(await drive(c, db, () => db.report('G')), 'a report is saved');
  const reviews = db.runsOf('G').filter(r => r.job === 'review').length;
  assert.ok(reviews >= 1);
  assert.deepEqual(db.report('G').work, { ticketsDone: 2, filed: 1, fixes: 2, reviews, cancelled: 1, outcomesFiled: 1 });
});

test('an owner order on the outcome or a child ticket is a constraint of the saved report, with whether it held, and the API returns it', async () => {
  // The fake agent says each order it was given held (it runs after `seen` holds the data it was given).
  const held = id => ({ ...full(id), constraints: (seen.at(-1).orders ?? []).map(o => ({ text: o.text, result: `Held: ${o.ticket} kept to it.` })) });
  const { db, c, seen } = world([held]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
  db.addEntry({ ticket: 'G', kind: 'instruction', key: 'n:G:1', body: { text: 'Keep the old command working.', note: 'keep the old cmd pls' } });
  db.addEntry({ ticket: 'C1', kind: 'instruction', key: 'n:C1:2', body: { text: 'Add no new package.', note: 'no new deps' } });
  db.addEntry({ ticket: 'G', kind: 'instruction', key: 'redo:r:s:1', body: { text: 'An engine send-back, not an order.' } });
  assert.ok(await drive(c, db, () => db.report('G')), 'a report is saved');
  assert.deepEqual(seen.at(-1).orders.map(o => [o.ticket, o.text]), [['G', 'Keep the old command working.'], ['C1', 'Add no new package.']]);
  const want = [{ text: 'Keep the old command working.', result: 'Held: G kept to it.' }, { text: 'Add no new package.', result: 'Held: C1 kept to it.' }];
  assert.deepEqual(db.report('G').constraints, want);
  const srv = createApi(db, { impactReaders: { npm: async () => 12, github: async () => 1, runlog: async () => 1 } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const got = await (await fetch(`http://127.0.0.1:${srv.address().port}/api/reports/G`)).json();
    assert.deepEqual(got.constraints, want);
  } finally { srv.close(); }
});

test('an owner order, a line and a pull request the report leaves out are filled by the engine, with no send-back', async () => {
  const bare = id => { const r = full(id); delete r.changed; r.lines = []; return { ...r, lines: [{ line: 1, state: 'met', evidence: 'pull request 3 merged' }] }; };
  const { db, c } = world([bare]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
  db.addEntry({ ticket: 'G', kind: 'instruction', key: 'n:G:1', body: { text: 'Keep the old command working.', note: 'keep the old cmd pls' } });
  assert.ok(await drive(c, db, () => db.report('G')), 'a report is saved');
  assert.equal(db.entries('G', 'instruction').filter(e => e.key.startsWith('redo:')).length, 0, 'the agent is sent nothing back');
  assert.deepEqual(db.report('G').constraints, [{ text: 'Keep the old command working.', result: 'Not checked: the report did not say whether this held.' }]);
  assert.equal(db.report('G').lines[0].text, 'the package is out', 'the line text comes from the board');
});

test('fillFacts lists the pull requests of the child tickets when the report gives none, and keeps what it gives', () => {
  const want = { lines: [], children: [{ title: 'Child', repo: 'o/r', pulls: [{ number: 7, state: 'done', ended: '2026-12-11T12:00:00Z' }] }, { title: 'No repo', pulls: [{ number: 8 }] }] };
  const r = { kind: 'full', lines: [] };
  fillFacts(r, want);
  assert.deepEqual(r.changed.pullRequests, [{ repo: 'o/r', number: 7, title: 'Child', merged: '2026-12-11T12:00:00Z' }]);
  const own = { kind: 'full', lines: [], changed: { pullRequests: [{ repo: 'a/b', number: 1, title: 'Mine' }] } };
  fillFacts(own, want);
  assert.equal(own.changed.pullRequests[0].title, 'Mine');
});

const RULED = `${BODY}\n\n## Rulings\n\n* Reports are saved in the engine's database.\n* The Chat tab uses [the AI SDK](<https://example.com/x>) parts:\n  * not built from scratch.\n\n## Design\n\n* Not a ruling.`;

test('the rulings of the outcome\'s ticket text are its constraints, in plain words, with nested bullets joined', () => {
  assert.deepEqual(rulings(RULED), ["Reports are saved in the engine's database.", 'The Chat tab uses the AI SDK parts: not built from scratch.']);
  assert.deepEqual(rulings('## Rulings\n- Keep \\[it\\] **here**.\nSummary line.\n- Not a bullet of the section.'), ['Keep [it] here.']);
  assert.deepEqual(rulings(BODY), []);
});

test('a saved report that leaves out a constraint is asked for again once, and its new report lists each constraint with whether it held', async () => {
  // Live, 0 of 164 saved reports had constraints: each was written before the writer listed them (pull request 410).
  const held = id => ({ ...full(id), constraints: (seen.at(-1).orders ?? []).map(o => ({ text: o.text, result: 'Held.' })) });
  const { db, c, seen } = world([held]);
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: RULED, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'G', source: 's', intent: 'closed' });
  db.upsertTicket({ id: 'H', source: 's', title: 'No rulings', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'H', source: 's', intent: 'closed' });
  db.saveReport(full('G')); db.saveReport(full('H'));
  assert.deepEqual(reportsMissing(db).map(m => [m.id, m.invalid]), [['G', ["$.constraints: leaves out 2 of the outcome's constraints"]]]);
  assert.ok(await drive(c, db, () => db.report('G').constraints), 'the report is written again');
  assert.deepEqual(db.report('G').constraints.map(x => x.text), rulings(RULED));
  assert.equal(db.report('H').constraints, undefined, 'a report with nothing left out is not written again');
  assert.deepEqual(reportsMissing(db), []);
  db.saveReport(full('G')); // a later report that leaves them out again is not asked for again by itself
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('G').filter(x => x.job === REPORT_JOB).length, 1);
});

test('the saved report holds the building time of its runs, read from the board, and the release the agent found', async () => {
  const rel = [{ package: 'pkg', version: '0.1.0' }];
  const { db, c } = world([id => ({ ...full(id), buildingMs: 1, changed: { ...full(id).changed, releases: rel } })]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish [package-out]', job: 'build', intent: 'open', line: 1 });
  assert.ok(await drive(c, db, () => db.report('G')), 'a report is saved');
  const runs = ['G', 'C1'].flatMap(id => db.runsOf(id)).filter(r => r.job !== REPORT_JOB);
  assert.ok(runs.length >= 2 && runs.every(r => r.ended != null));
  const r = db.report('G');
  assert.equal(typeof r.buildingMs, 'number');
  assert.ok(r.buildingMs !== 1, 'the agent\'s own value is replaced by the board\'s');
  assert.ok(r.buildingMs <= Math.max(...runs.map(x => x.ended)) - Math.min(...runs.map(x => x.started)));
  assert.deepEqual(r.changed.releases, rel);
});

test('a cancelled outcome gets a saved short report with no impact', async () => {
  const { db, c, seen } = world([short]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'C1', source: 's', parent: 'G', title: 'Publish', job: 'build', intent: 'held' });
  await c.tick(); await c.settle();
  db.upsertTicket({ id: 'G', source: 's', intent: 'cancelled' });
  assert.ok(await drive(c, db, () => db.report('G')));
  const r = db.report('G');
  assert.equal(r.kind, 'short');
  assert.equal(r.impact, undefined);
  assert.equal(seen[0].kind, 'short');
  assert.equal(seen[0].stopped.cancelled, true);
  assert.equal(db.ticket('G').stage, 'stopped');
});

test('a report in a bad shape is sent back once, and the corrected one is saved', async () => {
  const bad = id => { const r = full(id); delete r.lines[0].evidence; return r; };
  const { db, c, calls } = world([bad, full]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  building(db);
  assert.ok(await drive(c, db, () => db.report('G')));
  assert.equal(calls(), 2);
  const back = db.entries('G', 'instruction').find(e => e.key.startsWith('redo:'));
  assert.match(back.body.text, /\$\.lines\[0\]\.evidence: missing/);
  assert.equal(db.alarms('G').length, 0);
});

test('a cancelled outcome whose report is sent back once still gets the corrected report saved', async () => {
  // Live, the report run of a cancelled outcome waited after the first refusal and the sweep of stopped tickets cancelled it.
  const bad = id => { const r = short(id); delete r.why; return r; };
  const { db, c, calls } = world([bad, short]);
  await c.tick();
  db.upsertTicket({ id: 'X', source: 's', title: 'Drop it', body: BODY, job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'X', source: 's', intent: 'cancelled' });
  assert.ok(await drive(c, db, () => db.report('X')), 'the corrected short report is saved');
  assert.equal(calls(), 2);
  assert.equal(db.runsOf('X').filter(x => x.job === REPORT_JOB && x.state === 'cancelled').length, 0);
});

test('a report that is bad twice raises an alarm and is never saved', async () => {
  for (const bad of [id => ({ ...full(id), impact: [] }), id => ({ ...full(id), kind: 'short' }), () => 'a report', id => { const r = full(id); r.impact[0].source = 'npm'; return r; }]) {
    const { db, c, calls } = world([bad]);
    await c.tick();
    db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
    building(db);
    assert.ok(await drive(c, db, () => db.runsOf('G').some(x => x.job === REPORT_JOB && x.state === 'done')));
    assert.equal(calls(), 2, 'one retry');
    assert.equal(db.report('G'), null, 'nothing saved');
    assert.equal(db.raw.prepare('SELECT count(*) n FROM reports').get().n, 0);
    assert.match(db.alarms('G').map(a => a.text).join(), /done report of G was refused twice/);
    assert.equal(db.ticket('G').stage, 'done');
  }
});

test('the report job runs again for one outcome id through the event, the API route and the command', async () => {
  const { db, c } = world([id => ({ ...full(id), achieved: 'First.' }), id => ({ ...full(id), achieved: 'Again.' })]);
  await c.tick();
  db.upsertTicket({ id: 'G', source: 's', title: 'Ship it', body: BODY, job: 'review', intent: 'open' });
  building(db);
  assert.ok(await drive(c, db, () => db.report('G')));
  assert.equal(db.report('G').achieved, 'First.');
  // The API refuses an open outcome and an unknown id, and queues a closed one.
  db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open', body: BODY });
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const call = async id => (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${id}/report`, { method: 'POST' })).status;
  try {
    assert.equal(await call('NONE'), 404);
    assert.equal(await call('O'), 409);
    assert.equal(await call('G'), 202);
  } finally { srv.close(); }
  assert.ok(await drive(c, db, () => db.report('G').achieved === 'Again.'));
  assert.equal(db.runsOf('G').filter(x => x.job === REPORT_JOB).length, 2);
});

test('outcome-factory report <id> queues the report of a closed outcome and refuses an open one, with no engine serving', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-report-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const db = open(join(dir, 'work.db'));
    db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'closed' });
    db.upsertTicket({ id: 'O', source: 's', job: 'review', intent: 'open' });
    db.close();
    const env = { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home') };
    const of = (...a) => execFileSync(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), ...a, '--config', config], { env, encoding: 'utf8', stdio: 'pipe' });
    assert.match(of('report', 'G'), /the report of G is queued/);
    assert.throws(() => of('report', 'O'), e => /O is ready: only a closed outcome gets a report/.test(e.stderr));
    const after = open(join(dir, 'work.db'));
    assert.deepEqual(after.pendingEvents().map(e => [e.type, e.ticket]), [['report', 'G']]);
    after.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the config carries the report job, with the config\'s index path and the engine\'s shipped runbook beside it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-report-cfg-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const step = loadConfig(config).runbooks[REPORT_JOB].steps.find(s => s.kind === 'agent');
    assert.equal(step.index, join(dir, 'index', 'report.md'));
    assert.ok(existsSync(join(import.meta.dirname, '..', 'template', 'index', 'report.md')), 'the shipped report runbook is committed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('report missing lists the closed outcomes with no report since a date in the named boards, and report backfill asks for each once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-backfill-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    let clock = new Date(2026, 10, 30, 12).getTime(); // Nov 30, before the cut
    const db = open(join(dir, 'work.db'), { now: () => clock });
    const close = (id, team, intent) => { db.upsertTicket({ id, source: 'linear', team, job: 'review', intent: 'open' }); db.upsertTicket({ id, source: 'linear', team, job: 'review', intent }); };
    close('OSS-1', 'OSS', 'closed'); // closed before Dec 1: out
    clock = new Date(2026, 11, 2, 9).getTime();
    close('OSS-2', 'OSS', 'closed');
    close('OSS-3', 'OSS', 'cancelled');
    close('OSS-4', 'OSS', 'closed');
    close('AST-1', 'AST', 'closed'); // another board: out
    db.upsertTicket({ id: 'OSS-5', source: 'linear', team: 'OSS', job: 'review', intent: 'open' }); // still open: out
    db.saveReport(full('OSS-4')); // has its report: out
    // The shape check stands in front of every save: a report missing a field is refused and nothing is stored.
    const noWhy = short('OSS-3'); delete noWhy.why;
    assert.throws(() => db.saveReport(noWhy), e => e.errors?.some(x => /why/.test(x.path ?? x)));
    assert.equal(db.report('OSS-3'), null);
    db.close();
    const env = { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home') };
    const of = (...a) => execFileSync(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), ...a, '--config', config], { env, encoding: 'utf8', stdio: 'pipe' });
    const list = JSON.parse(of('report', 'missing', '--since', '2026-12-01', '--team', 'OSS', '--json'));
    assert.deepEqual(list.missing.map(m => [m.id, m.kind, m.queued]), [['OSS-2', 'full', false], ['OSS-3', 'short', false]]);
    assert.match(of('report', 'backfill', '--since', '2026-12-01', '--team', 'OSS'), /2 outcomes closed since 2026-12-01 in OSS with no report; 2 asked for now/);
    // Safe to run again: the second run asks for nothing new, and the check shows both as queued.
    assert.match(of('report', 'backfill', '--since', '2026-12-01', '--team', 'OSS'), /; 0 asked for now/);
    assert.match(of('report', 'missing', '--since', '2026-12-01', '--team', 'OSS'), /OSS-2\tfull\tclosed\t\S+\tqueued\nOSS-3\tshort\tcancelled\t\S+\tqueued\n2 outcomes/);
    const after = open(join(dir, 'work.db'));
    assert.deepEqual(after.pendingEvents().map(e => [e.type, e.ticket]), [['report', 'OSS-2'], ['report', 'OSS-3']]);
    // Once both are saved, the check lists none, and a backfill writes no second row.
    after.saveReport(full('OSS-2')); after.saveReport(short('OSS-3'));
    after.close();
    assert.match(of('report', 'backfill', '--since', '2026-12-01', '--team', 'OSS'), /^0 outcomes closed since 2026-12-01 in OSS with no report; 0 asked for now/);
    const last = open(join(dir, 'work.db'));
    assert.equal(last.raw.prepare('SELECT count(*) n FROM reports').get().n, 3);
    assert.equal(last.pendingEvents().length, 2);
    last.close();
    assert.throws(() => of('report', 'missing', '--since', 'soon'), e => /--since soon: give a date/.test(e.stderr));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an outcome with no child tickets gets its report when it closes through its own build run, and when it is cancelled', async () => {
  // Live, an outcome built by its own build run (job build, no children) and two cancelled before any job got no report run.
  const { db, c, seen } = world([full, short]);
  await c.tick();
  db.upsertTicket({ id: 'S', source: 's', title: 'Ship it', body: BODY, job: 'build', intent: 'open' });
  assert.ok(await drive(c, db, () => db.ticket('S').stage === 'done'), 'the build run closes the outcome');
  assert.ok(await drive(c, db, () => db.report('S')), 'the outcome built by its own run gets a report');
  assert.equal(db.report('S').kind, 'full');
  assert.deepEqual(seen[0].children, []);
  db.upsertTicket({ id: 'X', source: 's', title: 'Drop it', body: BODY, intent: 'open' });
  db.upsertTicket({ id: 'X', source: 's', intent: 'cancelled' });
  assert.ok(await drive(c, db, () => db.report('X')), 'the cancelled outcome with no job gets a report');
  assert.equal(db.report('X').kind, 'short');
  db.upsertTicket({ id: 'K', source: 's', parent: 'S2', title: 'A child', job: 'build', intent: 'closed' });
  await c.tick(); await c.settle();
  assert.equal(db.runsOf('K').filter(x => x.job === REPORT_JOB).length, 0, 'a child ticket is no outcome and gets no report');
});

test('the done report of an audit ticket is saved with no question for the owner, whatever its result text says', async () => {
  // Live, the report run of a closed audit ticket (role audit-pick) broke 4 times at report/report with "the audit ended with no
  // question for the owner": the rule for the audit's own work was put to its done report. This replays that run record.
  const RESULT = 'Done report written: the design audit reported 5 findings, the owner picked all 5, and two merged pull requests fixed them';
  for (const role of ['audit-pick', 'owner-review']) {
    const db = open(':memory:');
    const adapters = { agent: { run: async ({ ticket }) => ({ status: 'done', result: RESULT, report: full(ticket.id) }) }, tracker: { roles: async () => [role] } };
    const { code, waits } = builtins(adapters);
    const c = createController(db, { lanes: LANES, slots: 2, runbooks: { review: REVIEW, build: BUILD, report: REPORT_RUNBOOK }, code, waits, adapters });
    await c.tick();
    db.upsertTicket({ id: 'A', source: 's', title: 'Audit the design', body: BODY, job: 'build', intent: 'closed' });
    wantReport(db, 'A');
    assert.ok(await drive(c, db, () => db.report('A')), `${role}: the report is saved`);
    const runs = db.runsOf('A').filter(x => x.job === REPORT_JOB);
    assert.equal(runs.length, 1, `${role}: one report run`);
    assert.equal(runs[0].state, 'done', `${role}: the report run ends done`);
    assert.ok(db.runSteps(runs[0].id).every(s => s.state === 'done'), `${role}: no step of it broke`);
    assert.equal(db.openQuestion('A'), null, `${role}: nothing is asked`);
    assert.deepEqual(db.entries('A', 'note').filter(e => /^no-(question|findings):/.test(e.key)), [], `${role}: no note of a missing question`);
  }
});

test('report missing lists a closed outcome with no child tickets, and leaves out a child ticket', () => {
  const db = open(':memory:');
  db.upsertTicket({ id: 'OSS-10', source: 'linear', team: 'OSS', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'OSS-10', source: 'linear', team: 'OSS', job: 'build', intent: 'closed' });
  db.upsertTicket({ id: 'OSS-11', source: 'linear', team: 'OSS', intent: 'open' });
  db.upsertTicket({ id: 'OSS-11', source: 'linear', team: 'OSS', intent: 'cancelled' });
  db.upsertTicket({ id: 'OSS-12', source: 'linear', team: 'OSS', parent: 'OSS-10', job: 'build', intent: 'open' });
  db.upsertTicket({ id: 'OSS-12', source: 'linear', team: 'OSS', parent: 'OSS-10', job: 'build', intent: 'closed' });
  assert.deepEqual(reportsMissing(db).map(m => [m.id, m.kind]), [['OSS-10', 'full'], ['OSS-11', 'short']]);
});

test('report runs that wait on the owner do not stop the other reports', async () => {
  // Live, two report runs whose RESULT line did not parse waited on the owner and held both report places, so 79 more asked for by the backfill never began.
  const db = open(':memory:');
  const agent = { run: async ({ ticket }) => {
    if (ticket.id !== 'G3') throw new Error('RESULT line starts with { but is not valid JSON: {"status":"done"');
    return { status: 'done', result: 'written', report: full(ticket.id) };
  } };
  const adapters = { agent };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: LANES, slots: 6, runbooks: { review: REVIEW, build: BUILD, report: REPORT_RUNBOOK }, code, waits, adapters });
  await c.tick();
  for (const id of ['G1', 'G2']) db.upsertTicket({ id, source: 's', title: id, body: BODY, job: 'review', intent: 'closed' });
  for (const id of ['G1', 'G2']) wantReport(db, id);
  assert.ok(await drive(c, db, () => ['G1', 'G2'].every(id => db.runsOf(id).some(x => x.job === REPORT_JOB && x.state === 'waiting'))), 'both report runs wait on the owner');
  db.upsertTicket({ id: 'G3', source: 's', title: 'G3', body: BODY, job: 'review', intent: 'closed' });
  wantReport(db, 'G3');
  assert.ok(await drive(c, db, () => db.report('G3')), 'the third outcome still gets its report');
});

test('report missing lists a saved report that no longer fits the schema as invalid, and report backfill asks for it again', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-invalid-'));
  try {
    const config = join(dir, 'outcome-factory.json');
    writeFileSync(config, JSON.stringify({ db: 'work.db', lanes: [{ id: 'main', catchAll: true, slots: 1 }], adapters: { tracker: { kind: 'local' } } }));
    const db = open(join(dir, 'work.db'), { now: () => new Date(2026, 11, 2, 9).getTime() });
    for (const id of ['OSS-7', 'OSS-8']) { db.upsertTicket({ id, source: 'linear', team: 'OSS', job: 'review', intent: 'open' }); db.upsertTicket({ id, source: 'linear', team: 'OSS', job: 'review', intent: 'closed' }); }
    db.saveReport(full('OSS-8')); // fits the schema: out
    // A report saved before the strict sources: a free-text GitHub metric that no live reader supports.
    const old = full('OSS-7');
    old.impact = [{ label: 'Pull requests merged', value: 2, unit: 'pull requests', source: { kind: 'github', ref: 'example/pkg', metric: 'merged pull requests #93, #94' }, read: '2026-12-02T09:00:00Z' }];
    assert.throws(() => db.saveReport(old));
    db.raw.prepare('INSERT INTO reports (outcome,kind,at,body) VALUES (?,?,?,?)').run('OSS-7', 'full', old.at, JSON.stringify(old));
    db.close();
    const env = { ...process.env, HOME: join(dir, 'home'), OF_HOME: join(dir, 'home') };
    const of = (...a) => execFileSync(process.execPath, [fileURLToPath(new URL('../bin/of.mjs', import.meta.url)), ...a, '--config', config], { env, encoding: 'utf8', stdio: 'pipe' });
    const list = JSON.parse(of('report', 'missing', '--json'));
    assert.deepEqual(list.missing.map(m => [m.id, m.queued]), [['OSS-7', false]]);
    assert.match(list.missing[0].invalid.join('\n'), /metric/);
    assert.match(of('report', 'missing'), /^OSS-7\tfull\tclosed\t\S+\tinvalid\n1 outcome closed with no report or an invalid one \(1 invalid\)\n$/);
    assert.match(of('report', 'backfill'), /1 invalid\); 1 asked for now/);
    assert.match(of('report', 'backfill'), /; 0 asked for now/);
    const after = open(join(dir, 'work.db'));
    assert.deepEqual(after.pendingEvents().map(e => [e.type, e.ticket]), [['report', 'OSS-7']]);
    after.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the API marks each repository of a report private or not, from GitHub, matched by key, owner and slug, or slug', async () => {
  const db = open(':memory:');
  const repos = [{ name: 'acme/engine', what: 'The engine.' }, { name: 'site', what: 'The site.' }, { name: 'web-key', what: 'The app.' }, { name: 'elsewhere/other', what: 'Not ours.' }, { name: 'acme/down', what: 'GitHub does not answer.' }];
  db.saveReport({ ...full('G'), repos });
  const config = { engine: { path: '/r/e', github: 'acme/engine' }, site: { path: '/r/s', github: 'acme/site' }, 'web-key': { path: '/r/w', github: 'acme/web' }, down: { path: '/r/d', github: 'acme/down' } };
  const vis = { engine: 'private', site: 'public', 'web-key': 'private' }, asked = [];
  const githubFor = t => ({ visibility: async () => { asked.push(t.repo); if (t.repo === 'down') throw new Error('rate limited'); return vis[t.repo]; } });
  const srv = createApi(db, { repos: config, githubFor, impactReaders: { npm: async () => 1, github: async () => 1, runlog: async () => 1 } }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const get = async () => (await (await fetch(`http://127.0.0.1:${srv.address().port}/api/reports/G`)).json()).repos;
    assert.deepEqual(await get(), [{ ...repos[0], private: true }, { ...repos[1], private: false }, { ...repos[2], private: true }, repos[3], repos[4]]);
    await get();
    assert.deepEqual(asked.sort(), ['down', 'down', 'engine', 'site', 'web-key'], 'an answer is kept an hour; a repository GitHub did not answer for is asked again');
    assert.deepEqual(db.report('G').repos, repos, 'the saved report is left as written');
  } finally { srv.close(); }
});
