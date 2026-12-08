import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { kindOf, runJob } from '../src/runner.mjs';
import { errorKind } from '../adapters/github.mjs';

const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });

test('one classifier: the runner and the github adapter give the same kind for the same short fault', () => {
  for (const text of ['GraphQL: Something went wrong while executing your query', 'linear: GraphQL error: internal server error',
    'Get "https://x": net/http: TLS handshake timeout', 'API rate limit exceeded', 'fatal: unable to access https://x: connection reset by peer']) {
    assert.equal(kindOf(new Error(text)), 'transient', text);
    assert.equal(errorKind(new Error(text)), 'transient', text);
  }
  for (const text of ['GraphQL: Could not resolve to a Repository with the name x', 'linear: GraphQL error: Entity not found']) {
    assert.equal(kindOf(new Error(text)), 'fatal', text);
    assert.equal(errorKind(new Error(text)), 'fatal', text);
  }
});

test('a local resource fault (locked or full database, full disk) is transient', () => {
  for (const e of [new Error('SQLITE_BUSY: database is locked'), new Error('database or disk is full'), Object.assign(new Error('write'), { code: 'ENOSPC' }),
    Object.assign(new Error('spawn'), { code: 'EMFILE' }), Object.assign(new Error('x'), { cause: { code: 'SQLITE_IOERR' } })])
    assert.equal(kindOf(e), 'transient', String(e.message));
});

test('a local resource fault in a step is rethrown, not failed: the run stays open for the next claim', async () => {
  const db = open(':memory:');
  try {
    const runbook = { id: 'x', steps: [{ id: 'a', kind: 'code', run: 'c' }] };
    await assert.rejects(runJob(db, { run: 'r', runbook, ticket: T('N-1', 'x'), code: { c: () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); } } }), e => e.code === 'ENOSPC');
    assert.notEqual(db.step('r', 'x/a')?.state, 'failed');
  } finally { db.close(); }
});

test('git lock contention is a short fault, so the step waits and retries', async () => {
  const { isShortFault, classify } = await import('../src/error-kind.mjs');
  for (const m of ["cannot lock ref 'refs/remotes/origin/main': Unable to create '/r/.git/refs/remotes/origin/main.lock': File exists.", 'error: could not lock config file /r/.git/config: File exists', "fatal: Unable to create '/r/.git/index.lock': File exists."]) {
    assert.ok(isShortFault(new Error(m)), m);
    assert.equal(classify(new Error(m)), 'transient');
  }
});
