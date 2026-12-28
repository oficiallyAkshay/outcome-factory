// Heat holds back new starts at once, but stops a running build only after the machine was hot for heatStopMs without a break
// (default 2 minutes). Live, 2026-12-23: one urgent build was stopped 5 times in 12 minutes by hot spells of 2, 11 and 20 seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController, HEAT_STOP_MS } from '../src/controller.mjs';

const lanes = [{ id: 'main', catchAll: true, slots: 3 }];
const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'hold' }] } };

// Each say writes the verdict with a stamp `at` ms after the base: the stamps are the clock of the hot spells.
function factory(tickets) {
  const file = join(mkdtempSync(join(tmpdir(), 'heat-stop-')), 'verdict'), base = Date.now() - 1000;
  const say = (v, at) => { writeFileSync(file, `${v}\n`); utimesSync(file, (base + at) / 1000, (base + at) / 1000); };
  const db = open(':memory:');
  for (const t of tickets) db.upsertTicket({ source: 'test', job: 'build', intent: 'open', ...t });
  let free; const gate = new Promise(r => { free = r; });
  const ctl = createController(db, { lanes, slots: 3, runbooks, code: { hold: async () => { await gate; return { ok: true }; } }, minFreeGb: 0, disk: () => 1e12, heatFile: () => file, heatRiseMs: 0 });
  const stopped = () => db.runsIn('cancelling', 'cancelled').filter(r => r.withdrawn_by === 'heat').map(r => r.ticket).sort();
  return { db, ctl, say, free, stopped };
}
const ids = (...n) => n.map(i => ({ id: `T-${i}` }));
const spell = async (ctl, say, from, to, step = 1000) => { for (let at = from; at <= to; at += step) { say('hot', at); await ctl.tick(); } };

test('hot spells of 2, 11 and 20 seconds stop no running build, and starts wait during them', async () => {
  const { db, ctl, say, free, stopped } = factory(ids(1, 2));
  await ctl.tick();
  assert.equal(db.runsIn('running').length, 2);
  db.upsertTicket({ id: 'T-3', source: 'test', job: 'build', intent: 'open' });
  for (const [from, to] of [[0, 2000], [10_000, 21_000], [30_000, 50_000]]) {
    await spell(ctl, say, from, to);
    assert.ok(db.heat().total <= 2, 'the heat cap holds back starts during the spell');
    assert.equal(db.runsIn('running').length, 2, 'T-3 does not start during the spell');
    say('cool', to + 500); await ctl.tick();
  }
  assert.deepEqual(stopped(), []);
  assert.equal(db.runsIn('running').length, 2);
  free(); await ctl.settle();
});

test('two minutes of hot without a break stop one run and keep its commits', async () => {
  assert.equal(HEAT_STOP_MS, 120_000);
  const { db, ctl, say, free, stopped } = factory(ids(1, 2, 3));
  await ctl.tick();
  await spell(ctl, say, 0, 119_000, 10_000);
  assert.deepEqual(stopped(), [], 'just under 2 minutes of hot stops nothing');
  say('hot', 120_000); await ctl.tick();
  assert.equal(stopped().length, 1, 'one run is stopped, though the cap is over by two');
  const run = db.runsIn('cancelling', 'cancelled')[0];
  assert.equal(run.withdrawn_by, 'heat');
  const entry = db.entries(run.ticket, 'stopped').at(-1);
  assert.equal(entry.body.reason, 'heat', 'the stop is recorded: the ticket is ready again and its branch keeps its commits');
  say('hot', 130_000); await ctl.tick();
  assert.equal(stopped().length, 1, 'the count starts again after a stop');
  free(); await ctl.settle();
});

test('a ticket that heat stopped is not the next one stopped while another run can stop', async () => {
  const { db, ctl, say, free, stopped } = factory(ids(1, 2));
  await ctl.tick();
  db.addEntry({ ticket: 'T-2', kind: 'stopped', key: 'stopped:earlier', body: { run: 'earlier', reason: 'heat', on: ['this machine'] } });
  await spell(ctl, say, 0, 120_000, 30_000);
  assert.deepEqual(stopped(), ['T-1'], 'T-2 started last, but heat stopped it a moment ago');
  free(); await ctl.settle();
});

test('the run that started last stops first, and an urgent ticket stops after the others', async () => {
  const { db, ctl, say, free, stopped } = factory([{ id: 'T-1' }, { id: 'T-2', priority: 1 }]);
  await ctl.tick();
  await spell(ctl, say, 0, 120_000, 30_000);
  assert.deepEqual(stopped(), ['T-1'], 'the urgent T-2 stays though it started last');
  free(); await ctl.settle();
  const b = factory(ids(1, 2));
  await b.ctl.tick();
  await spell(b.ctl, b.say, 0, 120_000, 30_000);
  assert.deepEqual(b.stopped(), ['T-2'], 'with the same priority, the later start stops first');
  b.free(); await b.ctl.settle();
});

test('the third heat stop of a ticket in an hour raises one alarm with the times', async () => {
  const { db, ctl, say, free, stopped } = factory(ids(1, 2));
  await ctl.tick();
  for (const t of ['T-1', 'T-2']) for (const n of [1, 2]) db.addEntry({ ticket: t, kind: 'stopped', key: `stopped:${t}:${n}`, body: { run: `${t}-${n}`, reason: 'heat', on: ['this machine'] } });
  await spell(ctl, say, 0, 90_000, 30_000);
  assert.equal(db.alarms().filter(a => a.key.startsWith('heat:')).length, 0, 'no stop yet, no alarm');
  await spell(ctl, say, 120_000, 120_000);
  assert.equal(stopped().length, 1);
  const alarms = db.alarms().filter(a => a.key.startsWith('heat:'));
  assert.equal(alarms.length, 1);
  assert.equal(alarms[0].ticket, stopped()[0]);
  assert.equal((alarms[0].text.match(/\d{1,2}:\d{2} [AP]M/g) ?? []).length, 3, 'the alarm names the three times');
  free(); await ctl.settle();
});

test('the ticket with the most heat stops in the hour stops last, and its alarm clears when the stops age out', async () => {
  const { db, ctl, say, free, stopped } = factory(ids(1, 2, 3));
  await ctl.tick();
  for (const n of [1, 2]) db.addEntry({ ticket: 'T-1', kind: 'stopped', key: `stopped:e${n}`, body: { run: `e${n}`, reason: 'heat', on: ['this machine'] } });
  db.addEntry({ ticket: 'T-2', kind: 'stopped', key: 'stopped:e3', body: { run: 'e3', reason: 'heat', on: ['this machine'] } });
  await spell(ctl, say, 0, 120_000, 30_000);
  assert.deepEqual(stopped(), ['T-3'], 'T-3 has no stop in the hour, T-1 has two and T-2 one');
  db.alarm({ key: 'heat:T-9', ticket: 'T-9', text: 'old' });
  say('hot', 150_000); await ctl.tick();
  assert.equal(db.alarms().some(a => a.key === 'heat:T-9'), false, 'a heat alarm of a ticket with fewer than 3 stops in the hour recovers');
  free(); await ctl.settle();
});
