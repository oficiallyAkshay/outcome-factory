// A note on one ticket leaves what the engine read of every other ticket: their entries, the plan and the ticket list. Every read still
// equals a read from scratch (another connection that kept nothing) after each kind of write, from this connection and from another one,
// and after a write that is rolled back. One note made the engine read the whole board again: on a board of 6,100 tickets that was a
// third of a second for each of the 13 pages of a list, with every other answer waiting (2026-12-25).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { SCHEMAS } from '../src/schema.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { planBuilds, scheduled } from '../src/router.mjs';
import { typedProof } from './fixtures/proof.mjs';

const LANES = [{ id: 'main', catchAll: true, slots: 2 }];
const T = (id, o = {}) => ({ id, source: 't', title: id, job: 'build', ...o });

// A board on disk with a connection that reads (`db`) and one that writes beside it (`job`), on one stopped clock.
function board(run) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kept-over-')), file = join(dir, 'work.db'), real = Date.now;
    let t = Date.UTC(2026, 0, 5); Date.now = () => t;
    const opened = [], make = () => { const x = open(file, { now: () => t, log: () => {} }); opened.push(x); return x; };
    try {
      const db = make(), job = make();
      job.upsertTicket(T('G', { job: 'review', body: '## Done when\n\n- one\n- two' }));
      for (let k = 0; k < 6; k++) job.upsertTicket(T(`K-${k}`, { parent: 'G', outcome: 'G', line: 1 + (k % 2), rank: k, intent: k % 2 ? 'closed' : 'open' }));
      job.upsertTicket(T('W', { job: 'review', body: '## Done when\n\n- watched' }));
      job.raw.prepare("UPDATE lines SET state='wait', next=?, due=? WHERE outcome='W'").run(t + 864e5, t + 864e6);
      for (const id of ['A', 'B']) {
        job.upsertTicket(T(id));
        job.startRun({ id: `${id}#1`, ticket: id, job: 'build', lane: 'main', ttl: 6e7, owner: 'me', runbook: { id: 'build', steps: [{ id: 'w', kind: 'wait' }] } });
        job.moveRun(`${id}#1`, ['running'], 'cancelled', { reason: 'withdrawn', by: 'waits', stop: { reason: 'waits', on: [] } });
      }
      job.addEntry({ ticket: 'A', kind: 'question', round: 1, key: 'q:A:1', body: { text: 'Which?', choices: [{ label: 'x' }, { label: 'y' }] } });
      job.refreshStage('A');
      t += 1000;
      await run({ db, job, make, tick: ms => { t += ms; } });
    } finally { Date.now = real; for (const x of opened) try { x.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }
  };
}
const note = (d, ticket, key, body = { text: 'x' }, kind = 'note') => d.addEntry({ ticket, kind, key, body });
const IDS = ['G', 'K-0', 'K-1', 'W', 'A', 'B', 'B-2'];
const reads = d => JSON.stringify([IDS.map(id => [d.entries(id), d.entries(id, 'note'), d.entries(id, 'question'), d.openQuestion(id), d.checkIns(id, 1)]),
  d.openQuestionIds(), d.workQuestionIds(), ['n:', 'settled:', 'note', 'sample:', 'q:A'].map(p => d.keyed(p))]);

test('a note on one ticket keeps the entries of the others', board(({ db, job }) => {
  note(job, 'B', 'one'); note(job, 'A', 'two');
  const [b, a, q] = [db.shared.entries('B')[0], db.shared.entries('A', 'note')[0], db.shared.entries('A', 'question')[0]];
  note(job, 'A', 'three');
  assert.equal(db.shared.entries('B')[0], b, 'another ticket');
  assert.equal(db.shared.entries('A', 'question')[0], q, 'another kind of the same ticket');
  assert.notEqual(db.shared.entries('A', 'note')[0], a);
  assert.deepEqual(db.entries('A', 'note').map(e => e.key), ['two', 'three']);
  assert.throws(() => { b.body.text = 'mine'; }, TypeError);
  db.entries('B')[0].body.text = 'mine'; // a caller's own copy
  assert.equal(db.entries('B').at(-1).body.text, 'x');
}));

