// A ticket starts the same job again only when something changed since its last run ended (src/restart-gate.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { holdReason } from '../src/router.mjs';
import { restartCheck, recordStop, noteClears, CLEARED, DROPPED } from '../src/restart-gate.mjs';

function factory({ slots = 1, rules } = {}) {
  const db = open(':memory:');
  const adapters = { tracker: local({ db }), agent: { run: () => new Promise(() => {}) } };
  const { code, waits } = builtins(adapters);
  const ctl = createController(db, { lanes: [{ id: 'rest', catchAll: true, slots }], slots, runbooks: { build: { id: 'build', steps: [{ id: 'work', kind: 'agent', index: '/build.md' }] } }, code, waits, adapters, minFreeGb: 0, disk: () => 1e12, ...(rules ? { rules } : {}) });
  return { db, ctl };
}
const put = (db, id, more = {}, by) => db.upsertTicket({ id, source: 'local', title: id, job: 'build', intent: 'open', blockers: [], ...more }, by && { by });
const open1 = db => db.runsIn('running')[0];
const alarms = db => db.alarms().filter(a => a.key.startsWith('unchanged:'));
// The run ends as a withdrawal by `by`, as the engine ends one (src/runner.mjs, src/controller.mjs withdraw).
const withdraw = (db, run, by, on = [], extra = {}, reason = by) => { recordStop(db, run, reason, on, extra); db.moveRun(run.id, ['running'], 'cancelled', { reason: 'withdrawn', by }); };

test('a run that waits on a closed ticket starts at most once more, then the ticket is held and reported once', async () => {
  const { db, ctl } = factory();
  put(db, 'C', { intent: 'closed' });
  put(db, 'W');
  await ctl.tick();
  const first = open1(db);
  assert.ok(first, 'the ticket starts the first time');
  // The run ends as it waits on the closed ticket: it writes a comment, a label and a blocker as it ends.
  db.addEntry({ ticket: 'W', kind: 'note', key: 'waits:1', body: { text: 'Waits for C' } });
  put(db, 'W', { labels: ['wait'], blockers: ['C'] }, 'engine');
  withdraw(db, first, 'waits', ['C']);
  // What the engine writes to the ticket after the run ended is no change either.
  put(db, 'W', { labels: ['wait', 'again'], blockers: ['C'] }, 'engine');
  db.addEntry({ ticket: 'W', kind: 'note', key: 'waits:2', body: { text: 'again' } });
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.runsOf('W').length, 1, 'no new start');
  const hold = holdReason(db, db.ticket('W'));
  assert.equal(hold.code, 'unchanged');
  assert.match(hold.text, /^held: nothing changed since its last run ended \(/);
  assert.equal(alarms(db).length, 1, 'one report to the failure route');
  assert.equal(alarms(db)[0].count, 1);
});

test('a ticket whose awaited ticket closed while its run was still going starts again, with no fault report', async () => {
  const { db, ctl } = factory({ slots: 2 });
  put(db, 'D');
  put(db, 'W');
  await ctl.tick();
  const first = db.runsIn('running').find(r => r.ticket === 'W');
  assert.ok(first);
  // D closes while the run of W is still going; the run then ends as a wait for D, after D closed.
  put(db, 'D', { intent: 'closed' });
  withdraw(db, first, 'waits', ['D']);
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.equal(db.runsOf('W').length, 2, 'what it waited for ended after the run began, so it starts again');
  assert.equal(alarms(db).length, 0, 'no fault report');
});

test('a ticket held while the ticket it waits for is still open raises no fault report', async () => {
  const { db, ctl } = factory({ slots: 2 });
  put(db, 'D');
  put(db, 'W');
  await ctl.tick();
  const first = db.runsIn('running').find(r => r.ticket === 'W');
  assert.ok(first);
  withdraw(db, first, 'waits', ['D']);
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.equal(db.runsOf('W').length, 1, 'no new start');
  assert.equal(holdReason(db, db.ticket('W')).code, 'unchanged');
  assert.equal(alarms(db).length, 0, 'it names the open ticket it waits for: no fault report');
});

