import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeIndex, SHIPPED } from '../src/instructions.mjs';
import { browserLine } from '../src/signed-in-browser.mjs';
import { needsNote } from '../adapters/agent/remote.mjs';

const NO_NEED = 'When this work needs a page behind a sign-in, do not ask the owner: end blocked with `"needs": { "app": "<name>" }`; the known names are example, shop.';
const FILES = ['build.md', 'audit.md', 'review.md'];
const file = name => join(SHIPPED, name);
const apps = ['example', 'shop'];

test('a run with no browser need has only the one sentence in its prompt', () => {
  for (const name of FILES) {
    const t = composeIndex({ file: file(name), browser: { need: false, apps } }).text;
    assert.ok(t.includes(NO_NEED), `${name} holds the sentence`);
    assert.doesNotMatch(t, /OF_BROWSER_CDP|OF_BROWSER_ERROR|connectOverCDP|your own tabs/);
  }
});
test('a run with no need and no app in the settings gets nothing about the browser', () => {
  for (const name of FILES) {
    const t = composeIndex({ file: file(name), browser: { need: false, apps: [] } }).text;
    assert.doesNotMatch(t, /sign-in|OF_BROWSER/);
  }
  assert.doesNotMatch(composeIndex({ file: file('build.md') }).text, /needs": \{ "app"/);
});
test('a run with the need reads the paragraph, and not the sentence', () => {
  for (const name of FILES) {
    const t = composeIndex({ file: file(name), browser: { need: true, apps } }).text;
    assert.match(t, /Your tabs are signed in/);
    assert.match(t, /never type a password/i);
    assert.match(t, /never press "sign out"/i);
    assert.match(t, /never read or print a cookie/i);
    assert.match(t, /leave the tabs/i);
    assert.ok(!t.includes(NO_NEED));
  }
});
test('a custom index folder gets the paragraph by the same include', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-idx-'));
  try {
    mkdirSync(join(dir, 'index'));
    writeFileSync(join(dir, 'index/build.md'), '# Build\n\nMy own rule line.\n');
    const t = composeIndex({ file: join(dir, 'index/build.md'), browser: { need: true, apps } }).text;
    assert.match(t, /My own rule line/);
    assert.match(t, /Your tabs are signed in/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('no shipped file tells a worker the old way', () => {
  for (const f of readdirSync(SHIPPED).filter(n => n.endsWith('.md'))) {
    const t = readFileSync(file(f), 'utf8');
    assert.doesNotMatch(t, /a profile the owner signed in to once|local copy of the app|attach your browser tool to that address/, f);
  }
});
test('a run on another machine reads the same text, and the need names the engine machine browser', () => {
  assert.match(needsNote({ has: { here: ['mac'], other: ['mac'] } }, 'other'), /signed-in-browser/);
  assert.equal(composeIndex({ file: file('build.md'), browser: { need: false, apps } }).text, composeIndex({ file: file('build.md'), browser: { need: false, apps } }).text);
});
test('the doctor line reads the newest import and start rows, and says none yet when a file is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'of-state-'));
  try {
    assert.equal(browserLine(dir), 'last import: none yet; worker browser: none yet; last check: none yet');
    writeFileSync(join(dir, 'browser-imports.jsonl'), `${JSON.stringify({ at: '2026-01-01T00:00:00.000Z', result: 'old' })}\n${JSON.stringify({ at: '2026-01-02T03:04:05.000Z', result: 'ok' })}\n`);
    writeFileSync(join(dir, 'browser-starts.jsonl'), `${JSON.stringify({ at: '2026-01-02T03:05:00.000Z', state: 'running' })}\n${JSON.stringify({ at: '2026-01-02T03:06:00.000Z', check: 'passed' })}\nnot json\n`);
    assert.equal(browserLine(dir), 'last import: 2026-01-02T03:04:05.000Z ok; worker browser: running; last check: 2026-01-02T03:06:00.000Z passed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
