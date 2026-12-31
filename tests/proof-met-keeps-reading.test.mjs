// A met line with a clock and a source code reads is read again on its clock until its outcome closes: each reading is a check-in, the
// line stays met, a miss files nothing, and an agent-read source is never read again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { open } from '../src/db.mjs';
import { createController } from '../src/controller.mjs';
import { createApi } from '../src/api.mjs';
import { builtins } from '../src/steps.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { parseResult } from '../adapters/agent/result.mjs';
import { PROOF_JOB, PROOF_RUNBOOK } from '../src/proof-read.mjs';
import { filed } from './fixtures/filed.mjs';
import { typedProof } from './fixtures/proof.mjs';

const MIN = 60_000, T0 = Date.UTC(2026, 11, 22, 15);
const LINES = '## Done when\n- The newest backup is at most 4 hours old [backup]\n- The desk reads 3 pages [pages]\n- The release notes are written [notes]';
const BACKUP = file => typedProof({ target: { comparison: '>=', number: 10, unit: 'percent' }, trigger: { type: 'clock', every: 5, unit: 'minutes' },
  source: { type: 'command', command: `cat ${file}`, read: 'the free disk percent', select: 'number' }, readOn: 'engine Mac' });
const PAGES = typedProof({ target: { comparison: '>=', number: 3, unit: 'count' }, source: { type: 'judged-text', text: 'the desk page', question: 'How many pages?' } });
const NOTES = typedProof({ target: { comparison: '>=', number: 1, unit: 'count' }, trigger: { type: 'clock', every: 1, unit: 'days' }, source: { type: 'command', command: 'false', read: 'never met', select: 'number' }, readOn: 'engine Mac' });
const REVIEW = { id: 'review', steps: [{ id: 'wait', kind: 'wait', until: 'never' }] };

async function world() {
  const clock = { now: T0 }, dir = mkdtempSync(join(tmpdir(), 'keep-')), file = join(dir, 'free');
  writeFileSync(file, '42');
  const db = open(':memory:', { now: () => clock.now });
  db.upsertTicket({ id: 'G', source: 's', job: 'review', intent: 'open', title: 'Backups', body: LINES });
  [BACKUP(file), PAGES, NOTES].forEach((p, i) => db.setTypedProof('G', i + 1, p));
  filed(db, 'G');
  const calls = [];
  const adapters = { tracker: local({ db }), agent: { run: async a => { calls.push(a); return { ...parseResult(`RESULT: ${JSON.stringify({ status: 'done', result: 'read', checkIns: a.outputs.due.proofs.map(p => ({ line: p.line, value: 5 })) })}`), proof: { sessionId: `s${calls.length}`, turns: 2 } }; } } };
  const { code, waits } = builtins(adapters);
  const c = createController(db, { lanes: [{ id: 'main', catchAll: true, slots: 2, mode: 'live' }], slots: 2, runbooks: { [PROOF_JOB]: structuredClone(PROOF_RUNBOOK), review: REVIEW }, code, waits: { ...waits, never: async () => false }, adapters, log: () => {} });
  const srv = createApi(db, { tracker: adapters.tracker }).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const pass = async (n = 3) => { for (let i = 0; i < n; i++) { await c.tick(); await c.settle(); } clock.now += 6 * MIN; };
  return { db, clock, calls, file, pass, srv, c, base: `http://127.0.0.1:${srv.address().port}` };
}
const values = (db, line) => db.checkIns('G', line).filter(c => c.value != null).map(c => c.value);

test('a met clock line is read again and stays met on a miss, files nothing, and its new check-ins reach the API', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass(); await w.pass(); await w.pass();
  assert.equal(w.db.lines('G')[0].state, 'met');
  assert.ok(values(w.db, 1).length && values(w.db, 1).every(v => v === 42));
  const tickets = w.db.tickets().length;
  writeFileSync(w.file, '3'); // the limit is missed after the line is met
  await w.pass(); await w.pass();
  assert.ok(values(w.db, 1).includes(3), `a later reading is stored: ${values(w.db, 1)}`);
  assert.equal(w.db.lines('G')[0].state, 'met', 'a miss never reopens the line');
  assert.equal(w.db.tickets().length, tickets, 'a miss files no ticket');
  const body = await (await fetch(`${w.base}/api/tickets/G`)).json();
  const line = body.lines.find(l => l.line === 1);
  assert.equal(line.typedProof.state, 'met');
  assert.ok(line.typedProof.checkIns.map(c => c.value).includes(3), 'the chart gets the later check-in');
});

test('no met line is read after its outcome closes', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass(); await w.pass(); await w.pass();
  assert.equal(w.db.lines('G')[0].state, 'met');
  const before = values(w.db, 1).length;
  w.db.setIntent('G', 'closed');
  writeFileSync(w.file, '3');
  await w.pass(); await w.pass();
  assert.equal(values(w.db, 1).length, before);
});

test('a met line whose source an agent reads is not read again', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  for (let i = 0; i < 4 && w.db.lines('G')[1].state !== 'met'; i++) { await w.pass(); w.clock.now += 61 * MIN; }
  assert.equal(w.db.lines('G')[1].state, 'met');
  const reads = values(w.db, 2).length, runs = w.calls.length;
  for (let i = 0; i < 3; i++) { await w.pass(); w.clock.now += 61 * MIN; }
  assert.equal(values(w.db, 2).length, reads);
  assert.equal(w.calls.length, runs, 'no agent run is spent');
});

test('a paused work stream skips the re-reading of a met line, and it resumes with the stream', async t => {
  const w = await world();
  t.after(() => w.srv.close());
  await w.pass(); await w.pass(); await w.pass();
  assert.equal(w.db.lines('G')[0].state, 'met');
  w.c.configure({ lanes: [{ id: 'main', catchAll: true, slots: 0, mode: 'live' }], slots: 0 });
  const before = values(w.db, 1).length;
  writeFileSync(w.file, '3');
  await w.pass(); await w.pass(); await w.pass();
  assert.equal(values(w.db, 1).length, before, 'a stream with no slot reads nothing');
  w.c.configure({ lanes: [{ id: 'main', catchAll: true, slots: 2, mode: 'live' }], slots: 2 });
  await w.pass(); await w.pass(); await w.pass();
  assert.ok(values(w.db, 1).length > before, 'the reading goes on when the stream runs again');
  assert.equal(w.db.lines('G')[0].state, 'met');
});
