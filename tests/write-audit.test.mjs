// The hourly comparison of what GitHub shows with the turns the limiter gave (src/write-audit.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hold, settle } from '../src/limiter.mjs';
import { auditWrites, compare, KEY, EVERY, GRACE, STATE } from '../src/write-audit.mjs';
import { recordPull, madeAway } from '../src/pull-record.mjs';
import { markRanAway, ranAway } from '../src/tries.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { createController } from '../src/controller.mjs';

const T0 = 1_000_000_000_000, MIN = 60_000;
const mk = () => { let t = T0; const db = open(':memory:', { now: () => t }); return { db, at: ms => { t += ms; }, now: () => t }; };
// A write that took its turn and passed, as the one function of src/github-write.mjs does it.
const take = (f, kind, run) => { assert.equal(hold(f.db, 'github', kind, run), null); settle(f.db, 'github', kind, run, 'pass'); return f.now(); };
const hub = shown => ({ slug: 'acme/app', recentWrites: async since => shown.filter(w => w.at > since) });
const alarm = f => f.db.alarmed(KEY);

test('a planted write with no turn is named within the hour; a person\'s own write is counted and raises nothing', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() }); // the first pass opens the window
  f.at(10 * MIN);
  const taken = take(f, 'pr.new', 'a');
  f.at(MIN);
  const shown = [
    { type: 'pr', id: 11, at: taken + 2_000, mark: 'branch of/x' },       // took its turn
    { type: 'pr', id: 12, at: f.now() - 30_000, mark: 'branch of/planted' }, // the factory, no turn
    { type: 'comment', id: 7, at: f.now() - 20_000, mark: '' },          // a person in a browser
    { type: 'issue', id: 8, at: f.now() - 10_000, mark: '' },
  ];
  f.at(EVERY - 11 * MIN + 1);
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => [w.type, w.id]), [['pr', 12]], 'only the planted write is named');
  assert.equal(r.people, 2, 'a person\'s writes are counted');
  assert.equal(alarm(f).count, 1, 'one alarm');
  const row = f.db.raw?.prepare?.(`SELECT text FROM alarms WHERE key=?`).get(KEY);
  if (row) assert.match(row.text, /branch of\/planted/, 'the alarm names what made it');
});

test('a clean hour clears the alarm; a pass runs once an hour; an unreadable repository leaves the window open', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  const bad = await auditWrites({ db: f.db, hubs: [hub([{ type: 'pr', id: 1, at: f.now() - 40 * MIN, mark: 'branch of/z' }])], now: f.now() });
  assert.equal(bad.bypass.length, 1); assert.equal(alarm(f).count, 1);
  assert.equal(await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() + MIN }), null, 'not yet an hour');
  f.at(EVERY);
  const down = { slug: 'acme/down', recentWrites: async () => { throw new Error('refused'); } };
  const r = await auditWrites({ db: f.db, hubs: [down], now: f.now() });
  assert.equal(r.failed.length, 1); assert.equal(alarm(f).count, 1, 'a failed read neither clears nor raises');
  f.at(EVERY);
  const ok = await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  assert.equal(ok.bypass.length, 0); assert.equal(alarm(f).count, 0, 'a clean hour clears it');
});

test('each turn covers one write of its own kind; a turn of another kind covers none', () => {
  const w = (type, at) => ({ type, id: at, at, mark: 'm' });
  const out = compare([w('pr', 1000), w('pr', 1500)], [{ kind: 'pr.new', at: 1200 }, { kind: 'comment', at: 1300 }]);
  assert.equal(out.bypass.length, 1, 'one turn covers one write');
});

test('a ready ticket starts while the hourly read of every repository still runs, and no second read starts beside it', async () => {
  const f = mk();
  let reads = 0, answer = [];
  const hub = { recentWrites: () => { reads++; return new Promise(ok => { answer.push(() => ok([])); }); } };
  const started = [];
  const ctl = createController(f.db, { lanes: [{ id: 'main', catchAll: true, slots: 2 }], slots: 2, minFreeGb: 0, disk: () => 1e12, adapters: { githubs: [hub] },
    runbooks: { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'go' }] } }, code: { go: async ctx => { started.push(ctx.ticket.id); return { ok: true }; } } });
  const pass = () => { let timer; return Promise.race([ctl.tick().then(() => 'ended'), new Promise(ok => { timer = setTimeout(ok, 5_000, 'held'); })]).finally(() => clearTimeout(timer)); };
  const recorded = () => JSON.parse(f.db.kv('writeaudit:last') ?? 'null')?.at;
  const until = async at => { for (let i = 0; i < 400 && recorded() !== at; i++) await new Promise(ok => setTimeout(ok, 5)); assert.equal(recorded(), at, 'the read is recorded'); };
  await pass(); assert.equal(reads, 1);
  answer.pop()(); await until(f.now());
  f.at(EVERY + MIN); // the next hour, past the first pass and its own time limit
  f.db.upsertTicket({ id: 'T-1', source: 'test', job: 'build', intent: 'open' });
  assert.equal(await pass(), 'ended', 'the pass does not wait for the read');
  assert.equal(reads, 2, 'the hourly read runs');
  const asked = f.now();
  f.at(2 * MIN); assert.equal(await pass(), 'ended');
  assert.equal(reads, 2, 'one read at a time');
  await ctl.settle();
  assert.deepEqual(started, ['T-1'], 'the ticket started before the read answered');
  answer.pop()(); await until(asked);
});

