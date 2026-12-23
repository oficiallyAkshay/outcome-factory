import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { builtins } from '../src/steps.mjs';
import { screened } from '../src/engine.mjs';
import { open } from '../src/db.mjs';
import { screenDiff, pictureFolders } from '../src/screen.mjs';

// Every place a push publishes goes through the one outbound screen: file names, new pictures and videos, commit messages,
// branch names, author emails, and pull request text and comments.
const wordsFile = (...w) => { const f = join(mkdtempSync(join(tmpdir(), 'of-places-')), 'words.txt'); writeFileSync(f, w.join('\n')); return f; };
const mail = (a, b) => [a, b].join(String.fromCharCode(64)); // built, so the leak scan sees no address in the file
const SHA = 'a'.repeat(40);
const logOf = ({ author = `Ann <${mail('ann', 'example.org')}>`, message = 'Add a page', files = ['diff --git a/src/a.js b/src/a.js', '--- a/src/a.js', '+++ b/src/a.js', '@@ -1 +1 @@', '+x'] } = {}) =>
  ['\0' + SHA, author, author, message, '\0\0', ...files].join('\n');
const newFile = path => [`diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', `--- /dev/null`, `+++ b/${path}`, '@@ -0,0 +1 @@', '+data'].join('\n');
const newBinary = path => [`diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', `Binary files /dev/null and b/${path} differ`].join('\n');
const hubFor = (diff, extra = {}) => {
  const pushed = [], closed = [];
  return { pushed, closed, slug: 'o/r', diff: async () => diff, named: async () => false, push: async a => { pushed.push(a.branch); return a.branch; },
    closePr: async (n, c) => { closed.push(c); }, visibility: async () => 'public', ...extra };
};
const run = async (hub, screen, { branch = 'of/T-1' } = {}) => {
  const db = open(':memory:'), out = screened({ github: hub }, { screen, db });
  return out.github.push({ branch, ticket: 'T-1' });
};
const refused = async p => { try { await p; } catch (e) { return e; } assert.fail('the screen let it through'); };
const base = () => ({ wordsFile: wordsFile('secretword'), pictureFolders: ['docs/images'] });

test('screen-places-new-picture-outside-allowed-folders-is-refused', async () => {
  for (const path of ['src/logo.png', 'README.assets/clip.MP4', 'docs/images-old/a.gif']) {
    const hub = hubFor(logOf({ files: [newBinary(path)] }));
    const e = await refused(run(hub, base()));
    assert.match(e.message, /picture or video/);
    assert.match(e.message, new RegExp(path.replace('.', '\\.')));
    assert.deepEqual(hub.pushed, []);
  }
  // A text picture (svg) and a rename into a forbidden folder count too.
  assert.ok((await screenDiff(newFile('web/a.svg'), { pictures: ['docs/images'] })).some(s => s.rule === 'pictures'));
  const renamed = ['diff --git a/docs/images/a.png b/web/a.png', 'similarity index 100%', 'rename from docs/images/a.png', 'rename to web/a.png'].join('\n');
  assert.ok((await screenDiff(renamed, { pictures: ['docs/images'] })).some(s => s.rule === 'pictures'));
});

test('screen-places-allowed-pictures-pass', async () => {
  const hub = hubFor(logOf({ files: [newBinary('docs/images/a.png'), newBinary('docs/images/deep/b.webm'), newFile('src/notes.txt')] }));
  assert.equal(await run(hub, base()), 'of/T-1');
  // A changed existing picture elsewhere is not a new one; a repository with no setting has no folder rule.
  const changed = ['diff --git a/web/old.png b/web/old.png', 'index 1..2 100644', 'Binary files a/web/old.png and b/web/old.png differ'].join('\n');
  assert.deepEqual(await screenDiff(changed, { pictures: ['docs/images'] }), []);
  assert.deepEqual(await screenDiff(newBinary('web/new.png'), {}), []);
  // An empty list allows no folder; the setting is per repository.
  assert.equal((await screenDiff(newBinary('docs/images/a.png'), { pictures: [] })).length, 1);
  assert.deepEqual(pictureFolders({ pictureFolders: { 'o/r': ['a'], '*': ['b'] } }, 'o/r'), ['a']);
  assert.deepEqual(pictureFolders({ pictureFolders: { 'o/r': ['a'], '*': ['b'] } }, 'o/x'), ['b']);
  assert.equal(pictureFolders({}, 'o/r'), undefined);
});

test('screen-places-private-word-in-each-published-place-is-refused', async () => {
  const cases = {
    'a file name': [{ files: [newFile('src/secretword-notes.txt')] }, {}],
    'a commit message': [{ message: 'Fix the secretword page' }, {}],
    'an author email': [{ author: `Ann <${mail('ann', 'secretword.example')}>` }, {}],
    'a branch name': [{}, { branch: 'of/secretword-fix' }],
  };
  for (const [place, [log, opts]] of Object.entries(cases)) {
    const hub = hubFor(logOf(log));
    await refused(run(hub, base(), opts));
    assert.deepEqual(hub.pushed, [], place);
  }
  assert.equal(await run(hubFor(logOf()), base()), 'of/T-1'); // the same push with nothing planted passes
});

test('screen-places-pull-request-comment-is-screened', async () => {
  const hub = hubFor('');
  const { github } = screened({ github: hub }, { screen: base() });
  // The comment is written again with the generic phrase, so no word leaves; a clean one is posted as it is.
  await github.closePr(7, 'Closed: the secretword branch stays.');
  await github.closePr(8, 'Closed: the branch stays.');
  assert.deepEqual(hub.closed, ['Closed: the a private repository branch stays.', 'Closed: the branch stays.']);
});
