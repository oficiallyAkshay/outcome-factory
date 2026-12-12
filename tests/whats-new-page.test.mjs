// The website's What's new page (site/whats-new.js) built from a fixture feed: every note, newest version first, each with
// its motion, and with reduced motion on each motion shown as a still (no video plays, a GIF is marked to freeze).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../src/schema.mjs';
import { ordered, render } from '../site/whats-new.js';

const feed = JSON.parse(readFileSync(new URL('./fixtures/notes-feed.json', import.meta.url), 'utf8'));
const rows = html => [...html.matchAll(/<li class="wn-row"[^>]*>.*?<\/li>/gs)].map(m => m[0]);

test('the fixture feed fits the notes schema', () => assert.deepEqual(validate('notes', feed), []));

test('the page lists every note, newest version first, by number and not by text', () => {
  assert.deepEqual(ordered(feed).map(e => e.version), ['0.10.0', '0.4.0', '0.4.0', '0.3.0']);
  const html = render(feed);
  assert.deepEqual(rows(html).map(r => /data-version="([^"]+)"/.exec(r)[1]), ['0.10.0', '0.4.0', '0.4.0', '0.3.0']);
  assert.deepEqual([...html.matchAll(/<div class="wn-ver"><b>([^<]+)<\/b><time[^>]*>([^<]+)</g)].map(m => [m[1], m[2]]),
    [['0.10.0', 'Feb 1, 2027'], ['0.4.0', 'Dec 10, 2026'], ['0.3.0', 'Nov 20, 2026']]);
  // Notes of one version keep the feed's order.
  assert.match(rows(html)[1], /A failed run asks you first/);
  assert.match(rows(html)[2], /<code>GET \/api\/stats<\/code>/);
});

test('each note has its motion, or its still', () => {
  const r = rows(render(feed));
  assert.equal(r.length, feed.entries.length);
  assert.match(r[0], /<video class="wn-media" data-kind="motion" src="https:\/\/example\.com\/notes\/choice\.webm" muted loop playsinline autoplay/);
  assert.match(r[1], /<video [^>]*data-kind="motion" src="https:\/\/example\.com\/notes\/retry\.mp4"[^>]*autoplay/);
  assert.match(r[2], /<img class="wn-media" data-kind="still" src="https:\/\/example\.com\/notes\/stats\.png"/);
  assert.match(r[3], /<img class="wn-media" data-kind="motion" src="https:\/\/example\.com\/notes\/graph\.gif"/);
  for (const row of r) assert.doesNotMatch(row, /data-still/);
});

test('with reduced motion on, every note shows a still: no video plays and each GIF is marked to freeze', () => {
  const r = rows(render(feed, { reduced: true }));
  assert.equal(r.length, feed.entries.length);
  for (const row of r) {
    assert.doesNotMatch(row, /autoplay/);
    assert.match(row, /data-kind="still"|data-still/);
  }
  assert.match(r[0], /<video [^>]*data-still src="https:\/\/example\.com\/notes\/choice\.webm#t=0\.1"[^>]*preload="metadata"/);
  assert.match(r[3], /<img [^>]*data-kind="motion" data-still src="https:\/\/example\.com\/notes\/graph\.gif"/);
});

test('note text is escaped, a note with no media gets no picture, and an empty feed says so', () => {
  assert.match(render(feed), /for each screen &lt;b&gt;\./);
  const none = render({ entries: [{ version: '0.5.0', date: '2026-12-12', line: 'x', media: { kind: 'none' } }] });
  assert.match(none, /<div class="wn-thumb wn-none"><\/div>/);
  assert.match(render({ entries: [] }), /No notes yet\./);
});

test('each note shows its title and sentence, with no App or Developers split and no Added tag', () => {
  const html = render(feed);
  assert.match(rows(html)[1], /<h3 class="wn-name">Try a failed run again<\/h3><p class="wn-line">A failed run asks you first/);
  assert.match(render({ entries: [{ version: '0.5.0', date: '2026-12-12', title: 'A <b> title', line: 'x', media: { kind: 'none' } }] }), /<h3 class="wn-name">A &lt;b&gt; title<\/h3>/);
  assert.doesNotMatch(render({ entries: [{ version: '0.5.0', date: '2026-12-12', line: 'x', media: { kind: 'none' } }] }), /wn-name/, 'an older note with no title shows its sentence only');
  // The page reads the same with an older feed that still carries an audience.
  const older = render({ entries: feed.entries.map((e, i) => ({ ...e, audience: i % 2 ? 'developer' : 'app' })) });
  const page = [readFileSync(new URL('../site/whats-new.js', import.meta.url), 'utf8'), readFileSync(new URL('../site/whats-new.html', import.meta.url), 'utf8'),
    readFileSync(new URL('../site/whats-new.css', import.meta.url), 'utf8'), html, older].join('\n');
  for (const word of [/In the app/, /For developers/, /\bDevelopers?\b/, /\bAdded\b/, /audience/, /wn-where/]) assert.doesNotMatch(page, word);
});