test('a changed text, then an answer, each start the ticket once', async () => {
  const { db, ctl } = factory();
  put(db, 'C', { intent: 'closed' });
  put(db, 'W');
  await ctl.tick();
  withdraw(db, open1(db), 'waits', ['C']);
  await ctl.tick();
  assert.equal(db.runsOf('W').length, 1, 'held while nothing changed');
  put(db, 'W', { title: 'W, reworded' }); // a person's edit
  await ctl.tick(); await ctl.tick();
  assert.equal(db.runsOf('W').length, 2, 'the changed text starts it once');
  assert.equal(db.runsOf('W')[1].allowed, 'a');
  withdraw(db, open1(db), 'waits', ['C']);
  await ctl.tick();
  assert.equal(db.runsOf('W').length, 2, 'held again');
  db.addEntry({ ticket: 'W', kind: 'answer', round: 1, key: 'a:W:1', body: { choice: 'Try again', text: '' } });
  await ctl.tick(); await ctl.tick();
  assert.equal(db.runsOf('W').length, 3, 'the answer starts it once');
  assert.equal(db.runsOf('W')[2].allowed, 'f');
});

test('a ticket the engine stopped for order starts again only when a holder ends, the slot count rises or a person moves it', async () => {
  const { db, ctl } = factory({ slots: 2 });
  put(db, 'H');
  put(db, 'T');
  await ctl.tick();
  const [h, t] = db.runsIn('running');
  assert.equal(h.ticket, 'H');
  // T was stopped for order while H held a slot of a lane of 2: the plan now has a free slot for it, with the same holders.
  withdraw(db, t, 'order', [h.id], { slots: 2, rank: 0, priority: 0 });
  await ctl.tick(); await ctl.tick();
  assert.equal(db.runsOf('T').length, 1, 'no new start while the same run holds the slot');
  assert.equal(alarms(db).length, 0, 'an order hold names what it waits for: no fault report');
  put(db, 'X', { rank: 5 }); // an unrelated reorder
  await ctl.tick();
  assert.equal(db.runsOf('T').length, 1, 'an unrelated reorder starts nothing');
  assert.equal(alarms(db).length, 0, 'and reports nothing');
  db.moveRun(h.id, ['running'], 'done');
  await ctl.tick(); await ctl.tick();
  assert.equal(db.runsOf('T').length, 2, 'one start when a holder ends');
  assert.equal(db.runsOf('T')[1].allowed, 'c');
});

test('a ticket stopped for order is not held by runs that no longer hold a slot', async () => {
  // Replay of a refused start: the stop named runs that held the slots; some now only wait, so the plan has a free slot and nothing it named holds one.
  const { db, ctl } = factory({ slots: 3 });
  put(db, 'H1'); put(db, 'H2'); put(db, 'T');
  await ctl.tick();
  const runs = db.runsIn('running');
  const t = runs.find(r => r.ticket === 'T');
  const holders = runs.filter(r => r.ticket !== 'T');
  assert.equal(holders.length, 2);
  withdraw(db, t, 'order', holders.map(r => r.id), { slots: 3, rank: 0, priority: 0 });
  db.moveRun(holders[1].id, ['running'], 'waiting');
  await ctl.tick(); await ctl.tick();
  assert.equal(db.runsOf('T').length, 2, 'it starts once: a run that waits holds no slot');
  assert.equal(db.runsOf('T')[1].allowed, 'c');
  assert.equal(alarms(db).length, 0, 'and nothing is reported');
});

