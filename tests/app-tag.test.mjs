// The release puts the `app` tag back when the release is there and the tag is not, and names each broken picture link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ensureAppTag, pictureLinks, brokenPictures, cardsWithoutPicture } from '../scripts/app-tag.mjs';

const SHA = 'a'.repeat(40), repo = 'o/r';
// A fake gh: release = null (none) | { isDraft }; tag = whether refs/tags/app exists; fail = a call that throws.
function fake({ release, tag, fail }) {
  const calls = [];
  const gh = a => {
    calls.push(a);
    if (fail && a.join(' ').includes(fail)) throw new Error('boom');
    if (a[0] === 'release' && a[1] === 'view') {
      if (!release) { const e = new Error('failed'); e.stderr = 'release not found'; throw e; }
      return JSON.stringify({ isDraft: !!release.isDraft, tagName: 'app' });
    }
    if (a[0] === 'api' && a[1].includes('matching-refs')) return tag ? 'refs/tags/app\n' : '';
    return '';
  };
  return { gh, calls, writes: () => calls.filter(a => a.includes('POST') || a[1] === 'edit') };
}

test('the release exists and its tag is missing: the tag is made on the release commit', () => {
  const f = fake({ release: {}, tag: false });
  assert.deepEqual(ensureAppTag({ repo, commit: SHA, gh: f.gh }), { action: 'tagged', published: false });
  const post = f.calls.find(a => a.includes('POST'));
  assert.ok(post.includes('ref=refs/tags/app') && post.includes(`sha=${SHA}`));
  assert.equal(f.calls.filter(a => a[1] === 'edit').length, 0);
});
test('a tag that exists is not moved', () => {
  const f = fake({ release: {}, tag: true });
  assert.equal(ensureAppTag({ repo, commit: SHA, gh: f.gh }).action, 'kept');
  assert.deepEqual(f.writes(), []);
});
test('no app release: nothing is written', () => {
  const f = fake({ release: null, tag: false });
  assert.equal(ensureAppTag({ repo, commit: SHA, gh: f.gh }).action, 'none');
  assert.deepEqual(f.writes(), []);
});
test('a release turned into a draft is published again as a pre-release after the tag is made', () => {
  const f = fake({ release: { isDraft: true }, tag: false });
  assert.deepEqual(ensureAppTag({ repo, commit: SHA, gh: f.gh }), { action: 'tagged', published: true });
  const w = f.writes();
  assert.ok(w[0].includes('POST') && w[1][1] === 'edit', 'tag first, then publish');
  assert.ok(w[1].includes('--draft=false') && w[1].includes('--prerelease'));
  assert.ok(!w[1].includes('delete') && !w[1].includes('--clobber'), 'its files stay');
});
test('a failed write is a warning and the script still ends well', () => {
  assert.throws(() => ensureAppTag({ repo, commit: SHA, gh: fake({ release: {}, tag: false, fail: 'POST' }).gh }));
  const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(wf, /node scripts\/app-tag\.mjs [^\n]*\|\| true/, 'the release never stops for it');
});
test('a picture link that answers 404, in the feed or among the held notes, gives one warning that names the file', async () => {
  const feed = { entries: [{ picture: 'https://x.test/releases/download/app/gone.svg' }, { picture: 'https://x.test/releases/download/v1/ok.svg' }, { sentence: 'none' }] };
  const held = { held: [{ entry: { picture: 'https://x.test/releases/download/app/held-gone.svg' } }, { entry: { picture: 'https://x.test/releases/download/app/gone.svg' } }] };
  const lines = await brokenPictures(pictureLinks(feed, held), async u => (u.includes('ok.svg') ? 200 : 404));
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('::warning::') && lines[0].includes('gone.svg'));
  assert.ok(lines[1].includes('held-gone.svg'));
  assert.deepEqual(await brokenPictures(['https://x.test/a.svg'], async () => { throw new Error('net'); }), ["::warning::the picture a.svg of What's new does not load"]);
});
test('a card with no picture, in the feed or among the held notes, gives one warning that names it', () => {
  const feed = { entries: [{ title: 'Export a board', picture: 'https://x.test/a.svg' }, { title: 'Pin a card' }, { version: '1.2.3', picture: null }] };
  const held = { held: [{ entry: { title: 'Held card' } }] };
  const lines = cardsWithoutPicture(feed, held);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => l.startsWith('::warning::')));
  assert.ok(lines[0].includes('Pin a card') && lines[1].includes('1.2.3') && lines[2].includes('Held card'));
  assert.deepEqual(cardsWithoutPicture({ entries: [{ picture: 'https://x.test/a.svg' }] }, null), []);
});
