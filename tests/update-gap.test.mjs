// The time from an update to the first start or resume, and how often an engine updates (OSS-4916).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { update, pace, urgentNote } from '../src/update.mjs';
import { FAILED_AT } from '../adapters/agent/cells.mjs';

test('the first pass resumes a lapsed run from the stored state while a slow read goes on, and never takes a live one', async () => {
  const db = open(':memory:');
  for (const id of ['T-1', 'T-2']) db.upsertTicket({ id, source: 'test', title: 't', job: 'build', intent: 'open' });
  db.startRun({ id: 'T-1#1', ticket: 'T-1', job: 'build', lane: 'm', ttl: 60_000, owner: 'old-engine' });
  db.startRun({ id: 'T-2#1', ticket: 'T-2', job: 'build', lane: 'm', ttl: 60_000, owner: 'old-engine' });
  db.moveRun('T-1#1', ['running'], 'interrupted'); // the job of the old engine died with it
  // It failed on the other machine, the only other place the settings hold, so the rule leaves it this machine (adapters/agent/cells.mjs).
  db.kvJson(`${FAILED_AT}T-1#1`, [{ at: 'other', why: 'test' }]);
  const logs = [];
  let metered = 0;
  const slow = [];
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 3 }], slots: 3, ttl: 60_000, log: m => logs.push(m),
    remoteMeter: () => { metered++; return new Promise(ok => slow.push(setTimeout(ok, 6_000))); }, // a meter that answers after 6 s, past the 3 s call limit
    adapters: { agent: { remoteSlots: { slots: 1, repos: [] } } }, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  try {
    const t = Date.now();
    await ctl.tick();
    assert.ok(Date.now() - t < 10_000, 'the tick did not wait for the meter');
    assert.notEqual(db.run('T-1#1').owner, 'old-engine', 'the dead job was resumed');
    assert.equal(db.run('T-2#1').owner, 'old-engine', 'a run whose claim is alive is left to its job');
    const say = logs.filter(m => /^first job start or resume \d+ ms after the engine started/.test(m));
    assert.equal(say.length, 1, 'the first start is logged once');
    assert.match(say[0], /still running: meter/);
    await ctl.tick();
    assert.equal(metered, 1, 'the slow read is not made a second time while it runs');
    assert.equal(logs.filter(m => /^first job start/.test(m)).length, 1);
  } finally { slow.forEach(clearTimeout); await ctl.shutdown?.({ grace: 100 }); }
});

const MIN_GAP_MS = 10 * 60_000; // the gap a config sets with "minMinutes": 10

test('with no gap in the config a release is never held', () => {
  assert.equal(pace({ now: 1, lastAt: 0 }), 0);
});

test('an update waits only for the gap a config sets since the last one; an urgent release goes at once', () => {
  assert.equal(pace({ now: 5, lastAt: null }), 0);
  assert.equal(pace({ now: MIN_GAP_MS + 1, lastAt: 1, minGapMs: MIN_GAP_MS }), 0);
  assert.equal(pace({ now: 60_000, lastAt: 0, minGapMs: MIN_GAP_MS }), MIN_GAP_MS - 60_000, 'the wait is bound by the gap');
  assert.equal(pace({ now: 60_000, lastAt: 0, urgent: true, minGapMs: MIN_GAP_MS }), 0);
  assert.equal(urgentNote('fixes a thing\nUrgent: yes\n'), true);
  assert.equal(urgentNote('not urgent: yes'), false);
});

test('with a gap of ten minutes, five releases within it lead to at most two updates, and an urgent one goes at once', async () => {
  let now = 0, last = null, n = 0, urgent = false;
  const releaseAt = () => async () => ({ ok: true, json: async () => ({ tag_name: `v0.${n}.0`, body: urgent ? 'Urgent: yes' : '', assets: [{ name: `outcome-factory-0.${n}.0.tgz`, browser_download_url: 'https://x/a.tgz' }] }) });
  const installs = [];
  let current = '0.0.0';
  const check = async () => {
    const r = await update({ current, repo: 'o/r', fetchImpl: releaseAt(), exec: () => ({ status: 0, stdout: '', stderr: '' }), isGlobal: () => true, check: async () => null,
      hold: rel => pace({ now, lastAt: last, urgent: !!rel.urgent, minGapMs: MIN_GAP_MS }) });
    if (r.state === 'installed') { installs.push([now, r.version]); last = now; current = r.version; }
    return r;
  };
  for (let m = 0; m <= 10; m++) { // a release every 2 minutes, a check every 5
    now = m * 60_000;
    if (m % 2 === 0 && m > 0) n++;
    if (n === 0) n = 1;
    if (m % 5 === 0) await check();
  }
  assert.ok(installs.length <= 2, `${installs.length} updates`);
  assert.equal(installs[0][1], '0.1.0');
  urgent = true; n++; now += 60_000;
  assert.equal((await check()).state, 'installed', 'an urgent release is not held');
});

test('many slow reads share one budget: the first pass ends after about 3 s, not after their sum', async () => {
  const db = open(':memory:');
  const timers = [];
  const hub = i => new Proxy({ slug: `o/r${i}` }, { get: (t, k) => k in t ? t[k] : () => new Promise((ok, no) => timers.push(setTimeout(() => no(new Error('slow')), 1500))) });
  const hubs = [1, 2, 3, 4, 5, 6].map(hub);
  const ctl = createController(db, { lanes: [{ id: 'm', catchAll: true, slots: 1 }], slots: 1, ttl: 60_000, log: () => {},
    adapters: { githubs: hubs, github: hubs[0], agent: {} }, runbooks: { build: { id: 'build', steps: [] } }, code: {} });
  try {
    const t = Date.now();
    await ctl.tick();
    assert.ok(Date.now() - t < 5000, `the first pass took ${Date.now() - t} ms`);
  } finally { timers.forEach(clearTimeout); await ctl.shutdown?.({ grace: 100 }); }
});