test('each cleared cause lets the ticket start', async () => {
  // A run that ends by a restart, a crash, a time limit, an unreachable machine, a retry or a new release is no withdrawal: it clears at once.
  for (const state of ['failed', 'cancelled', 'superseded']) {
    const { db, ctl } = factory();
    put(db, 'W');
    await ctl.tick();
    db.moveRun(open1(db).id, ['running'], state);
    if (state === 'failed') db.moveRun(db.runsOf('W')[0].id, ['failed'], 'failed', { reason: 'step time limit' });
    put(db, 'W', {}); // nothing else changes
    assert.equal(restartCheck(db, db.ticket('W')).ok, true, state);
  }
  // A blocker that ended: the hold is gone, so the plan places the ticket and the stop is cleared.
  const { db, ctl } = factory({ slots: 2 });
  put(db, 'B');
  put(db, 'W');
  await ctl.tick();
  const run = db.runsIn('running').find(r => r.ticket === 'W');
  put(db, 'W', { blockers: ['B'] });
  withdraw(db, run, 'blocker', ['B']);
  assert.equal(restartCheck(db, db.ticket('W'), { placed: true }).ok, true);
  // Heat: held while the machine total is no higher than at the stop, clear once it is gone or higher.
  const h = factory();
  put(h.db, 'W');
  await h.ctl.tick();
  const hr = open1(h.db);
  h.db.setHeat({ total: 1, reason: 'hot', machines: ['m'] });
  withdraw(h.db, hr, 'heat', ['m'], { cap: 1 });
  assert.equal(restartCheck(h.db, h.db.ticket('W')).ok, false, 'still hot');
  h.db.setHeat(null);
  assert.equal(restartCheck(h.db, h.db.ticket('W')).ok, true, 'cool again');
  // The waited-for ticket closes after the run ended: (b).
  const w = factory({ slots: 2 });
  put(w.db, 'D');
  put(w.db, 'W');
  await w.ctl.tick();
  const wr = w.db.runsIn('running').find(r => r.ticket === 'W');
  put(w.db, 'W', { blockers: ['D'] }, 'engine');
  withdraw(w.db, wr, 'waits', ['D']);
  assert.equal(restartCheck(w.db, w.db.ticket('W')).ok, false, 'D still open');
  put(w.db, 'D', { intent: 'closed' });
  assert.equal(restartCheck(w.db, w.db.ticket('W')).ok, true, 'D closed');
});

test('a proof check, a watcher look, a second job and an outcome review still start', async () => {
  const { db } = factory();
  put(db, 'W');
  db.startRun({ id: 'W#1', ticket: 'W', job: 'build' });
  withdraw(db, db.run('W#1'), 'waits', ['C']);
  const t = db.ticket('W');
  assert.equal(restartCheck(db, t).ok, false, 'a build with nothing changed is held');
  for (const job of ['proof-check', 'filing', 'report']) assert.equal(restartCheck(db, { ...t, job }, { side: ['proof-check', 'filing', 'report'] }).ok, true, job);
  assert.equal(restartCheck(db, { ...t, job: 'review' }).rule, 'new job', 'a second job on the ticket');
  // An outcome review after its last child ends: the child's stage is an input, so the inputs differ.
  put(db, 'P', { job: 'review' });
  put(db, 'K', { parent: 'P' });
  db.startRun({ id: 'P#1', ticket: 'P', job: 'review' });
  withdraw(db, db.run('P#1'), 'kids', ['kids'], {}, 'hold');
  assert.equal(holdReason(db, db.ticket('P')).code, 'kids', 'held by its open child');
  put(db, 'K', { parent: 'P', intent: 'closed' });
  assert.equal(restartCheck(db, db.ticket('P')).rule, 'a');
});

test('a ticket with no earlier run starts as before', () => {
  const { db } = factory();
  put(db, 'W');
  assert.deepEqual(restartCheck(db, db.ticket('W')), { ok: true, rule: 'first' });
});

