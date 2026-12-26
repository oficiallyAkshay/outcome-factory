// The repository vouches for its own file kinds in .github/spillproof.json (a note recording, a font, Claude Code config, a
// version file, a stream fixture), and no tracked image carries hidden metadata (Spillproof never waives that).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const files = () => execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean);
const globRe = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*') + '$');
const WAIVABLE = ['disallowed-dir', 'disallowed-file', 'binary-file'];

test('the settings file holds only sound pathAllow entries, each with a reason and a file to cover', () => {
  assert.ok(existsSync('.github/spillproof.json'), 'the settings file is missing');
  const j = JSON.parse(readFileSync('.github/spillproof.json', 'utf8'));
  assert.deepEqual(Object.keys(j), ['pathAllow']);
  const tracked = files();
  const globs = j.pathAllow.map((e) => e.glob);
  for (const want of ['.github/notes/*.mp4', 'site/assets/inter/*.woff2', '.claude/**', 'cell/VERSION', 'tests/fixtures/claude-stream.jsonl']) assert.ok(globs.includes(want), `no entry for ${want}`);
  for (const e of j.pathAllow) {
    assert.ok(e.rules.length && e.rules.every((r) => WAIVABLE.includes(r)), `${e.glob}: a rule that cannot be waived`);
    assert.ok(e.reason.trim().length > 8, `${e.glob}: no reason`);
    assert.ok(tracked.some((f) => globRe(e.glob).test(f)), `${e.glob}: covers no tracked file`);
  }
});

// The same markers Spillproof reads: PNG text chunks, JPEG comment and application segments, a GIF comment block.
function hasMetadata(f, b) {
  if (b.readUInt32BE(0) === 0x89504e47) {
    for (let o = 8; o + 12 <= b.length;) { const len = b.readUInt32BE(o); if (['tEXt', 'zTXt', 'iTXt', 'eXIf'].includes(b.toString('latin1', o + 4, o + 8))) return true; o += 12 + len; }
  } else if (b[0] === 0xff && b[1] === 0xd8) {
    for (let o = 2; o + 4 <= b.length && b[o] === 0xff;) { const m = b[o + 1]; if (m === 0xda) break; if (m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xee)) return true; o += 2 + b.readUInt16BE(o + 2); }
  } else if (b.toString('latin1', 0, 3) === 'GIF') return b.includes(Buffer.from([0x21, 0xfe])) || b.toString('latin1').includes('XMP DataXMP');
  return false;
}

test('no tracked png, jpg or gif carries hidden metadata', () => {
  const bad = files().filter((f) => /\.(png|jpe?g|gif)$/i.test(f)).filter((f) => hasMetadata(f, readFileSync(f)));
  assert.deepEqual(bad, []);
});
