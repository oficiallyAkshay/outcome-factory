// A fix for an alarm the engine raises goes to the engine repository with no question; an alarm of a finished ticket is cleared;
// the repository question always offers the engine repository when other tickets of the outcome use it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { actOnAlarms } from '../src/alarm-fix.mjs';
import { FIXES, writeFix } from '../src/fixes.mjs';
import { unstick } from '../src/unstick.mjs';
import { layoutOf } from '../src/lanes.mjs';

const repoInfo = { 'engine-key': { github: 'someone/outcome-factory' }, web: { github: 'someone/web' } };
function board() {
  const db = open(':memory:', { now: () => 1_000_000_000 });
  const tracker = local({ db }), adapters = { tracker, repos: Object.keys(repoInfo), repoInfo };
  db.upsertTicket({ id: 'P', source: 'local', title: 'Outcome', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'W', source: 'local', title: 'Work', parent: 'P', job: 'build', intent: 'open', repo: 'web' });
  return { db, adapters, run: () => actOnAlarms(db, adapters, { into: { under: 'P' }, bootAt: 0 }) };
}
const raise = (db, ticket, key = 'stuck:a') => db.alarm({ key, ticket, text: 'it is stuck', cause: 'merge' });

test('a repeating alarm files its fix ticket with the engine repository and asks no question', async () => {
  const b = board();
  for (let i = 0; i < 3; i++) raise(b.db, 'W');
  const [id] = await b.run();
  assert.equal(b.db.ticket(id).repo, 'engine-key');
  assert.equal(b.db.openQuestionIds().length, 0);
});

test('an unreadable proof source takes the repository of the work that serves the line, else the engine repository', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'W2', source: 'local', title: 'Work two', parent: 'P', job: 'build', intent: 'open', repo: 'web', line: 2 });
  const f = line => ({ outcome: 'P', l: { line, text: 'Reads fine' }, run: 'r', cause: 'c', machine: 'engine Mac', reason: 'x' });
  assert.equal(FIXES.unread.repo(f(2), b.adapters, b.db), 'web');
  assert.equal(FIXES.unread.repo(f(5), b.adapters, b.db), 'engine-key');
  const { id } = await writeFix(b.db, b.adapters, 'unread', f(5));
  assert.equal(b.db.ticket(id).repo, 'engine-key');
});

test('a repeating alarm of a done ticket is cleared and files nothing', async () => {
  const b = board();
  b.db.upsertTicket({ id: 'X', source: 'local', title: 'X', parent: 'P', job: 'build', intent: 'closed' });
  for (let i = 0; i < 5; i++) raise(b.db, 'X', 'stuck:x');
  assert.deepEqual(await b.run(), []);
  assert.ok(!b.db.alarms().some(a => a.key === 'stuck:x'), 'the alarm is cleared');
  assert.equal(b.db.tickets().filter(t => /^Fix the recurring/.test(t.title ?? '')).length, 0);
});

test('the repository question for an outcome with engine tickets offers the engine repository', async () => {
  const names = ['aa', 'bb', 'cc', 'outcome-factory-engine', 'zz'];
  const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
  const db = open();
  const add = (id, parent, extra = {}) => db.upsertTicket({ id, parent, source: 'local', title: id, job: 'build', blockers: [], ...extra });
  add('O', null, { job: 'review', labels: ['stream:oss'] });
  add('O-1', 'O', { repo: 'outcome-factory-engine' }); add('O-2', 'O', { repo: 'zz' });
  add('O-3', 'O', { title: 'Touch aa, bb and cc' });
  await unstick(db, L, { repoInfo: { 'outcome-factory-engine': { github: 'someone/outcome-factory' } } }, { repos: names });
  const labels = db.openQuestion('O-3').body.choices.map(c => c.label);
  assert.ok(labels.includes('outcome-factory-engine'), labels.join(','));
});
