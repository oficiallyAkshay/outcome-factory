// A tracker is picked from one descriptor list (adapters/tracker/index.mjs): a new tracker file and one line in that list
// are all the engine, the fault counts and setup need to know it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEngine } from '../src/engine.mjs';
import { TRACKERS, trackerOf } from '../adapters/tracker/index.mjs';
import { connectorOf } from '../src/faults.mjs';
import { isTrackerLimit } from '../src/error-kind.mjs';

const fake = { kind: 'fake-board', connector: 'other', keyEnv: 'FAKE_BOARD_KEY', make: (config, { scope }) => ({ name: 'fake-board', stage: 'test', config, scope, async pull() { return []; } }) };

test('every listed tracker names its kind, connector, key and factory', () => {
  assert.deepEqual(TRACKERS.map(d => d.kind).sort(), ['github-issues', 'jira', 'linear']);
  for (const d of TRACKERS) assert.ok(d.connector && d.keyEnv && typeof d.make === 'function', d.kind);
  assert.equal(connectorOf('github-issues'), 'github');
  assert.equal(connectorOf('jira'), 'jira');
});

test('a fake tracker added to the list is the one the engine builds', async () => {
  TRACKERS.push(fake);
  try {
    assert.equal(trackerOf('fake-board'), fake);
    const e = await buildEngine({ adapters: { tracker: { kind: 'fake-board', team: 'FB' } }, db: '/nonexistent/x.db', runbooks: {} });
    assert.equal(e.adapters.tracker.name, 'fake-board');
    assert.equal(e.adapters.tracker.config.team, 'FB');
    assert.equal(isTrackerLimit(new Error('fake-board: rate limit, retry at 2026-01-01T00:00:00.000Z')), true);
  } finally { TRACKERS.pop(); }
  assert.equal(trackerOf('fake-board'), null);
});
