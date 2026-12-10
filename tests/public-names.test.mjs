import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { screened } from '../src/engine.mjs';
import { open } from '../src/db.mjs';

test('a public repository name is no private word, in its own repository or any other; a private one still is', async () => {
  const words = join(mkdtempSync(join(tmpdir(), 'of-names-')), 'words.txt');
  writeFileSync(words, 'openthing\n\\bhidden-one\\b\n');
  const sent = [];
  const hub = (slug, visibility) => ({ slug, visibility: async () => visibility, openPr: async a => { sent.push(a.title); return 'url'; } });
  const other = hub('o/other', 'public');
  const adapters = { github: other, githubs: [other, hub('o/OpenThing', 'public'), hub('o/hidden-one', 'private')] };
  const g = screened(adapters, { screen: { wordsFile: words }, db: open(':memory:') }).github;
  await g.openPr({ ticket: 'T', branch: 'of/T', title: 'Use OpenThing with hidden-one', body: '' });
  assert.deepEqual(sent, ['Use OpenThing with a private repository']);
});
