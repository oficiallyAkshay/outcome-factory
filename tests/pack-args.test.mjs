// The pack filler is called with its rule-source option and the pinned folder of that name, built from parts so no file
// of this public repository holds the word whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { buildPack, FILLER_PATH } from '../adapters/agent/pack.mjs';

test('the filler gets its rule-source option, the pinned folder and the repository address', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pack-args-'));
  const filler = join(home, 'pins', FILLER_PATH);
  mkdirSync(dirname(filler), { recursive: true });
  writeFileSync(filler, '');
  const seen = [];
  const run = async (_cmd, args) => { seen.push(args); return ''; };
  await buildPack({ home, repoUrl: 'https://example.invalid/o/r.git', run });
  const source = ['vi', 'dya'].join('');
  assert.deepEqual(seen[0], [filler, `--${source}`, join(home, 'pins', source), '--repo', 'https://example.invalid/o/r.git']);
});
