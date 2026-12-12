// The homepage demo says only true, new lines, its labels are spaced, and its dead toolbar controls show as not clickable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../site/${p}`, import.meta.url), 'utf8');

test('the story picker makes no "real runs" claim', () => {
  assert.doesNotMatch(read('story3.js'), /real runs/i);
});

test('the verdict captions say what each line found', () => {
  const s = read('scenes/verdict.js');
  assert.doesNotMatch(s, /bc\('Line (two|three)\.'\)/);
});

test('the work streams caption does not repeat its heading', () => {
  assert.doesNotMatch(read('scenes/streams.js'), /Every stream runs at once/);
});

test('the toolbar spaces its count, drops the stray key letter, and disables the controls the demo does not wire', () => {
  const s = read('appui.js');
  const tb = s.slice(s.indexOf('function toolbar('), s.indexOf('// ---- canvas'));
  assert.match(tb, /createTextNode\(ws\.label \+ ' '\)/);
  assert.doesNotMatch(tb, /el\('kbd', null, 'n'\)/);
  for (const v of ['pause', 'find', 'fit', 'mv']) assert.match(tb, new RegExp(`\\b${v}\\.disabled = true`), v);
});
