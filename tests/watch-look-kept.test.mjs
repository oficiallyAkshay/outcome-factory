// A watcher's look is never lost to the queue (live, 2026-12-13: a PostHog look made 21 findings, the engine withdrew it one second
// later in its apply step, and 20 findings stayed new with no question and no next look). A reorder never withdraws a look in its apply
// step; a look that ended part way leaves the rest new, and the next look asks every finding still new; a due look starts beside the
// slots, so a cancelled one still looks again at its next look.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { builtins } from '../src/steps.mjs';
import { recordFindings } from '../src/watch.mjs';

const HOUR = 3_600_000;
const BODY = '## Done when\n- No crash is seen for 30 days\n';
const lane = slots => ({ id: 'x', key: 'repo', values: ['x'], slots });
const until = async (fn, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };

function rig(db, apply, slots = 1) {
  const held = new Map();
  const code = {
    ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }),
    look: async () => ({ ok: true }),
    apply,
  };
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] },
    'posthog-watch': { id: 'posthog-watch', steps: [{ id: 'look', kind: 'code', run: 'look' }, { id: 'apply', kind: 'code', run: 'apply' }] } };
  const ctl = createController(db, { lanes: [lane(slots)], slots, runbooks, code, adapters: { agent: { finish: async () => {} } } });
  return { ctl, held };
}

test('a reorder while a watcher look is in its apply step does not withdraw the look', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t++ });
  db.upsertTicket({ id: 'W', source: 'test', job: 'posthog-watch', repo: 'x', outcome: 'W', body: BODY });
  db.upsertTicket({ id: 'B', source: 'test', repo: 'x' }); db.upsertTicket({ id: 'b1', source: 'test', job: 'build', repo: 'x', parent: 'B' });
  db.placeOutcome('W', { order: 0 }); db.placeOutcome('B', { order: 1 });
  const gates = new Map();
  const { ctl, held } = rig(db, async ({ ticket, run }) => {
    db.judgeLines(ticket.id, run, [{ line: 1, state: 'wait', next: db.now() + 4 * HOUR, value: '21 findings', method: 'fault reports' }]);
    await new Promise(ok => gates.set(ticket.id, ok)); // the questions reach the tracker
    return { verdict: 'wait', keepOpen: true };
  }, 2);
  await ctl.tick();
  assert.ok(await until(() => gates.has('W')), 'the look is in its apply step');
  const look = db.runsOf('W')[0].id;
  db.placeOutcome('B', { order: 0 }); db.placeOutcome('W', { order: 1 }); // the owner reorders the queue
  await ctl.tick();
  assert.equal(db.run(look).state, 'running', 'the look is not withdrawn');
  assert.equal(db.run(look).end_reason ?? null, null);
  gates.get('W')();
  assert.ok(await until(() => db.run(look).state === 'done'), 'the look ends done');
  for (const f of held.values()) f();
  await ctl.settle();
});

test('a cancelled look starts again at its next look, no more than 4 hours after the last finished look, with every slot full', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'W', source: 'test', job: 'posthog-watch', repo: 'x', outcome: 'W', body: BODY });
  db.upsertTicket({ id: 'B', source: 'test', repo: 'x' }); db.upsertTicket({ id: 'b1', source: 'test', job: 'build', repo: 'x', parent: 'B' });
  db.placeOutcome('B', { order: 0 }); db.placeOutcome('W', { order: 1 });
  const last = t;
  db.judgeLines('W', 'W#1', [{ line: 1, state: 'wait', next: last + 4 * HOUR, value: '21 findings', method: 'fault reports' }]); // the last finished look
  assert.ok(db.startRun({ id: 'W#2', ticket: 'W', job: 'posthog-watch', lane: 'x', ttl: 60_000, owner: 'test' }));
  assert.ok(db.moveRun('W#2', ['running'], 'cancelling', { reason: 'withdrawn' }));
  assert.ok(db.moveRun('W#2', ['cancelling'], 'cancelled'));
  const looked = [];
  const { ctl, held } = rig(db, async ({ ticket, run }) => { looked.push(db.now()); db.judgeLines(ticket.id, run, [{ line: 1, state: 'wait', next: db.now() + 4 * HOUR }]); return { verdict: 'wait', keepOpen: true }; });
  t += 1; await ctl.tick();
  assert.ok(await until(() => held.has('b1')), 'the build holds the one slot');
  assert.equal(looked.length, 0, 'no look before its next look');
  t = last + 4 * HOUR; await ctl.tick();
  assert.ok(await until(() => looked.length === 1), 'the look starts at its next look while the build holds the slot');
  assert.ok(looked[0] - last <= 4 * HOUR, 'no more than 4 hours after the last finished look');
  assert.equal(db.runsOf('b1')[0].state, 'running', 'the build keeps its slot');
  for (const f of held.values()) f();
  await ctl.settle();
});

