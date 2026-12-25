// With a tracker other than the local board connected, the board holds only that tracker's tickets: every door makes a ticket with a
// tracker id or is refused, a board copy stored earlier is filed in the tracker once and closed, and a tracker that cannot be reached
// stores nothing. With the local board alone, every door works as before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { createApi } from '../src/api.mjs';
import { claim, release } from '../src/claim.mjs';
import { holdReason } from '../src/router.mjs';
import { fileOffTracker } from '../src/off-tracker.mjs';
import { pullAndTick } from '../src/intake.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));

// A Linear stand-in: a keyed create (the same key gives the same issue, as Linear's does), and a switch that makes it unreachable.
function fakeLinear() {
  const byKey = new Map(), made = [];
  let down = null;
  return {
    name: 'linear', parentJob: 'review', defaultJob: 'build', made,
    down(reason) { down = reason; },
    async pull() { return []; },
    async create(spec) {
      if (down) throw new Error(down);
      if (byKey.has(spec.key)) return byKey.get(spec.key);
      const t = { id: `OSS-${made.length + 1}`, source: 'linear', title: spec.title, body: spec.body ?? null, parent: spec.parent ?? null, job: spec.job ?? null, kind: spec.kind ?? 'work', repo: spec.repo ?? null };
      made.push(spec); byKey.set(spec.key, t);
      return t;
    },
  };
}

async function serve(db, tracker) {
  const srv = createApi(db, { token: 's', tracker }).listen(0);
  await new Promise(r => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer s', ...headers }, body: JSON.stringify(body) });
  return { srv, post };
}

const cli = (home, config, ...args) => promisify(execFile)(process.execPath, ['--no-warnings', bin, ...args, '--config', config], { env: { ...process.env, OF_HOME: home } })
  .then(r => ({ code: 0, out: r.stdout }), e => ({ code: e.code, out: `${e.stdout}${e.stderr}` }));

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'of-tracker-only-'));
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'work.db' }));
  return { dir, config, home: join(dir, 'home'), file: join(dir, 'work.db') };
}

test('with Linear connected, each door makes a ticket with a Linear id or is refused, and the board never holds one without', async () => {
  const { config, home, file } = scratch();
  const db = open(file), tracker = fakeLinear();
  db.setTracker('linear');
  const { srv, post } = await serve(db, tracker);
  const doors = [
    ['POST /api/events', async () => {
      const r = await post('/api/events', { type: 'ticket.upsert', key: 'weekly-log', payload: { id: 'DL-b1', title: 'A log pass' } });
      return { status: r.status, body: await r.json() };
    }],
    ['POST /api/goals', async () => { const r = await post('/api/goals', { text: 'Ship the dark mode' }); return { status: r.status, body: await r.json() }; }],
    ['the goal command', async () => {
      claim({ home, port: srv.address().port, version: 'test', token: 's' });
      try { return await cli(home, config, 'goal', 'Ship the light mode'); } finally { release({ home }); }
    }],
    ['upsertTicket', async () => { try { db.upsertTicket({ id: 'U-1', source: 'ui', title: 'x' }); return { stored: true }; } catch (e) { return { error: e.message, code: e.code }; } }],
  ];
  const seen = {};
  try { for (const [door, go] of doors) seen[door] = await go(); } finally { srv.close(); }
  assert.equal(seen['POST /api/events'].status, 409);
  assert.equal(seen['POST /api/events'].body.code, 'not_in_tracker');
  assert.match(seen['POST /api/events'].body.error, /POST \/api\/filing/);
  assert.equal(seen['POST /api/goals'].status, 201);
  assert.equal(seen['POST /api/goals'].body.id, 'OSS-1');
  assert.equal(seen['the goal command'].code, 0, seen['the goal command'].out);
  assert.match(seen['the goal command'].out, /OSS-2/);
  assert.equal(seen.upsertTicket.code, 'not_in_tracker');
  assert.deepEqual(db.tickets().map(t => [t.id, t.source]).sort(), [['OSS-1', 'linear'], ['OSS-2', 'linear']]);
  assert.deepEqual(db.pendingEvents(), [], 'no door left an event that makes a ticket later');
  assert.equal(tracker.made.length, 2);
  // With no engine serving, the goal command cannot file in Linear first: it refuses and stores nothing.
  const offline = await cli(home, config, 'goal', 'Ship it later');
  assert.notEqual(offline.code, 0);
  assert.match(offline.out, /filed in linear first/);
  assert.deepEqual([db.tickets().length, db.pendingEvents().length], [2, 0]);
  db.close();
});

