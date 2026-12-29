import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { settings, saveSettings, npmCardOn } from '../src/config.mjs';
import { assertValid } from '../src/schema.mjs';

const base = JSON.parse(readFileSync(new URL('../template/outcome-factory.json', import.meta.url), 'utf8'));
const fileWith = extra => { const f = join(mkdtempSync(join(tmpdir(), 'of-cards-')), 'c.json'); writeFileSync(f, JSON.stringify({ ...base, ...extra })); return f; };

test('cards.npm is on by default and settings gives it to the app', () => {
  const f = fileWith({});
  assert.equal(npmCardOn(f), true);
  assert.deepEqual(settings(f).cards, { npm: true, commands: false, reviews: false });
});

test('cards.npm is read live: on, then off, with no restart', () => {
  const f = fileWith({});
  saveSettings(f, { cards: { npm: true } });
  assert.equal(npmCardOn(f), true);
  saveSettings(f, { cards: { npm: false } });
  assert.equal(npmCardOn(f), false);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).adapters.tracker.kind, base.adapters.tracker.kind);
});

test('a config can turn it off without touching another config', () => {
  const live = fileWith({}), copy = fileWith({ cards: { npm: false } });
  assert.equal(npmCardOn(copy), false);
  assert.equal(npmCardOn(live), true);
});

test('the schema refuses an unknown card and a non-boolean value', () => {
  assert.throws(() => assertValid('config', { ...base, cards: { npm: 'yes' } }));
  assert.throws(() => assertValid('config', { ...base, cards: { other: true } }));
});
