// Every door that changes state (the app's routes, the command line, the stray sweep) appends one typed event, and the controller
// applies it: the doors write no rows beside it, and a paused engine still applies the owner's commands.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { createController } from '../src/controller.mjs';
import { claim, release } from '../src/claim.mjs';

const bin = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
const lanes = [{ id: 'main', catchAll: true, slots: 1 }];
const serve = async db => { const srv = createApi(db, { token: 's' }).listen(0); await new Promise(r => srv.once('listening', r)); return { srv, base: `http://127.0.0.1:${srv.address().port}` }; };

test('a paused engine applies the owner commands and reads nothing else', async () => {
  const db = open();
  db.upsertTicket({ id: 'W-1', source: 't', job: 'build' });
  db.startRun({ id: 'W-1#1', ticket: 'W-1', job: 'build' });
  db.moveRun('W-1#1', ['running'], 'waiting');
  db.upsertTicket({ id: 'S-1', source: 't', job: 'build' });
  db.startRun({ id: 'S-1#1', ticket: 'S-1', job: 'build' });
  db.moveRun('S-1#1', ['running'], 'failed'); db.refreshStage('S-1');
  db.addEvent({ key: 'c1', source: 'ui', type: 'cancel', ticket: 'W-1', payload: { run: 'W-1#1' } });
  db.addEvent({ key: 'r1', source: 'ui', type: 'restart', ticket: 'S-1' });
  db.addEvent({ key: 'g1', source: 'ui', type: 'goal', ticket: 'G-1', payload: { text: 'A goal', repo: null } });
  db.addEvent({ key: 'n1', source: 'ui', type: 'note', ticket: 'W-1', payload: { text: 'hello' } });
  const c = createController(db, { lanes, slots: 1, paused: true });
  await c.tick(); await c.settle();
  assert.equal(db.run('W-1#1').state, 'cancelled');
  assert.equal(db.ticket('S-1').stage, 'ready');
  assert.equal(db.ticket('G-1').title, 'A goal');
  assert.deepEqual(db.pendingEvents().map(e => e.key), ['n1'], 'a note waits for the engine to run again');
});

test('a door that refuses a request appends no event', async () => {
  const db = open();
  db.upsertTicket({ id: 'D-1', source: 't', job: 'build' });
  db.setIntent('D-1', 'closed');
  db.startRun({ id: 'D-1#1', ticket: 'D-1', job: 'build' }); db.moveRun('D-1#1', ['running'], 'done');
  const { srv, base } = await serve(db);
  const post = path => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer s' }, body: '{}' });
  assert.equal((await post('/api/runs/D-1%231/cancel')).status, 409, 'an ended run');
  assert.equal((await post('/api/runs/NO/cancel')).status, 404);
  assert.equal((await post('/api/tickets/D-1/restart')).status, 409);
  assert.equal((await post('/api/goals')).status, 400, 'no text');
  assert.equal(db.pendingEvents().length, 0);
  srv.close();
});

test('a serving engine receives the command line request through its API; with none serving the command only appends the event', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-doors-'));
  const config = join(dir, 'outcome-factory.json');
  writeFileSync(config, JSON.stringify({ db: 'work.db' }));
  const home = join(dir, 'home');
  const run = (...args) => promisify(execFile)(process.execPath, ['--no-warnings', bin, ...args, '--config', config], { env: { ...process.env, OF_HOME: home } });
  const db = open(join(dir, 'work.db'));
  const { srv, base } = await serve(db);
  claim({ home, port: srv.address().port, version: 'test', token: 's' });
  try {
    await run('goal', 'Ship it');
    assert.deepEqual(db.pendingEvents().map(e => [e.type, e.source]), [['goal', 'ui']], 'the engine, not the command, appended it');
  } finally { release({ home }); srv.close(); }
  await run('goal', 'Another');
  assert.deepEqual(db.pendingEvents().map(e => [e.type, e.source, e.ticket]), [['goal', 'ui', 'G-1'], ['goal', 'cli', 'G-2']], 'ids count the goals still waiting');
  db.close();
});

test('no GET route writes: every table reads the same after every route has answered', async () => {
  const db = open();
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'goal', body: 'Done when:\n- [ ] it works', job: 'review', repo: 'web', intent: 'open' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', parent: 'G-1', job: 'build', repo: 'web', blockers: ['G-1'], intent: 'open' });
  db.startRun({ id: 'G-1-1#1', ticket: 'G-1-1', job: 'build', lane: 'main' });
  db.setStep('G-1-1#1', 's', 'waiting', { retryAt: 5, until: { kind: 'time', at: 5 } });
  db.addEntry({ ticket: 'G-1', kind: 'question', round: 1, key: 'q1', body: { text: 'Which?' } });
  db.addEntry({ ticket: 'G-1', kind: 'finding', key: 'billing:web:1', body: { repo: 'web', error: 'billing' } });
  db.alarm({ key: 'billing:web:1', ticket: 'G-1', text: 'billing' });
  db.keepLesson({ text: 'a lesson long enough', source: 'planner' });
  db.kv('tracker:pull', JSON.stringify({ failures: 1, at: 1, error: 'x' }));
  const { srv, base } = await serve(db);
  const dump = () => JSON.stringify(['tickets', 'runs', 'steps', 'entries', 'events', 'meta', 'intake', 'alarms', 'lessons', 'lines', 'outcomes', 'blobs'].map(t => db.raw.prepare(`SELECT * FROM ${t}`).all()));
  const before = dump();
  const paths = srv.routes.filter(r => r.method === 'GET' && !r.path.startsWith('/hooks') && r.path !== '/api/stream').map(r => r.path
    .replace(':id', 'G-1').replace(':hash', 'abc')).map(p => (p === '/api/metrics' ? '/api/metrics?ticket=G-1' : p));
  for (const p of [...paths, '/api/tickets/G-1-1', '/api/tickets/G-1-1/why']) await (await fetch(`${base}${p}`, { headers: { authorization: 'Bearer s' } })).text();
  assert.equal(dump(), before);
  srv.close();
});