test('every read of the entries equals a read from scratch after each write, also one rolled back', board(({ db, job, make }) => {
  const same = what => {
    const scratch = make();
    try { const want = reads(scratch); assert.equal(reads(db), want, what); assert.equal(reads(db.shared), want, `${what} (shared)`); } finally { scratch.close(); }
  };
  const writes = {
    'an entry of another connection': () => note(job, 'A', 'e1'), 'its own entry': () => note(db, 'B', 'e2'),
    'an entry written over': () => job.patchEntry('e1', { text: 'y' }), 'an entry removed': () => job.raw.exec("DELETE FROM entries WHERE key='e1'"),
    'the newest entry removed and one added': () => { job.raw.exec("DELETE FROM entries WHERE key='e2'"); note(job, 'A', 'e3'); },
    'an entry moved to another ticket': () => { note(job, 'K-1', 'e4'); job.raw.exec("UPDATE entries SET ticket='K-0' WHERE key='e3'"); },
    'the wording of a question': () => job.setQuestionView('A', 1, { text: 'Which one?' }),
    'an answer': () => job.addEntry({ ticket: 'A', kind: 'answer', round: 1, key: 'a:A:1', body: { choice: 'x', text: '' } }),
    'a question': () => job.addEntry({ ticket: 'K-0', kind: 'question', round: 1, key: 'q:K', body: { text: 'And?', choices: [{ label: 'x' }] } }),
    'a closed question': () => note(job, 'K-0', 'settled:K-0:1'), 'a check-in': () => job.addCheckIns('G', 1, [{ line: 1, value: 1, source: 'x', made: 500 }]),
    'a new number': () => job.renumber('B', 'B-2'), 'many entries': () => { for (let i = 0; i < 2100; i++) note(job, 'K-1', `m${i}`); },
    'its own write rolled back': () => assert.throws(() => db.tx(() => { note(db, 'A', 'r1'); assert.equal(db.shared.entries('A', 'note').at(-1).key, 'r1'); throw new Error('undo'); }), /undo/),
    'an entry after it': () => note(job, 'A', 'r2'),
    'a part of a write rolled back': () => db.tx(() => { note(db, 'A', 's1'); try { db.tx(() => { note(db, 'B-2', 's2'); db.entries('B-2'); throw new Error('undo'); }); } catch {} note(db, 'K-0', 's3'); }),
    'a write of another connection rolled back': () => { job.raw.exec('BEGIN IMMEDIATE'); note(job, 'A', 'o1'); reads(db); job.raw.exec('ROLLBACK'); },
    'a plain statement of its own': () => db.raw.prepare("UPDATE entries SET body='{\"text\":\"raw\"}' WHERE key='s1'").run(),
  };
  same('start');
  for (const [what, write] of Object.entries(writes)) { write(); same(what); }
}));

// The view must not count a write as seen when the read of what it changed failed.
test('a read that fails leaves nothing kept from before it', board(({ db, job, make }) => {
  reads(db); reads(db.shared);
  note(job, 'B', 'before the fault');
  job.raw.exec('ALTER TABLE entries RENAME TO entries_gone');
  assert.throws(() => db.entries('B'), /entries/);
  job.raw.exec('ALTER TABLE entries_gone RENAME TO entries');
  const scratch = make();
  assert.equal(reads(db), reads(scratch));
  assert.equal(reads(db.shared), reads(scratch));
}));

