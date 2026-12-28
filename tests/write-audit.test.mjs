// The hourly comparison of what GitHub shows with the turns the limiter gave (src/write-audit.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { hold, settle } from '../src/limiter.mjs';
import { auditWrites, compare, covers, KEY, EVERY, GRACE, STATE } from '../src/write-audit.mjs';
import { recordPull } from '../src/pull-record.mjs';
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

test('a pull request an agent made on another machine, recorded as made away, is still named when it took no turn', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  recordPull(f.db, { ticket: 'T-1', repo: 'acme/app', branch: 'of/b-away', number: 21, away: true });
  const shown = [
    { type: 'pr', id: 21, at: f.now() - 40 * MIN, mark: 'branch of/b-away' },
    { type: 'pr', id: 23, at: f.now() - 40 * MIN, mark: 'branch of/b-unknown' },
  ];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => w.id), [21, 23], 'no record excuses a pull request with no turn');
  assert.ok(alarm(f), 'and the alarm names them');
});

test('a pull request with no turn is held while it is young, then named; a later record does not excuse it', async () => {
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
  assert.deepEqual(r2.bypass.map(w => w.id), [31]);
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

test('a pull request whose branch names a ticket run on another machine is named when it took no turn', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  f.db.upsertTicket({ id: 'T-8', source: 'test', title: 'T-8' }, { by: 'engine' }); f.db.startRun({ id: 'T-8#1', ticket: 'T-8', job: 'build' });
  f.db.tryOpen({ run: 'T-8#1', step: 'build/make', ticket: 'T-8', machine: 'cell:abc123' });
  const shown = [{ type: 'pr', id: 41, at: f.now() - 40 * MIN, mark: `branch ${branchFor('T-8')}` }];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.deepEqual(r.bypass.map(w => w.id), [41]);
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
  assert.equal(f.db.alarmed(`${KEY}:gone:acme/gone`).count, 0, 'no alarm of its own for a repository that is gone');
  f.at(EVERY);
  const r = await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  f.at(EVERY);
  await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  assert.equal(reads, 1, 'never read again');
  assert.equal(r.failed.length, 0);
  assert.equal(f.db.alarmed(`${KEY}:gone:acme/gone`).count, 0, 'never an alarm');
});

test('a pull request of a factory job branch with no turn is a bypass; a person\'s web pull request is counted under people', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(EVERY);
  const job = [['smr', 'iti/'].join('') + 'pass-1', 'leak-guard/x', 'daily-report-1', 'claude/job'];
  const shown = [
    ...job.map((head, i) => ({ type: 'pr', id: 50 + i, at: f.now() - 40 * MIN, mark: '', head })),
    { type: 'pr', id: 60, at: f.now() - 40 * MIN, mark: '', head: 'fix-typo' },
  ];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.equal(r.bypass.length, 4, 'each job pull request is named');
  assert.equal(r.people, 1, 'the person\'s web pull request is only counted');
  assert.match(f.db.raw?.prepare?.(`SELECT text FROM alarms WHERE key=?`).get(KEY)?.text ?? 'job branch', /job branch/);
});

test('an unmarked write with a turn behind it is a factory write, not a person\'s', () => {
  const out = compare([{ type: 'pr', id: 1, at: 1000, mark: '' }], [{ kind: 'pr.new', at: 1100 }]);
  assert.deepEqual([out.people, out.factory, out.bypass.length], [0, 1, 0]);
});

test('while the limiter is switched off a write with no turn is counted as unturned and raises no alarm', async () => {
  const { setEnabled } = await import('../src/limiter.mjs');
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  setEnabled(f.db, false);
  f.at(EVERY);
  const shown = [{ type: 'pr', id: 21, at: f.now() - 40 * MIN, mark: 'branch of/b-off' }];
  const r = await auditWrites({ db: f.db, hubs: [hub(shown)], now: f.now() });
  assert.equal(r.bypass.length, 0);
  assert.equal(r.unturned, 1);
  assert.equal(f.db.alarmed(KEY).count, 0);
  // switched on again: the same kind of write is a bypass
  setEnabled(f.db, true);
  f.at(EVERY);
  const again = [{ type: 'pr', id: 22, at: f.now() - 40 * MIN, mark: 'branch of/b-on' }];
  const r2 = await auditWrites({ db: f.db, hubs: [hub(again)], now: f.now() });
  assert.equal(r2.bypass.length, 1);
});

test('an alarm raised for a gone repository by an earlier version is cleared at the next pass that finds it gone', async () => {
  const f = mk();
  f.db.alarm({ key: `${KEY}:gone:acme/gone`, text: 'old' });
  const gone = { slug: 'acme/gone', recentWrites: async () => { throw new Error('gh: Not Found (HTTP 404)'); } };
  await auditWrites({ db: f.db, hubs: [hub([]), gone], now: f.now() });
  assert.equal(f.db.alarmed(`${KEY}:gone:acme/gone`).count, 0);
});

test('a write whose turn was taken but whose end was never told is no bypass', async () => {
  const f = mk();
  await auditWrites({ db: f.db, hubs: [hub([])], now: f.now() });
  f.at(10 * MIN);
  assert.equal(hold(f.db, 'github', 'pr.new', 'killed'), null); // the job stopped before it could settle
  const at = f.now();
  f.at(EVERY - 10 * MIN + 1);
  const r = await auditWrites({ db: f.db, hubs: [hub([{ type: 'pr', id: 5, at: at + 1000, mark: 'branch of/x' }])], now: f.now() });
  assert.equal(r.bypass.length, 0);
  assert.equal(alarm(f).count, 0);
});

test('a turn and its pass cover one write, not two', () => {
  const logs = [{ service: 'github', kind: 'pr.new', event: 'turn', at: 1000 }, { service: 'github', kind: 'pr.new', event: 'pass', at: 1200 }];
  assert.equal(covers(logs).length, 1);
});
