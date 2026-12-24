// A part left undone is filed in a repository the engine has: the GitHub name of one becomes that key, an unknown name becomes the
// repository of the build that left it, and an engine-filed ticket already held for an unknown name is relabelled and starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { local } from '../adapters/tracker/local.mjs';
import { fileUndone } from '../src/build-findings.mjs';
import { unstick } from '../src/unstick.mjs';
import { layoutOf } from '../src/lanes.mjs';
import { ENGINE_ROLE } from '../src/filing-check.mjs';

const repoInfo = { 'outcome-factory-engine': { github: 'someone/outcome-factory' }, 'outcome-factory-app': { github: 'someone/outcome-factory-app' } };
const repos = Object.keys(repoInfo);

function setup() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'O-1', source: 'test', title: 'Goal', body: 'Goal\n\n## Done when\n- It works', job: 'review', intent: 'open' });
  db.upsertTicket({ id: 'B-1', source: 'test', title: 'Build it', parent: 'O-1', job: 'build', intent: 'open', repo: 'outcome-factory-app', line: 1 });
  return { db, adapters: { tracker: local({ db }), repos, repoInfo } };
}
const fileWith = async repo => {
  const { db, adapters } = setup();
  const [f] = await fileUndone(db, adapters, db.ticket('B-1'), [{ part: 'the rest', repo }]);
  return db.ticket(f.id).repo;
};

test('a part left undone filed with a GitHub name takes the key of that repository', async () => {
  assert.equal(await fileWith('outcome-factory'), 'outcome-factory-engine');
});

test('a part left undone filed with an unknown name takes the repository of its build', async () => {
  assert.equal(await fileWith('ghost'), 'outcome-factory-app');
});

test('an engine-filed ticket held for an unknown repository gets the right label and starts', async () => {
  const { db } = setup();
  const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
  db.upsertTicket({ id: 'K-1', source: 'test', title: 'Held', parent: 'O-1', repo: 'outcome-factory', labels: ['repo:outcome-factory'], roles: [ENGINE_ROLE], intent: 'open' });
  await unstick(db, L, {}, { repos, repoInfo });
  assert.equal(db.ticket('K-1').repo, 'outcome-factory-engine');
  assert.equal(db.alarms().some(a => a.key === 'unknownrepo:K-1'), false);
});

test('replay of a stopped report step: a ticket with a job in a repository the engine does not list is held, with no question', async () => {
  const { db } = setup();
  const L = layoutOf([{ id: 'oss', slots: 3, mode: 'live' }], 3, []);
  db.upsertTicket({ id: 'R-1', source: 'test', title: 'Report', parent: 'O-1', repo: 'gone-app', labels: ['repo:gone-app'], job: 'report', intent: 'open' });
  await unstick(db, L, {}, { repos, repoInfo });
  const { holdReason } = await import('../src/router.mjs');
  const why = holdReason(db, db.ticket('R-1'));
  assert.equal(why.code, 'unknownrepo');
  assert.match(why.text, /gone-app is no repository of the engine/);
  assert.equal(db.openQuestionIds().length, 0);
});
