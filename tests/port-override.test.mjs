import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, DEFAULTS } from '../src/config.mjs';
import { buildEngine } from '../src/engine.mjs';
import { open } from '../src/db.mjs';

const conf = raw => { const d = mkdtempSync(join(tmpdir(), 'of-port-')); const f = join(d, 'outcome-factory.json'); writeFileSync(f, JSON.stringify(raw)); return f; };

test('a port override reaches the loaded config and the links the engine posts', async () => {
  const f = conf({ port: 7500 });
  const saved = process.env.OF_PORT;
  try {
    delete process.env.OF_PORT;
    assert.equal(loadConfig(f).port, 7500);
    process.env.OF_PORT = '7611';
    const cfg = loadConfig(f);
    assert.equal(cfg.port, 7611);
    const { adapters } = await buildEngine(cfg, { db: open(':memory:') });
    assert.equal(adapters.base, 'http://127.0.0.1:7611');
  } finally { saved === undefined ? delete process.env.OF_PORT : (process.env.OF_PORT = saved); }
});

test('the default port comes from the schema once: loadConfig takes it from DEFAULTS', () => {
  const f = conf({});
  const saved = process.env.OF_PORT;
  delete process.env.OF_PORT;
  try {
    assert.equal(loadConfig(f).port, DEFAULTS.port);
  } finally { if (saved !== undefined) process.env.OF_PORT = saved; }
});

test('the api block of the config reaches createApi as its request limits', () => {
  assert.deepEqual(loadConfig(conf({})).apiLimits, {});
  const f = conf({ api: { modelSeconds: 400, processSeconds: 60, installMinutes: 10, busy: 8 } });
  assert.deepEqual(loadConfig(f).apiLimits, { model: 400_000, process: 60_000, install: 600_000, busy: 8 });
});