test('replay: a ticket stopped for order while 6 runs hold its 10 slots is held, files no fix ticket and raises no alarm', async () => {
  const { db, ctl } = factory({ slots: 10 });
  for (let i = 0; i < 7; i++) put(db, `H${i}`);
  await ctl.tick();
  const runs = db.runsIn('running');
  const t = runs.find(r => r.ticket === 'H6');
  const holders = runs.filter(r => r !== t).map(r => r.id);
  assert.equal(holders.length, 6);
  withdraw(db, t, 'order', holders, { slots: 10, rank: 0, priority: 0 });
  for (let i = 0; i < 3; i++) await ctl.tick();
  assert.equal(db.runsOf('H6').length, 1, 'held: no new start');
  assert.match(holdReason(db, db.ticket('H6')).text, /stopped for order, and 6 runs still hold the 10 slots/);
  assert.equal(alarms(db).length, 0, 'no fault, no question');
  assert.equal(db.entries('H6', 'finding').filter(e => /restart-unchanged|nothing changed/.test(JSON.stringify(e.body))).length, 0, 'no fix ticket');
});

test('a review that ended keep_open starts again only on a person\'s input, never on what the engine wrote', async () => {
  const { db, ctl } = factory();
  put(db, 'K');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  // What the engine writes after the end: a stage line, a proof line and a status note.
  db.addEntry({ ticket: 'K', kind: 'note', key: 'status:K:1', body: { text: 'engine status' } });
  db.addEntry({ ticket: 'K', kind: 'answer', round: 1, key: 'a:K:1', body: { choice: 'x', note: 'engine decided it' } });
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.runsOf('K').length, 1, 'no new start');
  const g = restartCheck(db, db.ticket('K'), {});
  assert.equal(g.ok, false);
  assert.match(g.cause, /kept the ticket open/);
  db.addEntry({ ticket: 'K', kind: 'answer', round: 2, key: 'a:K:2', body: { choice: 'Try again', text: '' } });
  for (let i = 0; i < 2; i++) await ctl.tick();
  assert.equal(db.runsOf('K').length, 2, 'his answer starts it once');
  assert.equal(db.runsOf('K')[1].allowed, 'f');
});

test('a review that ended keep_open and waits for an open fix ticket is held quietly, with no fault, and starts when that ticket closes', async () => {
  const { db, ctl } = factory();
  put(db, 'P');
  await ctl.tick();
  const first = open1(db);
  put(db, 'F', { parent: 'P', intent: 'open', job: null }); // filed by the review, before it ended
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.runsOf('P').length, 1, 'no new start');
  const g = restartCheck(db, db.ticket('P'), {});
  assert.equal(g.ok, false);
  assert.deepEqual(g.on, ['F']);
  assert.equal(g.quiet, true, 'a wait, not a fault');
  assert.equal(alarms(db).length, 0, 'no fault, no question');
  assert.equal(db.entries('P', 'finding').filter(e => /restart-unchanged|nothing changed/.test(JSON.stringify(e.body))).length, 0, 'no fix ticket');
  put(db, 'F', { parent: 'P', intent: 'closed', job: null });
  assert.equal(restartCheck(db, db.ticket('P'), {}).ok, true, 'its fix closed: it starts again');
});

