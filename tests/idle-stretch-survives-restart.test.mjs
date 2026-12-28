// The start of an idle stretch is kept in the database: an engine restarted every 10 minutes still records one idle fault 30 minutes after it began.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { open } from '../src/db.mjs';
import { THRESHOLDS, createFaults } from '../src/faults.mjs';

const LANES = [{ id: 'l', catchAll: true, slots: 2 }];

test('an idle stretch counts across engine restarts and clears when work runs', async () => {
  let t = 1_000_000_000_000;
  const db = open(':memory:', { now: () => t });
  db.upsertTicket({ id: 'G-1', source: 'local', title: 'Goal', job: 'outcome' });
  db.upsertTicket({ id: 'G-1-1', source: 'local', title: 'Work', parent: 'G-1', job: 'build', intent: 'open' });
  const home = mkdtempSync(join(tmpdir(), 'of-idle-'));
  const consentFile = join(home, 'consent.json');
  writeFileSync(consentFile, JSON.stringify({ usage: true, install_id: '3f1c2a9e-6b7d-4c1e-9a2f-0e8d7c6b5a41' }));
  const bodies = [];
  const fetch = async (u, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200 }; };
  // Each launch is a new faults object, as after an engine update.
  const launch = () => createFaults({ home, now: () => t, sendOpts: { consentFile, key: 'phc_test', fetch, isTest: true }, appVersion: '1.4.0' });
  const idle = () => bodies.filter(b => b.batch[0].properties.kind === 'idle').length;
  const cfg = { lanes: LANES, slots: 0 };
  const step = THRESHOLDS.idle.minutes * 60_000 / 3;
  for (let i = 0; i < 3; i++) { await launch().watch(db, cfg); t += step; }
  assert.equal(idle(), 0, 'under the limit');
  await launch().watch(db, cfg);
  assert.equal(idle(), 1, 'the limit after the stretch began, across restarts');
  assert.equal(db.meta('idle_since') != null, true);
  await launch().watch(db, { ...cfg, paused: true });
  assert.equal(db.meta('idle_since'), null, 'cleared when no work is ready');
});
