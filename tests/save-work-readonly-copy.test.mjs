// A run folder that holds a git checkout has read-only object files. The second save of a stopped run copied over the first save's
// read-only copy, failed, and raised the alarm "saved" again and again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepFolder } from '../adapters/agent/save-work.mjs';

test('keeping a folder twice works when its files are read-only', () => {
  const root = mkdtempSync(join(tmpdir(), 'of-keep-'));
  const src = join(root, 'run'), kept = join(root, 'kept');
  mkdirSync(join(src, 'x/.git/objects/02'), { recursive: true });
  const f = join(src, 'x/.git/objects/02/abc');
  writeFileSync(f, 'one'); chmodSync(f, 0o444);
  assert.ok(keepFolder(src, kept).whole, 'first save');
  chmodSync(f, 0o644); writeFileSync(f, 'two'); chmodSync(f, 0o444);
  assert.ok(keepFolder(src, kept).whole, 'second save');
  assert.equal(readFileSync(join(kept, 'x/.git/objects/02/abc'), 'utf8'), 'two');
});