test('a cleared cause the rule no longer bears out is dropped from the overdue count', async () => {
  const { db, ctl } = factory();
  put(db, 'K');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  db.kv(`${CLEARED}K`, JSON.stringify({ run: first.id, rule: 'f', at: db.now() - 7200000 }));
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}K`), null, 'the stale entry is cleared');
});

test('a line written while the run was still going gives no rule f once the run ended', async () => {
  const { db, ctl } = factory();
  put(db, 'M');
  await ctl.tick();
  const first = open1(db);
  db.addEntry({ ticket: 'M', kind: 'note', key: 'n:M:1', body: { text: 'typed before the end' } }); // newer than the run's last step, older than its end
  await new Promise(r => setTimeout(r, 5));
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.runsOf('M').length, 1, 'no new start');
  assert.equal(restartCheck(db, db.ticket('M'), {}).ok, false);
  db.addEntry({ ticket: 'M', kind: 'note', key: 'n:M:2', body: { text: 'typed after the end' } });
  assert.equal(restartCheck(db, db.ticket('M'), {}).rule, 'f', 'a person\'s line after the end still starts it');
});

test('a cleared cause the rule drops is cleared with its reason recorded, and a held ticket gets none', async () => {
  const { db, ctl } = factory();
  put(db, 'K');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  db.kv(`${CLEARED}K`, JSON.stringify({ run: first.id, rule: 'f', at: db.now() - 7200000 }));
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}K`), null);
  const why = JSON.parse(db.kv(`${DROPPED}K`));
  assert.equal(why.run, first.id);
  assert.match(why.why, /kept the ticket open/);
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}K`), null, 'a held ticket is given no new entry');
});

test('a run the engine withdrew gets rule f only from a person\'s line after it ended, never from stage, proof or status lines', async () => {
  const { db, ctl } = factory();
  put(db, 'Q');
  await ctl.tick();
  const first = open1(db);
  withdraw(db, first, 'waits', ['Z']);
  db.addEntry({ ticket: 'Q', kind: 'stage', key: 'stage:Q:1', body: { stage: 'ready' } });
  db.addEntry({ ticket: 'Q', kind: 'proof', key: 'proof:Q:1', body: { text: 'engine proof' } });
  db.addEntry({ ticket: 'Q', kind: 'note', key: 'status:Q:1', body: { text: 'engine status' } });
  db.addEntry({ ticket: 'Q', kind: 'answer', round: 1, key: 'a:Q:1', body: { choice: 'x', note: 'engine decided it' } });
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.runsOf('Q').length, 1, 'no new start');
  assert.notEqual(restartCheck(db, db.ticket('Q'), {}).rule, 'f');
  db.addEntry({ ticket: 'Q', kind: 'note', key: 'n:Q:1', body: { text: 'typed after the end' } });
  assert.equal(restartCheck(db, db.ticket('Q'), {}).rule, 'f');
});

test('a keep_open review that its own wait or stale note starts gets no rule f, and leaves no cleared cause', async () => {
  const { db, ctl } = factory();
  put(db, 'S');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  db.addEntry({ ticket: 'S', kind: 'stage', key: 'stage:S:1', body: { stage: 'ready' } }); // what the engine wrote after the end
  db.addEntry({ ticket: 'S', kind: 'note', key: `stale:${first.id}`, body: { text: 'went stale' } });
  const g = restartCheck(db, db.ticket('S'), {});
  assert.equal(g.ok, true);
  assert.notEqual(g.rule, 'f', 'an engine-written line never gives rule f');
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}S`), null, 'a start by its own clock is no cleared cause that could go overdue');
  db.addEntry({ ticket: 'S', kind: 'note', key: 'n:S:1', body: { text: 'typed after the end' } });
  assert.equal(restartCheck(db, db.ticket('S'), {}).rule, 'f' === 'f' ? 'd' : '', 'the stale note still starts it by its own rule');
});

