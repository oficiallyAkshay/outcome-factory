import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { kindOf, runJob } from '../src/runner.mjs';

const T = (id, job) => ({ id, source: 'test', job, outcome: 'a' });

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

test('only a lost login holds a step as an outage: a 401 or its words; a 403 is a refusal that takes the normal ladder', async () => {
  const { isServerFault, classify } = await import('../src/error-kind.mjs');
  for (const e of [Object.assign(new Error('x'), { status: 401 }), new Error("fatal: Authentication failed for 'https://github.com/o/r.git/'"), new Error('gh: Bad credentials (HTTP 401)')])
    assert.ok(isServerFault(e), e.message);
  for (const e of [Object.assign(new Error('forbidden: team'), { status: 403 }), new Error('gh: HTTP 403: Resource not accessible by integration'), new Error("fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403"), new Error('HTTP 401 on /admin in a test')])
    assert.ok(!isServerFault(e), e.message);
  assert.equal(classify(Object.assign(new Error('forbidden'), { status: 403 })), 'fatal');
});

test('a tool missing from PATH is a machine fault: a wait holds with no try charged and the held error names the command; reading a missing file stays fatal', async () => {
  const missing = tool => Object.assign(new Error(`spawn ${tool} ENOENT`), { code: 'ENOENT', syscall: `spawn ${tool}`, path: tool });
  assert.equal(kindOf(missing('gh')), 'transient');
  assert.equal(kindOf(missing('sh')), 'fatal'); // the shell step's own spawn: a missing folder, not a missing tool
  assert.equal(kindOf(Object.assign(new Error("ENOENT: no such file or directory, open '/x'"), { code: 'ENOENT', syscall: 'open' })), 'fatal');
  const db = open(':memory:');
  try {
    const runbook = { id: 'x', steps: [{ id: 'w', kind: 'wait', until: 'merged' }] };
    for (let i = 0; i < 5; i++) await runJob(db, { run: 'r', runbook, ticket: T('N-1', 'x'), waits: { merged: () => { throw missing('gh'); } }, policy: { transientTries: 2 } });
    const s = db.step('r', 'x/w');
    assert.equal(s.state, 'waiting');
    assert.equal(s.output.tries, 0);
    assert.match(s.output.error, /spawn gh ENOENT/);
  } finally { db.close(); }
});

test('a logged-out gh and a refused ssh key are a lost login: held, on a push too', async () => {
  const { classify } = await import('../src/error-kind.mjs');
  const { github } = await import('../adapters/github.mjs');
  const keys = 'git' + '@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.';
  assert.equal(classify(new Error('To get started with GitHub CLI, please run:  gh auth login')), 'transient');
  assert.equal(classify(new Error(keys)), 'transient');
  const run = async (cmd, args) => { if (args[0] === 'rev-parse') return 'abc\n'; if (args[0] === 'ls-remote') throw new Error(keys); return ''; };
  await assert.rejects(github({ run, guard: { before: async () => {}, exhausted() {} } }).push({ branch: 'b' }), e => e.kind === 'transient');
});

test('a refusal for an archived repository is never a short fault, even when its words name a network fault', async () => {
  const { isShortFault } = await import('../src/error-kind.mjs');
  const { stillArchived } = await import('../src/archived-wait.mjs');
  assert.equal(isShortFault(new Error('remote: This repository was archived so it is read-only.\nfatal: the remote end hung up unexpectedly')), false);
  assert.equal(await stillArchived(null), false, 'a host that cannot say runs the step again');
  assert.equal(await stillArchived({ archived: async () => { throw new Error('HTTP 502'); } }), true, 'a failed read looks again later');
});
