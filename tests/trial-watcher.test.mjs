import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { trialGuard } from '../src/trial.mjs';
import { runWatcherTrial, watcherTrialAtStart } from '../src/trial-watcher.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() { const dir = mkdtempSync(join(tmpdir(), 'trial-watcher-')); return { dir, g: trialGuard({ file: join(dir, 'trial.json'), root }) }; }

test('20 real jobs end and leave no process: the record passes for the running version and the guard switches on', async () => {
  const { dir, g } = setup();
  try {
    const { record, on } = await runWatcherTrial({ guard: g });
    assert.equal(record.result, 'passed', JSON.stringify(record));
    assert.equal(record.checks, 20); assert.equal(record.orphans, 0); assert.equal(record.watchers, 1);
    assert.equal(on, true); assert.equal(g.valid('watcher'), true); assert.equal(g.active('watcher'), true);
    assert.equal(g.check('watcher'), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a process left, a second watcher, no check or a fault keeps it off', async () => {
  for (const m of [{ checks: 20, orphans: 1, watchers: 1, bytes: 1 }, { checks: 20, orphans: 0, watchers: 2, bytes: 1 },
    { checks: 20, orphans: 0, watchers: 1, bytes: 60 * 1024 * 1024 }, { checks: 0, orphans: 0, watchers: 0, bytes: 0 }, null]) {
    const { dir, g } = setup();
    try {
      const run = async () => { if (!m) throw new Error('boom'); return m; };
      const { record, on } = await runWatcherTrial({ guard: g, run });
      assert.equal(record.result, 'failed'); assert.equal(on, false); assert.equal(g.active('watcher'), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('an engine start with no record runs the trial and switches the watcher on; a failed record of the same files or an owner off stays', async () => {
  const pass = async () => ({ checks: 20, orphans: 0, watchers: 1, bytes: 1 }), fail = async () => ({ checks: 20, orphans: 1, watchers: 1, bytes: 1 });
  let { dir, g } = setup();
  try {
    assert.equal(await watcherTrialAtStart({ guard: g, root, run: pass }), 'new'); assert.equal(g.active('watcher'), true);
    assert.equal(await watcherTrialAtStart({ guard: g, root, run: fail }), 'new'); // already on: no second trial
  } finally { rmSync(dir, { recursive: true, force: true }); }
  ({ dir, g } = setup());
  try {
    assert.equal(await watcherTrialAtStart({ guard: g, root, run: fail }), 'old');
    assert.equal(await watcherTrialAtStart({ guard: g, root, run: pass }), 'old'); // same files, failed: waits for `trial run watcher`
    assert.equal(g.active('watcher'), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  ({ dir, g } = setup());
  try { g.override('watcher', 'off'); assert.equal(await watcherTrialAtStart({ guard: g, root, run: pass }), 'old'); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the engine start runs the watcher trial on a timer an early stop clears, never at once: its 60 processes would load every test that starts an engine', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(root, 'bin/of.mjs'), 'utf8');
  const at = src.indexOf('watcherTrialAtStart({');
  assert.ok(at > 0);
  assert.match(src.slice(src.lastIndexOf('\n', at - 200), at), /sched\.timeout\(/);
  assert.ok(src.indexOf('sched.timeout(', src.indexOf('const sched = scheduler()')) < at);
});
