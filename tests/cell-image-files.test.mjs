// The cell image holds every file its receiver reads. cell/Dockerfile copies named files and folders only, so an import
// of a file it does not copy passes every other test and stops the receiver at its start (the images 5.4.0 and 5.4.1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_FILES, IMAGE_FILES } from '../scripts/cell-version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const copied = [...readFileSync(join(root, 'cell/Dockerfile'), 'utf8').matchAll(/^COPY\s+(?!--from)(.+)\s+\S+\s*$/gm)].flatMap(m => m[1].trim().split(/\s+/));
const inImage = f => copied.some(c => f === c || f.startsWith(`${c}/`));
const files = dir => readdirSync(join(root, dir)).flatMap(n => (statSync(join(root, dir, n)).isDirectory() ? files(posix.join(dir, n)) : [posix.join(dir, n)]));
const imports = f => [...readFileSync(join(root, f), 'utf8').matchAll(/(?:from\s*|import\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)].map(m => posix.join(posix.dirname(f), m[1]));

test('the image copies every file the receiver reads, and each one raises the cell number', () => {
  const seen = new Set(), queue = files('cell/receiver').filter(f => f.endsWith('.mjs'));
  assert.ok(queue.includes('cell/receiver/main.mjs'));
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    assert.ok(existsSync(join(root, f)), `${f} is read by the receiver and does not exist`);
    assert.ok(inImage(f), `${f} is read by the receiver, and no COPY line of cell/Dockerfile puts it in the image`);
    assert.ok(IMAGE_FILES(f), `${f} is in the image, and a change to it does not raise cell/VERSION: add it to ENGINE_FILES in scripts/cell-version.mjs`);
    queue.push(...imports(f));
  }
  for (const f of ENGINE_FILES) assert.ok(seen.has(f), `${f} is in ENGINE_FILES and the receiver does not read it`);
});

test('the check finds a file the image leaves out', () => {
  assert.equal(inImage('src/start-check.mjs'), true);
  assert.equal(inImage('src/runner.mjs'), false);
  assert.deepEqual(imports('cell/receiver/main.mjs').filter(f => !f.startsWith('cell/')), ['src/start-check.mjs']);
});
