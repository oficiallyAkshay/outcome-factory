// The website's What's new page (site/whats-new.js) built from a fixture feed: every note, newest version first, each with
// the title, sentence and picture the feed carries, so the app and the website show the same note.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from '../src/schema.mjs';
import { local, ordered, render } from '../site/whats-new.js';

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

test('each note shows the title, sentence and picture of its feed entry, and the site holds no notes of its own', () => {
  const r = rows(render(feed));
  assert.equal(r.length, feed.entries.length);
  for (const [i, e] of ordered(feed).entries()) {
    assert.ok(r[i].includes(`<h3 class="wn-name">${e.title.replace('<', '&lt;').replace('>', '&gt;')}</h3>`), e.title);
    assert.ok(r[i].includes(`<img class="wn-media" src="${e.picture}"`), e.picture);
  }
  assert.match(r[0], /<p class="wn-line">A choice in a question shows one picture for each screen &lt;b&gt;\.<\/p>/);
  // No picture moves: no video, no motion mark, no freeze for reduced motion.
  for (const row of r) assert.doesNotMatch(row, /<video|data-kind|data-still|autoplay/);
  const code = readFileSync(new URL('../site/whats-new.js', import.meta.url), 'utf8');
  for (const e of feed.entries) assert.ok(!code.includes(e.title) && !code.includes(e.sentence), 'no note is written in the site code');
  assert.doesNotMatch(code, /\b(sentence|title|picture)\s*:\s*['"`]/, 'no table of notes in the site code');
});

test('note text is escaped, a note with no media gets no picture, and an empty feed says so', () => {
  assert.match(render(feed), /for each screen &lt;b&gt;\./);
  assert.doesNotMatch(render({ entries: [{ version: '0.5.0', date: '2026-12-12', sentence: 'x', picture: 'javascript:alert(1)' }] }), /<img/, 'only an https picture is shown');
  const none = render({ entries: [{ version: '0.5.0', date: '2026-12-12', sentence: 'x' }] });
  assert.match(none, /<div class="wn-thumb wn-none"><\/div>/);
  assert.match(render({ entries: [] }), /No notes yet\./);
});

test('each note shows its title and sentence, with no App or Developers split and no Added tag', () => {
  const html = render(feed);
  assert.match(rows(html)[1], /<h3 class="wn-name">Try a failed run again<\/h3><p class="wn-line">A failed run asks you first/);
  assert.match(render({ entries: [{ version: '0.5.0', date: '2026-12-12', title: 'A <b> title', sentence: 'x' }] }), /<h3 class="wn-name">A &lt;b&gt; title<\/h3>/);
  assert.doesNotMatch(render({ entries: [{ version: '0.5.0', date: '2026-12-12', sentence: 'x' }] }), /wn-name/, 'an older note with no title shows its sentence only');
  // The page reads the same with an older feed that still carries an audience.
  const older = render({ entries: feed.entries.map((e, i) => ({ ...e, audience: i % 2 ? 'developer' : 'app' })) });
  const page = [readFileSync(new URL('../site/whats-new.js', import.meta.url), 'utf8'), readFileSync(new URL('../site/whats-new.html', import.meta.url), 'utf8'),
    readFileSync(new URL('../site/whats-new.css', import.meta.url), 'utf8'), html, older].join('\n');
  for (const word of [/In the app/, /For developers/, /\bDevelopers?\b/, /\bAdded\b/, /audience/, /wn-where/]) assert.doesNotMatch(page, word);
});

test('a release picture shows from the copy the deploy puts beside the page, since GitHub serves release files as downloads', () => {
  const url = 'https://github.com/owner/repo/releases/download/v0.33.0/note-0.32.0-undo.svg';
  assert.equal(local(url), 'notes/v0.33.0/note-0.32.0-undo.svg');
  assert.match(render({ entries: [{ version: '0.32.0', date: '2026-12-12', sentence: 'x', picture: url }] }),
    /<img class="wn-media" src="notes\/v0\.33\.0\/note-0\.32\.0-undo\.svg"/);
  assert.equal(local('https://github.com/o/r/releases/download/app/note-149-text-sizes.svg'), 'notes/app/note-149-text-sizes.svg');
  // Any other address is linked as it is; a name the deploy would not copy is never turned into a path.
  assert.equal(local('https://example.com/notes/retry.svg'), 'https://example.com/notes/retry.svg');
  assert.equal(local('https://github.com/o/r/releases/download/v1/a b.svg'), 'https://github.com/o/r/releases/download/v1/a b.svg');
  // The deploy copies exactly the files the page links: both use the same address rule.
  const page = readFileSync(new URL('../site/whats-new.js', import.meta.url), 'utf8');
  const deploy = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
  const rule = /\/\^https:\\\/\\\/github\\\.com[^\n]*?\$\//;
  assert.ok(rule.exec(page) && rule.exec(deploy), 'both name the rule');
  assert.equal(rule.exec(deploy)[0], rule.exec(page)[0]);
  assert.match(deploy, /--dir "site\/notes\/\$tag"/);
  assert.match(deploy, /if \[ -d notes \]; then cp -R notes \.\.\/_site\/; fi/);
});

test('every picture has alt text made of its note title and sentence', () => {
  const r = rows(render(feed));
  for (const [i, e] of ordered(feed).entries()) {
    const alt = /<img[^>]* alt="([^"]*)"/.exec(r[i])?.[1];
    assert.ok(alt, `alt of ${e.picture}`);
    const plain = s => s.replace(/`/g, '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (e.title) assert.ok(alt.includes(plain(e.title)), 'title in alt');
    assert.ok(alt.includes(plain(e.sentence)), 'sentence in alt');
  }
  assert.match(render({ entries: [{ version: '1.0.0', date: '2026-12-12', sentence: 'Say "hi"', picture: 'https://example.com/a.svg' }] }), /alt="Say &quot;hi&quot;"/);
});

test('at 1440 px each picture column is at least 420 px wide', () => {
  const css = readFileSync(new URL('../site/whats-new.css', import.meta.url), 'utf8');
  const col = /\.wn-row\s*\{[^}]*grid-template-columns:\s*(\d+)px/.exec(css);
  assert.ok(col && Number(col[1]) >= 420, `picture column is ${col?.[1]} px`);
  const wide = css.split('@media')[0];
  assert.ok(wide.includes('.wn-row'), 'the width rule applies outside the narrow query');
  // The text column keeps room: page 1240 wide less padding, the 188 px rail and the 28 px gap leave over 300 px.
  assert.ok(1240 - 188 - 28 - Number(col[1]) - 2 * 32 >= 300);
});
