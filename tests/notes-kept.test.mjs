// The website, the app and the packed copy read one notes feed. tests/fixtures/notes-before.json holds the 51 notes it held
// before the switch to Shipsheet (version, title, sentence and the file name of the picture). A feed that loses one note, or
// one picture, fails here. The feeds to compare are the release's notes.json and the website's notes.json: set
// NOTES_FEED_RELEASE and NOTES_FEED_SITE to the paths of the feed Shipsheet makes; with neither set, the test checks the feed
// the release steps of this repository pass on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { assetizeFeed, packFeed } from '../scripts/release-switch.mjs';
import { validate } from '../src/schema.mjs';

const before = JSON.parse(readFileSync(new URL('./fixtures/notes-before.json', import.meta.url), 'utf8')).entries;

// The notes of `before` that `feed` lacks or holds changed, each named by version and title.
export function lost(before, feed) {
  const out = [];
  for (const b of before) {
    const e = (feed?.entries ?? []).find(x => x.version === b.version && x.title === b.title);
    if (!e) out.push(`${b.version} ${b.title}: note missing`);
    else if (e.sentence !== b.sentence) out.push(`${b.version} ${b.title}: sentence changed`);
    else if (!e.picture) out.push(`${b.version} ${b.title}: picture missing`);
    else if (basename(e.picture) !== b.picture) out.push(`${b.version} ${b.title}: picture changed`);
  }
  return out;
}

const carried = () => ({ entries: before.map(b => ({ version: b.version, date: '2026-12-11', title: b.title, sentence: b.sentence,
  picture: `https://github.com/o/r/releases/download/v9.9.9/${b.picture}` })) });

test('the snapshot holds the 51 old notes, each with a version, title, sentence and picture', () => {
  assert.equal(before.length, 51);
  assert.ok(before.every(b => b.version && b.title && b.sentence && /\.svg$/.test(b.picture)));
});

test('the feed after the release steps (picture links, packed copy) keeps every old note and picture', () => {
  const feed = carried();
  assert.deepEqual(lost(before, assetizeFeed(feed, 'o/r').feed), []);
  const packed = packFeed(feed, 'o/r').feed;
  assert.deepEqual(lost(before, packed), []);
  assert.deepEqual(validate('notes', packed), []);
});

test('a feed with one note or one picture gone fails', () => {
  const f = carried();
  assert.deepEqual(lost(before, { entries: f.entries.slice(1) }), [`${before[0].version} ${before[0].title}: note missing`]);
  const bare = carried(); delete bare.entries[3].picture;
  assert.deepEqual(lost(before, bare), [`${before[3].version} ${before[3].title}: picture missing`]);
  const other = carried(); other.entries[5].picture = 'https://example.com/other.svg';
  assert.deepEqual(lost(before, other), [`${before[5].version} ${before[5].title}: picture changed`]);
  const words = carried(); words.entries[7].sentence += ' more';
  assert.deepEqual(lost(before, words), [`${before[7].version} ${before[7].title}: sentence changed`]);
});

for (const [name, env] of [['the release notes.json', 'NOTES_FEED_RELEASE'], ['the website notes.json', 'NOTES_FEED_SITE']]) {
  test(`${name} that Shipsheet makes keeps every old note and picture`, { skip: !process.env[env] && `${env} is not set` }, () => {
    const feed = JSON.parse(readFileSync(process.env[env], 'utf8'));
    assert.deepEqual(validate('notes', feed), []);
    assert.deepEqual(lost(before, feed), []);
  });
}
