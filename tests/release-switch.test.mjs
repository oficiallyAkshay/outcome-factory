// The release is made by Shipsheet, with the old scripts one setting away. No held note is lost at the switch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { which, carryHeld, outcomeIds, packFeed } from '../scripts/release-switch.mjs';
import { buildRelease } from '../scripts/release-notes.mjs';

const wf = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
const held = [
  { outcome: 'OSS-1', merged: '2026-12-26T04:48:25Z', entry: { title: 'See a proof', sentence: 'A proof card shows its next check.', steps: [{ target: '.a', text: 'Read it.' }] } },
  { outcome: 'OSS-2', merged: '2026-12-27T01:00:00Z', entry: { title: 'Pin a card', sentence: 'Pin a card to the top.', picture: 'https://github.com/o/r/releases/download/v1.0.0/p.svg' } },
];

test('the settings file holds the default styles', () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL('../.shipsheet/settings.json', import.meta.url), 'utf8')), { writing: 'default', pictures: 'default' });
});
test('one setting, RELEASE_WITH=old, runs the old scripts; nothing else does', () => {
  assert.equal(which({}), 'shipsheet');
  assert.equal(which({ RELEASE_WITH: '' }), 'shipsheet');
  assert.equal(which({ RELEASE_WITH: 'old' }), 'old');
  assert.match(wf, /Tag and release the next version[^\n]*\n\s+if: [^\n]*vars\.RELEASE_WITH == 'old'/);
  assert.match(wf, /uses: outcome-factory\/shipsheet@[0-9a-f]{40}\n\s+with:\n\s+mode: release/);
  assert.equal((wf.match(/vars\.RELEASE_WITH != 'old'/g) ?? []).length, 3, 'every Shipsheet step stops when the setting says old');
});
test('no held note is lost at the switch: each one is carried whole and stays held or is announced', () => {
  const carried = carryHeld(held, 'o/r');
  assert.equal(carried.length, held.length);
  carried.forEach((c, i) => { assert.deepEqual(c.entry, held[i].entry); assert.equal(c.outcome, held[i].outcome); assert.equal(c.merged, held[i].merged); assert.equal(c.from, 'o/r'); });
  assert.deepEqual(carryHeld(carried, 'o/r'), carried, 'a second carry changes nothing');
  const open = buildRelease({ repo: 'o/r', version: '1.1.0', date: '2027-01-01', held: carried, states: { 'OSS-1': 'open', 'OSS-2': 'open' } });
  assert.equal(open.held.length, 2);
  const one = buildRelease({ repo: 'o/r', version: '1.1.0', date: '2027-01-01', held: carried, states: { 'OSS-1': 'done', 'OSS-2': 'open' } });
  assert.deepEqual([one.feed.entries.map(e => e.title), one.held.map(h => h.outcome)], [['See a proof'], ['OSS-2']]);
  assert.deepEqual(carryHeld(undefined, 'o/r'), []);
});
test('the outcomes to read are those of the held notes and of the merged pull requests, once', () => {
  assert.deepEqual(outcomeIds(held, ['Kind: feature\nOutcome: OSS-3', 'Outcome: OSS-1', null]), ['OSS-1', 'OSS-2', 'OSS-3']);
});
test('the packed feed links each picture at the release of its own version', () => {
  const { feed, pictures } = packFeed({ entries: [{ version: '1.2.0', title: 'A', sentence: 'S.', picture: 'https://raw.githubusercontent.com/o/r/v1.2.0/.github/notes/a b.svg' }, { version: '1.1.0', title: 'B', sentence: 'T.' }] }, 'o/r');
  assert.equal(feed.entries[0].picture, 'https://github.com/o/r/releases/download/v1.2.0/a-b.svg');
  assert.equal(feed.entries[1].picture, undefined);
  assert.deepEqual(pictures.map(p => [p.tag, p.name]), [['v1.2.0', 'a-b.svg']]);
});
test('the Shipsheet release step reads the app repository for notes', () => {
  const step = wf.split('uses: outcome-factory/shipsheet@')[1].split(/\n      - name:/)[0];
  assert.match(step, /\n\s+also: \$\{\{ github\.repository \}\}-web\b/);
});

test('a raw-file picture link becomes the asset link of its own release, and its file is uploaded', async () => {
  const { assetizeFeed } = await import('../scripts/release-switch.mjs');
  const repo = 'acme/widget';
  const feed = { entries: [
    { version: '1.2.0', picture: 'https://raw.githubusercontent.com/acme/widget/v1.2.0/.github/notes/one-line.svg' },
    { version: '1.1.0', picture: 'https://github.com/acme/widget/releases/download/v1.1.0/note-3-a.svg' },
    { version: '1.0.0' }] };
  const { feed: out, uploads } = assetizeFeed(feed, repo);
  assert.equal(out.entries[0].picture, 'https://github.com/acme/widget/releases/download/v1.2.0/note-1.2.0-one-line.svg');
  assert.deepEqual(uploads, [{ src: 'acme/widget', ref: 'v1.2.0', path: '.github/notes/one-line.svg', tag: 'v1.2.0', name: 'note-1.2.0-one-line.svg' }]);
  assert.deepEqual(out.entries.slice(1), feed.entries.slice(1));
  assert.ok(!JSON.stringify(out).includes('raw.githubusercontent.com'));
});

test('a picture missing from its own tag is read from the release commit, and an app repository raw link becomes an asset', async () => {
  const { assetizeFeed, readPicture } = await import('../scripts/release-switch.mjs');
  const repo = 'acme/widget', svg = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
  const feed = { entries: [
    { version: '0.218.0', picture: 'https://raw.githubusercontent.com/acme/widget/v0.218.0/.github/notes/every-line.svg' },
    { version: '0.219.0', picture: 'https://raw.githubusercontent.com/acme/widget-web/HEAD/.github/notes/proof-first.svg' }] };
  const { feed: out, uploads } = assetizeFeed(feed, repo);
  assert.ok(!JSON.stringify(out).includes('raw.githubusercontent.com'));
  assert.equal(out.entries[1].picture, 'https://github.com/acme/widget/releases/download/v0.219.0/note-0.219.0-proof-first.svg');
  const calls = [];
  const readers = { git: (ref) => { calls.push(`git ${ref}`); if (ref !== 'HEAD') throw new Error('exists on disk, but not in the tag'); return svg; }, api: (src, ref) => { calls.push(`api ${src} ${ref}`); return svg; } };
  assert.equal(readPicture(uploads[0], repo, readers), svg);
  assert.deepEqual(calls, ['git v0.218.0', 'git HEAD']);
  calls.length = 0;
  assert.equal(readPicture(uploads[1], repo, readers), svg);
  assert.deepEqual(calls, ['api acme/widget-web HEAD']);
  assert.throws(() => readPicture(uploads[0], repo, { git: () => { throw new Error('no'); }, api: () => '' }), /found nowhere/);
});
