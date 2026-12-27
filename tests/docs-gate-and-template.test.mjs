import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('no text says the gate runs the leak scan', () => {
  for (const p of ['.github/CONTRIBUTING.md', 'docs/guides/gate.md', '.github/workflows/culprit.yml']) {
    for (const line of read(p).split('\n')) {
      if (!/leak scan/i.test(line)) continue;
      assert.doesNotMatch(line, /gate'?s? (own )?(messages|gives|runs)[^.]*leak|leak scan[^.]*gate gives|gate gives the leak scan/i, `${p}: ${line.slice(0, 80)}`);
      assert.match(line, /not part of|not the gate|repo-checks|^\s*[^#]*$/i);
    }
  }
  assert.doesNotMatch(read('.github/workflows/culprit.yml'), /the gate gives the leak scan/);
  assert.match(read('.github/CONTRIBUTING.md'), /repo-checks workflow runs it in CI, not the gate/);
});