const serve = async db => { const srv = createApi(db, { lanes: LANES, slots: 2 }).listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); return srv; };
const page = async (srv, q = '') => (await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets?limit=500${q}`)).text();
const stop = srv => { srv.closeAllConnections(); srv.close(); };

test('the list and the plan are kept over a note', board(async ({ db, job }) => {
  const srv = await serve(db), L = layoutOf(LANES, 2, []);
  try {
    const first = await page(srv);
    scheduled(db, L);
    let boards = 0; const tickets = db.tickets; db.tickets = (...a) => (boards++, tickets(...a));
    const plans = planBuilds.n;
    for (const kind of ['note', 'status', 'proof']) job.raw.prepare('INSERT INTO entries (key,ticket,kind,body,at) VALUES (?,?,?,?,?)').run(`over:${kind}`, 'K-0', kind, '{"text":"x"}', 1);
    assert.equal(await page(srv), first);
    assert.equal(boards, 0, 'the list read the board again');
    db.tickets = tickets;
    scheduled(db, L);
    assert.equal(planBuilds.n, plans, 'the plan was built again');
  } finally { stop(srv); }
}));

test('the list equals one read from scratch after each kind of entry and each other write', board(async ({ db, job, make, tick }) => {
  const srv = await serve(db);
  const same = async what => {
    const scratch = make(), other = await serve(scratch);
    try { for (const q of ['', '&short=1', '&offset=3']) assert.equal(await page(srv, q), await page(other, q), what); } finally { stop(other); scratch.close(); }
  };
  const row = async id => JSON.parse(await page(srv)).find(x => x.id === id);
  try {
    await same('start');
    // What each kind says when it is read: a kind with no body here gets a plain text.
    const BODY = { stage: { stage: 'done' }, stopped: { run: 'x', reason: 'order', on: [] }, made: { id: 'G' }, answer: { choice: 'x', text: '' }, instruction: { text: 'go', rewrites: true }, watchfix: { outcome: 'G' },
      question: { text: 'Which?', choices: [{ label: 'x' }] }, sample: { line: 1, value: 1, source: 'x', made: 500 } };
    const HEADS = ['x', 'n', 'stale', 'settled', 'look:W', 'fixof:G', 'billing', 'norepo:B', 'unknownrepo', 'outcome:K-0', 'sample:G:#1', 'stopped'];
    let n = 0;
    for (const kind of Object.keys(SCHEMAS.entry.$defs)) for (const id of ['B', 'K-1', 'W']) {
      job.raw.prepare('INSERT INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)').run(`x:${++n}`, id, kind, 1, JSON.stringify(BODY[kind] ?? { text: 'x' }), 2 + n);
      await same(`${kind} on ${id}`);
    }
    for (const head of HEADS) { job.raw.prepare('INSERT INTO entries (key,ticket,kind,body,at) VALUES (?,?,?,?,?)').run(`${head}:${++n}:1`, 'B', 'note', '{"text":"x","outcome":"G"}', 2 + n); await same(`a note ${head}`); }
    const writes = {
      line: () => job.markLine('G', 1, { state: 'waiting', reason: 'r', since: 1 }), ticket: () => job.upsertTicket(T('K-2', { title: 'new words' })), closed: () => job.upsertTicket(T('K-4', { intent: 'closed' })),
      run: () => job.startRun({ id: 'K-0#1', ticket: 'K-0', job: 'build', lane: 'main', ttl: 6e7, owner: 'me' }), step: () => job.setStep('K-0#1', 'build/w', 'waiting', { until: { kind: 'time', at: 9e12 } }),
      ended: () => job.moveRun('K-0#1', ['running', 'waiting'], 'cancelled', { reason: 'withdrawn', by: 'order' }), kv: () => job.kv('proofsched:x', '1'),
      undone: () => { try { db.tx(() => { note(db, 'B', 'n:u'); db.upsertTicket(T('K-2', { title: 'undone' })); db.tickets(); throw new Error('undo'); }); } catch {} }, after: () => note(job, 'B', 'n:v'),
    };
    for (const [what, write] of Object.entries(writes)) { tick(1000); write(); await same(what); }
  } finally { stop(srv); }
}));

test('a note a person wrote lets a withdrawn ticket start again, on the list too', board(async ({ db, job }) => {
  const srv = await serve(db), why = async () => JSON.parse(await page(srv)).find(x => x.id === 'B').explain;
  try {
    assert.match(await why(), /nothing changed since its last run ended/);
    note(job, 'B', 'an engine note');
    assert.match(await why(), /nothing changed since its last run ended/);
    note(job, 'B', 'n:B:1');
    assert.doesNotMatch(await why(), /nothing changed/);
  } finally { stop(srv); }
}));

// One entry of each part the list names, on a ticket it moves: the list built before it must not be the one answered after it. Each part
// has a row here, so a part taken off the list of what the ticket list reads (src/router.mjs PLACE_ENTRIES) fails.
test('each entry the list reads moves the list at once', board(async ({ db, job }) => {
  const Z = 'site', ended = (id, o = {}) => { job.startRun({ id: `${id}#1`, ticket: id, job: 'review', lane: 'main', ttl: 6e7, owner: 'me' }); job.moveRun(`${id}#1`, ['running'], 'done', o); };
  const raw = (key, ticket, kind, body, { round = null, at = db.now() } = {}) => job.raw.prepare('INSERT INTO entries (key,ticket,kind,round,body,at) VALUES (?,?,?,?,?,?)').run(key, ticket, kind, round, JSON.stringify(body), at);
  job.upsertTicket(T('U', { job: null, repo: Z })); job.upsertTicket(T('P', { repo: Z })); job.upsertTicket(T('N')); job.upsertTicket(T('Q'));
  // An outcome with one finished line and one open: its line review runs once a ticket of the line is done after the line was judged.
  const two = '## Done when\n\n- one\n- two';
  for (const id of ['R', 'S']) { job.upsertTicket(T(id, { job: 'review', body: two })); for (const n of [1, 2]) job.upsertTicket(T(`${id}-${n}`, { parent: id, outcome: id, line: n, ...(n === 1 && { intent: 'closed' }) })); }
  job.raw.exec(`UPDATE tickets SET stage='done' WHERE id IN ('R-1','S-1')`);
  job.raw.prepare("UPDATE lines SET state='met', at=? WHERE outcome='R' AND line=1").run(db.now() - 10);
  job.raw.prepare("UPDATE lines SET state='not met', at=? WHERE outcome='S'").run(db.now() + 1e9);
  ended('S'); job.raw.exec("UPDATE tickets SET stage='ready' WHERE id='S'");
  // A fix outcome of the watcher W.
  job.upsertTicket(T('F', { job: 'review', body: '## Done when\n\n- fixed' })); job.upsertTicket(T('F-1', { parent: 'F', outcome: 'F', line: 1 })); job.raw.exec(`UPDATE tickets SET stage='done', intent='closed' WHERE id='F-1'`);
  // A watched outcome whose next look is due.
  job.upsertTicket(T('L', { job: 'review', body: '## Done when\n\n- watched' })); job.raw.prepare("UPDATE lines SET state='wait', next=?, due=? WHERE outcome='L'").run(db.now() - 5, db.now() + 864e6);
  job.upsertTicket(T('L-1', { parent: 'L', outcome: 'L', line: 1 })); job.raw.exec(`UPDATE tickets SET stage='done', intent='closed' WHERE id='L-1'`);
  job.setTypedProof('G', 2, typedProof({ trigger: { type: 'clock', every: 60, unit: 'minutes' }, target: { comparison: '>=', number: 50, unit: 'count' } }));
  const srv = await serve(db), moved = {};
  try {
    let was = await page(srv);
    const step = async (part, write) => { write(); const now = await page(srv); moved[part] = now !== was; was = now; };
    await step('entries:question', () => raw('q:Q', 'Q', 'question', { text: 'Which?', choices: [{ label: 'x' }] }, { round: 1 }));
    await step('entries#settled', () => raw('settled:Q:1', 'Q', 'note', { text: 'x' }, { round: 1 }));
    await step('entries:answer', () => raw('a:A:1', 'A', 'answer', { choice: 'x', text: '' }, { round: 1 }));
    await step('entries#unknownrepo', () => raw(`unknownrepo:U:${Z}:`, 'U', 'note', { text: 'no such repository' }));
    await step('entries#billing', () => raw(`billing:${Z}:1`, 'P', 'note', { text: 'x', repo: Z, round: 9 }));
    await step('entries#norepo', () => raw('norepo:N:', 'N', 'note', { text: 'x' }));
    await step('entries:stage', () => raw('stage:R-1', 'R-1', 'stage', { stage: 'done' }));
    await step('entries#stale', () => raw('stale:S#1', 'S', 'note', { text: 'x' }));
    await step('entries#n', () => raw('n:B:1', 'B', 'note', { text: 'go on' }));
    await step('entries#fixof', () => raw('fixof:F:W', 'W', 'watchfix', { text: 'x', outcome: 'F' }));
    await step('entries:made', () => raw('outcome:K-0:outcome', 'K-0', 'made', { id: 'N' }));
    await step('entries#look', () => raw('look:L:L#1', 'L', 'note', { text: 'x' }));
    await step('entries#sample', () => job.addCheckIns('G', 2, [{ line: 2, value: 60, source: 'x', made: db.now() - 5 }]));
    for (const [part, did] of Object.entries(moved)) assert.ok(did, `${part} left the list as it was`);
  } finally { stop(srv); }
}));
