import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readingFaults } from '../src/questions.mjs';

test('a short plain question passes', () => {
  assert.deepEqual(readingFaults({ text: 'Release version 0.2.0 now?', body: 'The package changed since you approved it.\nYes publishes it to both Macs.\nNo leaves 0.1.2 as the latest.' }), []);
});

test('a wall of text with hashes is named fault by fault', () => {
  const body = `What I ask: which fingerprint to release. ${'you approved the older one and since then main merged two more changes to packaged files so it differs '.repeat(5)}`;
  const faults = readingFaults({ text: 'Approve fingerprint 68427131…7e74?', body }).join('; ');
  assert.match(faults, /words, more than 90/);
  assert.match(faults, /sentence has/);
  assert.match(faults, /hash or fingerprint/);
});

test('a plain number or a ticket key is no hash', () => {
  assert.deepEqual(readingFaults({ text: 'Delete the 1234567 old rows?', body: 'OSS-3046 asked for it on 2026-12-19.' }), []);
});
