// The trials of the light window and the hidden window: both are in the trial file with the shape of "changes", run on a copy of the
// board, switch on only after a pass, and give live readings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { trialGuard, CHANGES } from '../src/trial.mjs';
import { runLightWindowTrial, runSleepTrial, liveReading } from '../src/trial-window.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'trial-window-')), file = join(dir, 'trial.json');
  writeFileSync(join(dir, 'board.db'), '');
  return { dir, file, db: join(dir, 'board.db'), g: trialGuard({ file, root }) };
}

test('the trial file holds a light-window and a sleep entry, each off with a record, an override and readings', () => {
  const { dir, file, g } = setup();
  try {
    assert.ok(CHANGES.includes('light-window') && CHANGES.includes('sleep'));
    g.register();
    const s = JSON.parse(readFileSync(file, 'utf8'));
    for (const k of ['light-window', 'sleep']) assert.deepEqual(s[k], { on: false, record: null, override: null, readings: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [name, run] of [['light-window', runLightWindowTrial], ['sleep', runSleepTrial]]) {
  test(`${name}: a trial on a copy passes, switches on, and the owner's off holds`, async () => {
    const { dir, db, g } = setup();
    try {
      const { record, on } = await run({ guard: g, dbFile: db });
      assert.equal(record.result, 'passed', JSON.stringify(record.steps)); assert.equal(on, true); assert.ok(record.checks >= 1);
      if (name === 'light-window') assert.ok(record.steps[0].short >= 2, 'closed tickets were read short');
      assert.equal(g.active(name), true);
      g.override(name, 'off'); assert.equal(g.active(name), false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('a live reading is added for each look, only while the change is on', async () => {
  const { dir, db, g } = setup();
  try {
    assert.equal(await liveReading(g, 'light-window', 'http://127.0.0.1:1', 't'), null);
    await runLightWindowTrial({ guard: g, dbFile: db });
    const n = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))['light-window'].readings.length;
    await liveReading(g, 'light-window', 'http://127.0.0.1:1', 't'); // nothing listens: a false reading, never a throw
    const r = JSON.parse(readFileSync(join(dir, 'trial.json'), 'utf8'))['light-window'].readings;
    assert.equal(r.length, n + 1); assert.equal(r.at(-1).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
