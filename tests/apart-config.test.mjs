import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';

const load = filing => {
  const file = join(mkdtempSync(join(tmpdir(), 'of-apart-')), 'outcome-factory.json');
  const template = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
  writeFileSync(file, JSON.stringify({ ...template, filing }));
  return loadConfig(file);
};

test('a config with filing.apart loads, and a title that is not a string is refused', () => {
  assert.ok(load({ apart: { 'A-1': 'CI audit findings are fixed' } }));
  assert.throws(() => load({ apart: { 'A-1': 7 } }));
});
