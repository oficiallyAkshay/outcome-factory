import test from 'node:test';
import assert from 'node:assert/strict';
import { missingChangeFile, globsOf } from '../scripts/change-file-check.mjs';
import { LAND } from '../src/landing.mjs';
import { shipsheetLanding } from '../src/landing-step.mjs';

const list = globsOf('# c\ntests/**\ndocs/*.md\n.github/notes/**\n');
const f = (status, path) => ({ status, path });

test('a change to src/ with no change file fails, whatever the description says', () => {
  assert.deepEqual(missingChangeFile([f('M', 'src/a.mjs'), f('M', 'tests/a.test.mjs')], list), ['src/a.mjs']);
});
test('a change to src/ with a change file passes', () => {
  assert.equal(missingChangeFile([f('M', 'src/a.mjs'), f('A', '.shipsheet/changes/2027-01-01-x.md')], list), null);
});
test('a change to not-shipped files only needs none', () => {
  assert.equal(missingChangeFile([f('M', 'tests/a.test.mjs'), f('M', 'docs/x.md')], list), null);
});
test('an edited old change file is no new change file', () => {
  assert.deepEqual(missingChangeFile([f('M', 'src/a.mjs'), f('M', '.shipsheet/changes/old.md')], list), ['src/a.mjs']);
});

test('the merge step text of a Shipsheet repository names the change file and holds no Kind: order', () => {
  const plain = LAND({ branch: 'of/a', outcome: 'OSS-1' });
  const text = shipsheetLanding(plain, true);
  assert.match(text, /\.shipsheet\/changes\//);
  assert.match(text, /\.shipsheet\/not-shipped/);
  assert.doesNotMatch(text, /Kind:|Title:|Note:|Picture:|No note:|Outcome: OSS-1/);
  assert.match(text, /When you made screenshots/);
});
test('the text of a repository with no Shipsheet settings is unchanged', () => {
  const plain = LAND({ branch: 'of/a', outcome: 'OSS-1' });
  assert.equal(shipsheetLanding(plain, false), plain);
  assert.match(plain, /`Kind: fix` or `Kind: feature`/);
});

test('a pin-only change to the repo-checks workflow needs no change file', async () => {
  const { readFileSync } = await import('node:fs');
  const real = globsOf(readFileSync(new URL('../.shipsheet/not-shipped', import.meta.url), 'utf8'));
  assert.equal(missingChangeFile([f('M', '.github/workflows/repo-checks.yml')], real), null);
  assert.deepEqual(missingChangeFile([f('M', '.github/workflows/release.yml')], real), ['.github/workflows/release.yml']);
});