test('a start on a database with an open engine-only ticket files it in the tracker once and closes the board copy', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'An outcome', body: '## Done when\n- [ ] it works', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'DL-a1', source: 'ui', parent: 'G-1', title: 'A log pass', job: 'build', repo: 'desk', line: 1, intent: 'open' });
  db.upsertTicket({ id: 'DL-a0', source: 'ui', title: 'An old one', job: 'build', intent: 'open' });
  db.setIntent('DL-a0', 'closed');
  db.startRun({ id: 'DL-a1#1', ticket: 'DL-a1', job: 'build' });
  db.addEntry({ ticket: 'DL-a1', kind: 'question', round: 1, key: 'q1', body: { text: 'Which route first?' } });
  db.setTracker('linear');
  assert.equal(holdReason(db, db.ticket('G-1')).code, 'tracker', 'it starts nothing while it waits for the check');
  const tracker = fakeLinear();
  const first = await fileOffTracker(db, tracker, { prefix: 'of/' });
  assert.deepEqual(first, [{ from: 'G-1', to: 'OSS-1' }, { from: 'DL-a1', to: 'OSS-2' }]);
  assert.equal(tracker.made[1].parent, 'OSS-1', 'the child goes under the parent\'s new ticket');
  assert.ok(tracker.made[1].body.includes(`Branch: ${branchFor('DL-a1')}.`));
  assert.match(tracker.made[1].body, /Open question: Which route first\?/);
  assert.deepEqual([db.ticket('OSS-2').parent, db.ticket('OSS-2').line, db.ticket('OSS-2').source], ['OSS-1', 1, 'linear']);
  assert.equal(db.ticket('DL-a1').intent, 'cancelled');
  assert.match(db.entries('DL-a1', 'finding').find(e => e.key === 'moved:DL-a1').body.text, /OSS-2/);
  assert.equal(db.ticket('DL-a0').intent, 'closed', 'a closed one stays as history');
  // A second start, and the check after a tracker read, file nothing.
  assert.deepEqual(await fileOffTracker(db, tracker, { prefix: 'of/' }), []);
  await pullAndTick({ cfg: {}, db, adapters: { tracker }, ctl: { tick: async () => 0 } }, { warn: () => {} });
  assert.equal(tracker.made.length, 2);
});

test('a board copy the tracker refuses raises one alarm that names it and the reason', async () => {
  const db = open();
  db.upsertTicket({ id: 'DL-c1', source: 'ui', title: 'A log pass', job: 'build', intent: 'open' });
  db.setTracker('linear');
  const tracker = fakeLinear();
  tracker.down('linear: Argument Validation Error');
  assert.deepEqual(await fileOffTracker(db, tracker), [{ from: 'DL-c1', error: 'linear: Argument Validation Error' }]);
  assert.deepEqual(await fileOffTracker(db, tracker), [], 'it waits before it tries again');
  const alarms = db.raw.prepare("SELECT key, text, count FROM alarms WHERE count > 0").all();
  assert.equal(alarms.length, 1);
  assert.match(alarms[0].text, /DL-c1.*Argument Validation Error/);
  assert.equal(db.ticket('DL-c1').intent, 'open');
});

test('with the tracker down a new goal is refused with the reason and nothing is stored; the same goal sent again later is filed once', async () => {
  const db = open(), tracker = fakeLinear();
  db.setTracker('linear');
  const { srv, post } = await serve(db, tracker);
  try {
    tracker.down('connect ECONNREFUSED');
    const send = () => post('/api/goals', { text: 'Ship the dark mode' }, { 'idempotency-key': 'goal-7' });
    const refused = await send();
    assert.equal(refused.status, 502);
    assert.match((await refused.json()).error, /ECONNREFUSED.*nothing is stored|nothing is stored.*ECONNREFUSED/);
    assert.deepEqual([db.tickets().length, db.pendingEvents().length, db.event('goal:key:goal-7')], [0, 0, undefined]);
    tracker.down(null);
    const filed = await send();
    assert.equal(filed.status, 201);
    const again = await send();
    assert.equal(again.status, 200);
    assert.equal((await again.json()).id, (await filed.json()).id);
    assert.equal(tracker.made.length, 1);
    assert.deepEqual(db.tickets().map(t => [t.id, t.source, t.job]), [['OSS-1', 'linear', 'review']]);
  } finally { srv.close(); }
});

test('with only the local board, every door works as before', async () => {
  const { config, home, file } = scratch();
  const db = open(file);
  db.setTracker('local');
  assert.equal(db.tracker(), null);
  const { srv, post } = await serve(db, null);
  try {
    assert.equal((await post('/api/events', { type: 'ticket.upsert', key: 'k1', payload: { id: 'DL-1', title: 'A log pass' } })).status, 201);
    const g = await post('/api/goals', { text: 'Ship it' });
    assert.deepEqual([g.status, (await g.json()).id], [201, 'G-1']);
  } finally { srv.close(); }
  db.upsertTicket({ id: 'U-1', source: 'ui', title: 'x', job: 'build' });
  assert.equal(holdReason(db, db.ticket('U-1'))?.code === 'tracker', false);
  const offline = await cli(home, config, 'goal', 'Another');
  assert.equal(offline.code, 0, offline.out);
  assert.deepEqual(db.pendingEvents().map(e => e.type), ['ticket.upsert', 'goal', 'goal']);
  assert.deepEqual(await fileOffTracker(db, { name: 'local', create: async () => { throw new Error('never'); } }), []);
  db.close();
});

test('a goal filed through POST /api/goals picks the team with most open outcomes of its work stream', async () => {
  const db = open(), tracker = fakeLinear();
  db.setTracker('linear');
  const mk = (id, team, intent) => db.upsertTicket({ id, source: 'linear', team, title: `Parent: ${id}`, body: '## Done when\n\n- Done\n      It is done.\n', job: 'review', intent, labels: ['stream:web'], repo: 'r' });
  mk('AAA-1', 'AAA', 'closed'); mk('AAA-2', 'AAA', 'closed'); mk('BBB-1', 'BBB', 'open');
  const srv = createApi(db, { token: 's', tracker, lanes: [{ id: 'web', slots: 1 }, { id: 'main', catchAll: true, slots: 1 }] }).listen(0);
  await new Promise(r => srv.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/goals`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: JSON.stringify({ text: 'Ship the dark mode', stream: 'web' }) });
    assert.equal(r.status, 201, await r.clone().text());
    assert.equal(tracker.made.at(-1).teamFrom, 'BBB');
  } finally { srv.close(); }
});
