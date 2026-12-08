import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, settings, DEFAULTS } from '../src/config.mjs';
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

test('defaults come from the schema once: port and slots agree between loadConfig and settings', () => {
  const f = conf({});
  const saved = process.env.OF_PORT;
  delete process.env.OF_PORT;
  try {
    assert.equal(loadConfig(f).port, DEFAULTS.port);
    assert.equal(settings(f).slots, DEFAULTS.slots);
    assert.equal(loadConfig(f).slots, DEFAULTS.slots);
  } finally { if (saved !== undefined) process.env.OF_PORT = saved; }
});