// The apply step of a real look, with a tracker that fails after the first question: the look ends part way.
function watch() {
  let n = 0, room = Infinity;
  const tracker = { name: 'fake', create: async ({ title, body, parent, job, kind }) => { if (room-- <= 0) throw new Error('tracker down'); return { id: `N-${++n}`, title, body, parent, blockers: [], job: job ?? 'build', ...(kind ? { kind } : {}) }; } };
  const adapters = { tracker, github: { pr: async () => ({ state: 'open', checks: { failing: [], pending: [], cancelled: [] } }) } };
  const { code } = builtins(adapters);
  const db = open(':memory:');
  db.upsertTicket({ id: 'W', source: 's', job: 'review', intent: 'open', title: 'Watch the faults', body: BODY });
  db.upsertTicket({ id: 'F', source: 's', job: 'review', intent: 'open', title: 'Fix the watched faults', body: '## Done when\n- Each fault the owner picks is fixed\n' });
  let k = 0;
  const look = fps => ({ status: 'done', result: 'watching', verdict: 'wait', fixOutcome: 'F',
    lines: [{ line: 1, result: 'wait', next: 240, value: `${fps.length} faults`, method: 'fault reports' }],
    seen: fps.map(fp => ({ fingerprint: fp, measure: 1, title: `Fault ${fp}`, detail: 'seen once', state: '1.4.0' })) });
  return {
    db,
    room: v => { room = v; },
    apply: review => code['outcome.apply']({ db, run: `W#${++k}`, ticket: db.ticket('W'), step: {}, outputs: { review } }),
    look,
    asks: () => db.children('F').filter(x => x.kind === 'gate'),
    state: fp => db.findings('W').find(f => f.fingerprint === fp).state,
  };
}

test('a look that ends part way keeps the rest new; the next look asks every finding still new, once each, even ones it does not see', async () => {
  const w = watch();
  w.room(1); // the first question goes out, then the tracker fails: the look ends in its apply step
  await assert.rejects(w.apply(w.look(['crash-a', 'crash-b', 'crash-c'])), /tracker down/);
  const asked = w.asks().length;
  assert.equal(asked, 1, 'one question went out before the look ended');
  const left = ['crash-a', 'crash-b', 'crash-c'].filter(fp => w.state(fp) === 'new');
  assert.equal(left.length, 2, 'the finding asked is set asked; the other two stay new');
  // Before this fix a look set its findings asked only at its end: its first question is out, and the finding still reads new.
  const a = w.db.findings('W').find(f => f.fingerprint === 'crash-a');
  w.db.putFinding('W', { ...a, state: 'new' });
  // A finding a killed look kept but never asked, with no question at all.
  recordFindings(w.db, 'W', [{ fingerprint: 'crash-z', measure: 1, title: 'Fault crash-z', state: '1.4.0' }]);
  w.room(Infinity);
  await w.apply(w.look(['crash-d'])); // the next look sees only a new fault
  for (const fp of ['crash-a', 'crash-b', 'crash-c', 'crash-d', 'crash-z']) assert.equal(w.state(fp), 'asked', `${fp} is asked`);
  assert.equal(w.asks().length, 5, 'one question for each finding: none asked twice');
});

// An outcome's hourly proof line is looked at on time with every slot full (live, 2026-12-20: on a hot Mac with one slot, the
// outcome's review waited 27 minutes behind builds, no reading came for 93 minutes, and its line turned late).
test('a due Clock look of an outcome starts beside the full slots, and a reorder withdraws neither it nor the build', async () => {
  let t = 1e12;
  const db = open(':memory:', { now: () => t });
  const proof = 'Proof: Reach >= 3 readings; 3 days; the desk readings endpoint; Clock every 1 hours';
  db.upsertTicket({ id: 'G', source: 'test', job: 'review', repo: 'x', outcome: 'G', body: `## Done when\n- Metrics views\n  ${proof}\n- Post editor\n` });
  db.upsertTicket({ id: 'g1', source: 'test', job: 'build', repo: 'x', parent: 'G', line: 2 });
  db.upsertTicket({ id: 'G-s1', source: 'test', job: 'build', repo: 'x', parent: 'G', line: 1, intent: 'closed', title: 'Build line 1' }); // line 1 is filed
  db.placeOutcome('G', { order: 0 });
  const next = t + HOUR;
  db.judgeLines('G', 'G#1', [{ line: 1, state: 'wait', next, value: '1', method: 'readings' }]); // the last finished look
  const looked = [], gates = [];
  const held = new Map();
  const code = {
    ok: ctx => new Promise(ok => { held.set(ctx.ticket.id, () => ok({ ok: true })); }),
    look: () => { looked.push(db.now()); return new Promise(ok => gates.push(() => ok({ ok: true }))); },
  };
  const runbooks = { build: { id: 'build', steps: [{ id: 's', kind: 'code', run: 'ok' }] }, review: { id: 'review', steps: [{ id: 'look', kind: 'code', run: 'look' }] } };
  const ctl = createController(db, { lanes: [lane(1)], slots: 1, runbooks, code, adapters: { agent: { finish: async () => {} } } });
  await ctl.tick();
  assert.ok(await until(() => held.has('g1')), 'the build holds the one slot');
  assert.equal(looked.length, 0, 'no look before its next look');
  t = next; await ctl.tick();
  assert.ok(await until(() => looked.length === 1), 'the look starts at its next look while the build holds the slot');
  t += 60_000; await ctl.tick();
  assert.equal(db.runsOf('G').at(-1).state, 'running', 'the look is not withdrawn');
  assert.equal(db.runsOf('g1').at(-1).state, 'running', 'the build keeps its slot');
  for (const g of gates) g();
  for (const f of held.values()) f();
  await ctl.settle();
});
