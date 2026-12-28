// `chats check cases`: listed cases with no passing test in a place they must run (src/chats-cases.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { casesCount } from '../src/chats-cases.mjs';

const NOW = Date.parse('2027-01-10T12:00:00Z'), A = 'a'.repeat(40), E = 'e'.repeat(40);
const LIST = [{ id: 'open', places: ['desktop', 'phone'] }, { id: 'stop', places: ['desktop'] }];
const deps = (results, o = {}) => ({
  run: async () => 'run' in o ? o.run : { id: 1, updated_at: '2027-01-10T00:00:00Z' },
  result: async () => o.text ?? JSON.stringify({ app: A, engine: E, results }),
  changed: async w => o.changed === w,
});
const count = (results, o, list = LIST) => casesCount({ list, deps: deps(results, o), now: NOW });
const pass = [{ case: 'open', place: 'desktop', status: 'passed' }, { case: 'open', place: 'phone', status: 'passed' }, { case: 'stop', place: 'desktop', status: 'passed' }];

test('all passing gives 0', async () => assert.equal((await count(pass)).count, 0));
test('a missing case adds 1', async () => {
  const r = await count(pass.slice(0, 2));
  assert.equal(r.count, 1); assert.deepEqual(r.why, ['stop desktop: no test']);
});
test('a skipped case adds 1', async () => {
  const r = await count([...pass.slice(0, 2), { case: 'stop', place: 'desktop', status: 'skipped' }]);
  assert.deepEqual(r.why, ['stop desktop: a skipped test']);
});
test('a failed case adds 1, and a place with no test adds 1 more', async () => {
  const r = await count([{ case: 'open', place: 'desktop', status: 'failed' }, pass[2]]);
  assert.equal(r.count, 2);
});
test('no run, an old run, an unreadable file and an empty list give no number', async () => {
  await assert.rejects(count(pass, { run: null }), /no finished run/);
  await assert.rejects(count(pass, { run: { id: 1, updated_at: '2027-01-07T00:00:00Z' } }), /older than 2 days/);
  await assert.rejects(count(pass, { text: 'not json' }), /cannot be read/);
  await assert.rejects(count(pass, {}, []), /empty/);
});
test('a run on older chat code of either repository gives no number', async () => {
  await assert.rejects(count(pass, { changed: 'app' }), /app changed/);
  await assert.rejects(count(pass, { changed: 'engine' }), /engine changed/);
});
