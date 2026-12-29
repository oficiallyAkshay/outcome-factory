// `chats check cases`: cases with no passing test in a place they must run (src/chats-cases.mjs).
// The result file has the shape the app's chat-cases workflow writes (scripts/chat-results.mjs of the app): { commits, pass, fail, skipped, rows }.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { casesCount, defaultAppRepo, CHAT_CODE } from '../src/chats-cases.mjs';

const NOW = Date.parse('2027-01-10T12:00:00Z'), A = 'a'.repeat(40), E = 'e'.repeat(40);
const row = (key, place, result) => ({ key, place, result });
// Every case has the in-process place "dom" and its own places, as the app's runner writes them.
const GOOD = [
  row('open', 'dom', 'pass'), row('open', 'chrome', 'pass'), row('open', 'webkit', 'pass'),
  row('stop', 'dom', 'pass'), row('stop', 'chrome', 'pass'),
];
const deps = (rows, o = {}) => ({
  run: async () => 'run' in o ? o.run : { id: 1, updated_at: '2027-01-10T00:00:00Z' },
  result: async () => o.text ?? JSON.stringify({ commits: { app: A, engine: E }, rows }),
  changed: async w => o.changed === w,
});
const count = (rows, o) => casesCount({ deps: deps(rows, o), now: NOW });

test('all passing gives 0', async () => assert.equal((await count(GOOD)).count, 0));
test('a skipped place adds 1 and a failed place adds 1', async () => {
  const r = await count([row('open', 'dom', 'pass'), row('open', 'chrome', 'skipped'), row('open', 'webkit', 'fail'), ...GOOD.slice(3)]);
  assert.equal(r.count, 2); assert.deepEqual(r.why, ['open chrome: a skipped test', 'open webkit: a failed test']);
});
test('the dom place alone never makes a case count', async () => {
  const r = await count([...GOOD.slice(0, 3), row('stop', 'dom', 'skipped'), row('stop', 'chrome', 'pass')]);
  assert.equal(r.count, 0);
});
test('no run, an old run, an unreadable file and a file with no case give no number', async () => {
  await assert.rejects(count(GOOD, { run: null }), /no finished run/);
  await assert.rejects(count(GOOD, { run: { id: 1, updated_at: '2027-01-07T00:00:00Z' } }), /older than 2 days/);
  await assert.rejects(count(GOOD, { text: 'not json' }), /cannot be read/);
  await assert.rejects(count([]), /list of cases is empty/);
  await assert.rejects(count([row('x', 'dom', 'pass')]), /list of cases is empty/);
  await assert.rejects(count(GOOD, { text: JSON.stringify({ commits: { app: A, engine: E } }) }), /no rows/);
  await assert.rejects(count(GOOD, { text: JSON.stringify({ commits: { app: A, engine: 'unknown' }, rows: GOOD }) }), /no engine commit/);
});
test('a run on older chat code of either repository gives no number', async () => {
  await assert.rejects(count(GOOD, { changed: 'app' }), /app changed/);
  await assert.rejects(count(GOOD, { changed: 'engine' }), /engine changed/);
});
test('the app repository defaults to the engine repository name with -web, under the same owner', () => {
  assert.equal(defaultAppRepo('some-owner/engine-repo'), 'some-owner/engine-repo-web');
  assert.equal(defaultAppRepo(null), null);
});
test('only chat code counts as a change: a test or a doc with chat in its name does not', () => {
  assert.equal(CHAT_CODE.test('tests/proof-chat-actions.test.mjs'), false);
  assert.equal(CHAT_CODE.test('docs/reference/chats.md'), false);
  assert.equal(CHAT_CODE.test('src/chat-service.mjs'), true);
  assert.equal(CHAT_CODE.test('web/chatpanel.js'), true);
});
