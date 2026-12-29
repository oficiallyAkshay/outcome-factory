// Every hold has a visible board signal (learning pass, 2026-12-19: the third silent hold found). A ticket the engine holds
// without running it reads why on the board (its `explain`), from the moment the hold starts until it ends. An outcome or
// ticket no work stream runs reads "Not running: no line", and a To Do ticket under such an outcome for more than a day is
// listed once in the status with the step that ties it to a line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createController } from '../src/controller.mjs';
import { open } from '../src/db.mjs';
import { explainer, holdReason, NO_LINE, NO_REPO, UNKNOWN_REPO, markNoLine, noLineStatus } from '../src/router.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { ask } from '../src/questions.mjs';

const DAY = 24 * 3600_000;
const clock = () => { let t = Date.parse('2026-12-10T12:00:00Z'); const f = () => ++t; f.jump = ms => (t += ms); return f; };
const STREAMS = layoutOf([{ id: 'oss', key: 'repo', values: ['r'], slots: 2 }, { id: 'rest', catchAll: true, slots: 1 }], 0, []);
const fresh = () => { const now = clock(); return { db: open(':memory:', { now }), now }; };
const goal = (db, id, o = {}) => db.upsertTicket({ id, source: 'test', job: 'review', title: `Goal ${id}`, repo: 'r', ...o });
const kid = (db, id, parent, o = {}) => db.upsertTicket({ id, source: 'test', job: 'build', title: `Work ${id}`, repo: 'r', parent, outcome: parent, ...o });
const BODY = 'Goal\n\n## Done when\n- It is watched';

// One case per hold code of holdReason: the state that makes it, and the ticket to explain.
const CASES = {
  stage: db => { goal(db, 'G'); kid(db, 'K', 'G'); return { ...db.ticket('K'), stage: 'waiting' }; },
  signed: db => { goal(db, 'G'); kid(db, 'K', 'G', { signed: true }); return db.ticket('K'); },
  intent: db => { goal(db, 'G'); kid(db, 'K', 'G', { intent: 'held' }); return db.ticket('K'); },
  gate: db => { goal(db, 'G'); kid(db, 'K', 'G', { kind: 'gate' }); return db.ticket('K'); },
  nojob: db => { goal(db, 'G'); db.upsertTicket({ id: 'K', source: 'test', title: 'Work K', repo: 'r', parent: 'G', outcome: 'G' }); return db.ticket('K'); },
  unknownrepo: db => { goal(db, 'G'); db.upsertTicket({ id: 'K', source: 'test', title: 'Work K', repo: 'ghost', parent: 'G', outcome: 'G' }); db.addEntry({ ticket: 'K', kind: 'note', key: UNKNOWN_REPO('K', 'ghost'), body: { text: 'held: repo:ghost is no repository' } }); return db.ticket('K'); },
  tworepos: db => { goal(db, 'G'); db.upsertTicket({ id: 'K', source: 'test', title: 'Work K', parent: 'G', outcome: 'G', labels: ['repo:a', 'repo:b'] }); return db.ticket('K'); },
  norepo: db => { goal(db, 'G'); db.upsertTicket({ id: 'K', source: 'test', job: 'build', title: 'Work K', parent: 'G', outcome: 'G' }); db.addEntry({ ticket: 'K', kind: 'note', key: NO_REPO('K'), body: { text: 'no repo' } }); return db.ticket('K'); },
  blocked: db => { goal(db, 'G'); kid(db, 'B', 'G'); kid(db, 'K', 'G', { blockers: ['B'] }); return db.ticket('K'); },
  appchange: db => { const b = '```browser\n{"apps":["shop"],"changes":[{"app":"shop","method":"POST","path":"/x"}]}\n```'; goal(db, 'G'); kid(db, 'B', 'G', { body: b }); kid(db, 'K', 'G', { body: b }); db.startRun({ id: 'B#1', ticket: 'B', job: 'build' }); return db.ticket('K'); }, // another open run holds changes for the same app
  kids: db => { goal(db, 'G'); kid(db, 'K', 'G'); return db.ticket('G'); },
  billing: db => { goal(db, 'G'); kid(db, 'K', 'G'); db.addEntry({ ticket: 'G', kind: 'finding', key: 'billing:r:1', body: { repo: 'r', round: 1, error: 'billing' } }); return db.ticket('K'); },
  unchanged: db => { goal(db, 'G'); kid(db, 'K', 'G'); db.startRun({ id: 'K#1', ticket: 'K', job: 'build' }); db.moveRun('K#1', ['running'], 'cancelling', { reason: 'withdrawn', by: 'waits' }); db.moveRun('K#1', ['cancelling'], 'cancelled'); db.noteEnd('K#1'); return db.ticket('K'); }, // run ended by a wait, nothing changed since
  tracker: db => { goal(db, 'G'); kid(db, 'K', 'G'); db.setTracker('linear'); return db.ticket('K'); }, // not in the connected tracker: src/off-tracker.mjs files it
  question: db => { goal(db, 'G'); kid(db, 'K', 'G'); ask(db, 'K', { need: { kind: 'ticket' }, suggestion: 'yes', evidence: 'a test', text: 'which?' }); return { ...db.ticket('K'), stage: 'ready' }; }, // as a run sent back reads it
  watch: db => {
    goal(db, 'G', { body: BODY }); kid(db, 'K', 'G', { line: 1, intent: 'closed' });
    db.judgeLines('G', null, [{ line: 1, state: 'wait', next: db.now() + DAY }]);
    db.watchLines('G', [1], { due: db.now() + 30 * DAY });
    return db.ticket('G');
  },
  unfiled: db => { goal(db, 'G', { body: BODY }); return db.ticket('G'); }, // a line no session ticket serves: the session files it
};

