// The one entry of the shared test process (scripts/test.mjs): it loads each test file in turn, so a change a file makes
// when it loads is named by file, then checks every test and the end of the run (scripts/test-guard.mjs).
import { after, afterEach, beforeEach } from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { changes, guard, snapshot } from './test-guard.mjs';

const files = JSON.parse(process.env.OF_TEST_FILES || '[]');
delete process.env.OF_TEST_FILES; // the run's own setting is not a change the tests made
const pristine = await snapshot();
const loadedBy = new Map();
for (const file of files) {
  const before = await snapshot();
  await import(pathToFileURL(resolve(file)).href);
  for (const [k] of changes(before, await snapshot())) if (!loadedBy.has(k)) loadedBy.set(k, file);
}
// Node names the entry as the file of every test, so the file of a test is found by its name in the sources.
const sources = files.map(f => [f, readFileSync(f, 'utf8')]);
const where = t => {
  const hit = sources.filter(([, text]) => text.includes(t.name)).map(([f]) => f);
  return hit.length === 1 ? hit[0] : hit.length ? `one of ${hit.slice(0, 3).join(', ')}` : 'a shared test file';
};
guard({ beforeEach, afterEach, after }, { pristine, loadedBy, where });