test('a pull request an agent opened on another machine is counted as made away and raises no alarm; one the engine never recorded still does', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  recordPull(f.db, { ticket: 'T-1', repo: 'acme/app', branch: 'of/b-away', number: 21, away: true });
  recordPull(f.db, { ticket: 'T-2', repo: 'acme/app', branch: 'of/b-here', number: 22 });
  const shown = [
    { type: 'pr', id: 21, at: f.now() - 40 * MIN, mark: 'branch of/b-away' },
    { type: 'pr', id: 22, at: f.now() - 40 * MIN, mark: 'branch of/b-here' },
    { type: 'pr', id: 23, at: f.now() - 40 * MIN, mark: 'branch of/b-unknown' },
  ];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => w.id), [22, 23], 'only a pull request recorded as made away is excused');
  assert.equal(r.away, 1);
});

test('a pull request with no turn and no record is held while it is young, then excused once its record came', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  const young = { type: 'pr', id: 31, at: f.now() - 10 * MIN, mark: 'branch of/b-late' };
  const r1 = await auditWrites({ db: f.db, hubs: [hub([young])], now: f.now() });
  assert.deepEqual(r1.bypass, [], 'a young pull request is not named yet');
  assert.equal(r1.held, 1);
  recordPull(f.db, { ticket: 'T-3', repo: 'acme/app', branch: 'of/b-late', number: 31, away: true });
  f.at(EVERY);
  const r2 = await auditWrites({ db: f.db, hubs: [hub([young])], now: f.now() });
  assert.deepEqual(r2.bypass, [], 'the record that came later excuses it');
  assert.equal(r2.away, 1);
});

test('a repository that cannot be read does not hold the window of the others, so an old write is named once, not every pass', async () => {
  const f = mk();
  const down = { slug: 'acme/down', recentWrites: async () => { throw new Error('refused'); } };
  const seen = [];
  const good = { slug: 'acme/app', recentWrites: async since => { seen.push(since); return []; } };
  await auditWrites({ db: f.db, hubs: [good, down], now: f.now() });
  f.at(EVERY);
  await auditWrites({ db: f.db, hubs: [good, down], now: f.now() });
  f.at(EVERY);
  await auditWrites({ db: f.db, hubs: [good, down], now: f.now() });
  assert.ok(seen[2] > seen[1], 'the readable repository reads from where its last pass ended');
});

test('a pull request with no record is excused when its branch names a ticket whose run had an agent on another machine', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  for (const id of ['T-8', 'T-9']) { f.db.upsertTicket({ id, source: 'test', title: id }, { by: 'engine' }); f.db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); }
  f.db.tryOpen({ run: 'T-8#1', step: 'build/make', ticket: 'T-8', machine: 'cell:abc123' });
  f.db.tryOpen({ run: 'T-9#1', step: 'build/make', ticket: 'T-9', machine: 'engine Mac' });
  const shown = [
    { type: 'pr', id: 41, at: f.now() - 40 * MIN, mark: `branch ${branchFor('T-8')}` },
    { type: 'pr', id: 42, at: f.now() - 40 * MIN, mark: `branch ${branchFor('T-9')}` },
  ];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => w.id), [42], 'only the ticket whose agent ran on the engine machine is named');
  assert.equal(r.away, 1);
});

test('a pull request opened by an agent that ran in the job receiver of the engine machine is excused, though its try names the engine machine', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  for (const id of ['T-5', 'T-6']) { f.db.upsertTicket({ id, source: 'test', title: id }, { by: 'engine' }); f.db.startRun({ id: `${id}#1`, ticket: id, job: 'build' }); f.db.tryOpen({ run: `${id}#1`, step: 'build/make', ticket: id, machine: 'engine Mac' }); }
  markRanAway(f.db, 'T-5#1'); // the agent step of T-5 was sent through the receiver: its own gh took no turn
  const shown = [
    { type: 'pr', id: 51, at: f.now() - 40 * MIN, mark: `branch ${branchFor('T-5')}` },
    { type: 'pr', id: 52, at: f.now() - 40 * MIN, mark: `branch ${branchFor('T-6')}` },
  ];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => w.id), [52], 'only the agent that ran inside the engine process is named');
  assert.equal(r.away, 1);
  // The landing look records the pull request the same way.
  recordPull(f.db, { ticket: 'T-5', repo: 'acme/app', branch: branchFor('T-5'), number: 53, away: ranAway(f.db, 'T-5#1') });
  assert.ok(madeAway(f.db, 'acme/app', 53));
});

test('a hub that always fails does not freeze the audit upto, and is named in an alarm', async () => {
  const f = mk();
  const down = { slug: 'acme/down', recentWrites: async () => { throw new Error('refused'); } };
  await auditWrites({ db: f.db, hubs: [hub([]), down], now: f.now() });
  f.at(EVERY);
  const r = await auditWrites({ db: f.db, hubs: [hub([]), down], now: f.now() });
  assert.equal(f.db.kvJson(STATE).upto, f.now() - GRACE, 'the kept upto moves to now minus the grace');
  assert.equal(r.failed.length, 1);
  assert.ok(f.db.alarmed(`${KEY}:unread`), 'the unreadable repository raises an alarm');
});

test('a repository that returns 404 is named once and leaves the audit list', async () => {
  const f = mk();
  let reads = 0;
  const gone = { slug: 'acme/gone', recentWrites: async () => { reads++; throw new Error('gh exited 1: gh: Not Found (HTTP 404)'); } };
  await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  assert.equal(reads, 1);
  assert.equal(f.db.alarmed(`${KEY}:gone:acme/gone`).count, 1);
  f.at(EVERY);
  const r = await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  f.at(EVERY);
  await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  assert.equal(reads, 1, 'never read again');
  assert.equal(r.failed.length, 0);
  assert.equal(f.db.alarmed(`${KEY}:gone:acme/gone`).count, 1, 'named once');
});