test('a ticket the engine opens again gives no rule f, its stale cleared entry is dropped with the reason, and a person opening it still gives rule f', async () => {
  const { db, ctl } = factory();
  put(db, 'E');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  put(db, 'E', { intent: 'held' }, 'engine');
  await new Promise(r => setTimeout(r, 5));
  db.lift('E'); // the engine takes the park off (src/questions.mjs, a question that ended): nobody typed or reopened anything
  assert.ok((db.ticket('E').opened ?? 0) >= db.run(first.id).ended, 'the open time is after the end, as in the faulty runs');
assert.equal(restartCheck(db, db.ticket('E'), {}).ok, false, 'an engine open is no rule f');
  put(db, 'E', { intent: 'open' }, 'engine');
  db.kv(`${CLEARED}E`, JSON.stringify({ run: first.id, rule: 'f', at: db.now() - 7200000 })); // an entry written by the faulty rule
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}E`), null);
  assert.match(JSON.parse(db.kv(`${DROPPED}E`)).why, /kept the ticket open/);
  put(db, 'E', { intent: 'held' });
  await new Promise(r => setTimeout(r, 5));
  put(db, 'E', { intent: 'open' }); // a person opened it
  assert.equal(restartCheck(db, db.ticket('E'), {}).rule, 'f');
});

test('a review the engine takes back (reopenDone by the engine) or opens by setIntent gives no rule f; a person reopening it still does', async () => {
  const { db, ctl } = factory();
  put(db, 'R');
  await ctl.tick();
  const first = open1(db);
  db.moveRun(first.id, ['running'], 'done', { reason: 'keep_open' });
  db.setIntent('R', 'closed');
  await new Promise(r => setTimeout(r, 5));
  db.setIntent('R', 'open'); // the engine opens it again
  assert.notEqual(restartCheck(db, db.ticket('R'), {}).rule, 'f', 'an engine intent write is no rule f');
  db.kv(`${CLEARED}R`, JSON.stringify({ run: first.id, rule: 'f', at: db.now() - 7200000 }));
  noteClears(db, []);
  assert.equal(db.kv(`${CLEARED}R`), null, 'the entry the faulty rule wrote is cleared');
  assert.ok(db.kv(`${DROPPED}R`), 'and its reason is recorded');
  put(db, 'R', { intent: 'held' });
  await new Promise(r => setTimeout(r, 5));
  put(db, 'R', { intent: 'open' }); // a person opened it
  assert.equal(restartCheck(db, db.ticket('R'), {}).rule, 'f');
});

test('a ticket heat stopped starts again on a machine that is not hot, and waits when only the hot machine fits (OSS-5911)', async () => {
  const h = factory();
  put(h.db, 'W');
  await h.ctl.tick();
  const hr = open1(h.db);
  h.db.setHeat({ total: 1, reason: 'hot', machines: ['this machine'] });
  withdraw(h.db, hr, 'heat', ['this machine'], { cap: 1 });
  const t = h.db.ticket('W');
  const held = restartCheck(h.db, t, { elsewhere: () => false });
  assert.equal(held.ok, false, 'tied to the hot machine: it waits');
  assert.match(held.cause, /this machine/, 'the card names the hot machine');
  assert.equal(restartCheck(h.db, t, { elsewhere: on => on.includes('this machine') }).rule, 'c', 'a free slot elsewhere: it starts');
  h.db.setHeat({ total: 1, reason: 'hot', machines: ['the other machine'] });
  assert.equal(restartCheck(h.db, t, { elsewhere: () => false }).rule, 'c', 'the machine that stopped it is cool now');
});

test('the start of a heat-stopped ticket is refused on the hot machine and allowed elsewhere (OSS-5911)', async () => {
  const h = factory();
  put(h.db, 'W');
  await h.ctl.tick();
  withdraw(h.db, open1(h.db), 'heat', ['this machine'], { cap: 1 });
  h.db.setHeat({ total: 1, reason: 'hot', machines: ['this machine'] });
  const t = h.db.ticket('W');
  const at = where => restartCheck(h.db, t, { placed: true, elsewhere: on => (on.includes('this machine') ? where !== 'local' : where === 'local') }).ok;
  assert.equal(at('local'), false, 'not placed on the hot machine again');
  assert.equal(at('remote'), true);
  assert.equal(at('burst'), true);
});

// Two slots: the review of FIXES takes one of them.
test('a refused start with a place to file writes its fault record first, so the fix is filed and no fault-record alarm is raised', async () => {
  const rules = { filing: { alarms: { under: 'FIXES', repo: 'engine' } } };
  const { db, ctl } = factory({ slots: 2, rules });
  put(db, 'FIXES', { job: 'review' });
  put(db, 'C', { intent: 'closed' });
  put(db, 'W');
  await ctl.tick();
  const first = open1(db);
  withdraw(db, first, 'waits', ['C']);
  for (let i = 0; i < 4; i++) await ctl.tick();
  assert.equal(db.alarms().filter(a => a.key === 'fault-record').length, 0, 'no fault-record alarm');
  const rec = db.keyed(`fault:${first.id}:start:`).filter(e => e.kind === 'fault');
  assert.equal(rec.length, 1, 'one record for the refused start');
  assert.equal(rec[0].body.code, 'restart-unchanged');
});