test('hold-signals: every hold reason of the router shows on the board while it holds', () => {
  const src = readFileSync(new URL('../src/router.mjs', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('export function holdReason'), src.indexOf('const openKid'));
  const codes = [...new Set([...body.matchAll(/code: '(\w+)'/g)].map(m => m[1]))].sort();
  assert.ok(codes.length >= 12, `holdReason names ${codes.length} codes`);
  assert.deepEqual(codes, Object.keys(CASES).sort(), 'a hold code with no case here has no proven board signal: add its case');
  for (const code of codes) {
    const { db } = fresh();
    const t = CASES[code](db);
    assert.equal(holdReason(db, t)?.code, code, `the ${code} case makes that hold`);
    const why = explainer(db, STREAMS)(t);
    assert.ok(typeof why === 'string' && why.trim(), `${code}: the board shows a reason`);
    assert.doesNotMatch(why, /^(starts next|running now|done)|\d+(st|nd|rd|th) in /, `${code}: the board must not read as moving: ${why}`);
  }
});

test('hold-signals: an outcome no line runs reads "Not running: no line", and so does its To Do ticket', () => {
  const { db } = fresh();
  goal(db, 'OSS-2187', { repo: 'elsewhere' }); kid(db, 'OSS-2188', 'OSS-2187', { repo: 'elsewhere' });
  const why = explainer(db, STREAMS);
  assert.match(why(db.ticket('OSS-2187')), new RegExp(`^${NO_LINE}`), 'the outcome with an open child is not shown as moving');
  assert.match(why(db.ticket('OSS-2188')), new RegExp(`^${NO_LINE}`));
  // Without a catch-all, an outcome no stream names has no lane at all: the same signal.
  const noCatch = layoutOf([{ id: 'oss', key: 'repo', values: ['r'], slots: 2 }], 0, []);
  assert.match(explainer(db, noCatch)(db.ticket('OSS-2188')), new RegExp(`^${NO_LINE}`));
  // Tied to a line, it moves: the signal clears.
  db.upsertTicket({ id: 'OSS-2187', source: 'test', labels: ['stream:oss'] });
  assert.doesNotMatch(explainer(db, STREAMS)(db.ticket('OSS-2188')), new RegExp(NO_LINE));
});

test('hold-signals: a To Do ticket under an untied outcome for more than a day is listed once in the status, with the step to tie it', () => {
  const { db, now } = fresh();
  goal(db, 'OSS-2187', { repo: 'elsewhere' }); kid(db, 'OSS-2188', 'OSS-2187', { repo: 'elsewhere' }); kid(db, 'OSS-2189', 'OSS-2187', { repo: 'elsewhere' });
  goal(db, 'OK-1'); kid(db, 'OK-2', 'OK-1');
  markNoLine(db, STREAMS);
  assert.deepEqual(noLineStatus(db, STREAMS), [], 'not before a day');
  now.jump(DAY + 1);
  markNoLine(db, STREAMS);
  const lines = noLineStatus(db, STREAMS);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.equal(lines.filter(l => l.includes('OSS-2188')).length, 1, 'each ticket once');
  assert.match(lines[0], /OSS-2188 waits in To Do 1 d under OSS-2187.*stream:oss/);
  assert.ok(!lines.some(l => /OK-2|OSS-2187 waits/.test(l)), 'a placed ticket and the outcome head are not listed');
  // The hold ends when the outcome is tied to a line: its record is cleared, and a later hold counts from its own start.
  db.upsertTicket({ id: 'OSS-2187', source: 'test', labels: ['stream:oss'] });
  markNoLine(db, STREAMS);
  assert.deepEqual(noLineStatus(db, STREAMS), []);
  assert.deepEqual(db.kvKeys('noline:'), []);
});

test('hold-signals: the tick marks the no-line hold, and the status command prints it a day later', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-noline-'));
  try {
    const lanes = [{ id: 'oss', key: 'repo', values: ['r'], slots: 1, mode: 'live' }, { id: 'rest', catchAll: true, slots: 1, mode: 'live' }];
    const { now } = fresh();
    const db = open(join(dir, 'work.db'), { now });
    goal(db, 'OSS-2187', { repo: 'elsewhere' }); kid(db, 'OSS-2188', 'OSS-2187', { repo: 'elsewhere' });
    const c = createController(db, { lanes, slots: 2, runbooks: {}, adapters: {} });
    await c.tick(); await c.settle();
    assert.ok(db.kv('noline:OSS-2188'), 'the tick wrote when the hold started');
    db.kv('noline:OSS-2188', Date.now() - 6 * DAY); // the status reads the real clock: the hold began six days ago
    db.close();
    writeFileSync(join(dir, 'outcome-factory.json'), JSON.stringify({ lanes, port: 47313, db: 'work.db' }));
    const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'of.mjs');
    const out = spawnSync(process.execPath, ['--no-warnings', bin, 'status', '--config', join(dir, 'outcome-factory.json')], { encoding: 'utf8', env: { ...process.env, OF_HOME: dir } }).stdout;
    assert.match(out, /^no line: OSS-2188 waits in To Do 6 d under OSS-2187, which no work stream runs\. To tie it to a line, on OSS-2187 add one of the labels stream:oss$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
