// The motion capture (scripts/motion.mjs): a feature's capture is a silent loop of 6 seconds or less, a longer or louder one is
// refused, each fallback (a still, then type only) raises an alarm on the feature's ticket, and motion files stay out of git.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { open } from '../src/db.mjs';
import { MAX_SECONDS, mp4Facts, motionFault, captureFeature } from '../scripts/motion.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

// A minimal MP4: the boxes the check reads (moov, mvhd, trak, mdia, hdlr), one track per handler named.
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};
const mvhd = (seconds, timescale = 1000) => {
  const b = Buffer.alloc(100);
  b.writeUInt32BE(timescale, 12);
  b.writeUInt32BE(Math.round(seconds * timescale), 16);
  return box('mvhd', b);
};
const hdlr = kind => { const b = Buffer.alloc(24); b.write(kind, 8, 'latin1'); return box('hdlr', b); };
const mp4 = (seconds, handlers = ['vide']) =>
  Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', mvhd(seconds), ...handlers.map(h => box('trak', box('mdia', hdlr(h)))))]);

const folder = () => mkdtempSync(join(tmpdir(), 'of-motion-test-'));
const engine = () => open(':memory:');

test('a capture of 6 seconds or less with no audio track passes, and ships as motion with no alarm', async () => {
  assert.equal(MAX_SECONDS, 6);
  assert.deepEqual(mp4Facts(mp4(5.5)), { seconds: 5.5, audio: false, video: true });
  assert.equal(motionFault(mp4(6)), null);
  const dir = folder(), db = engine();
  const got = await captureFeature({ ticket: 'T-1', dir, db,
    record: async ({ file, seconds }) => { assert.ok(seconds <= 6); writeFileSync(file, mp4(seconds)); },
    still: async () => assert.fail('no still when the motion worked') });
  assert.equal(got.kind, 'motion');
  assert.ok(existsSync(got.file));
  assert.deepEqual(db.alarms('T-1'), []);
});

test('a capture longer than 6 seconds, or with an audio track, is refused', () => {
  assert.match(motionFault(mp4(6.5)), /6\.5 seconds, longer than 6/);
  assert.match(motionFault(mp4(4, ['vide', 'soun'])), /audio track/);
  assert.match(motionFault(mp4(4, [])), /no video track/);
  assert.match(motionFault(Buffer.from('not a video')), /not an MP4/);
});

test('a refused capture is deleted, a still ships, and the still fallback writes an alarm on its ticket', async () => {
  const dir = folder(), db = engine();
  let made;
  const got = await captureFeature({ ticket: 'T-2', dir, db,
    record: async ({ file }) => { made = file; writeFileSync(file, mp4(9)); },
    still: async ({ file }) => writeFileSync(file, 'png') });
  assert.equal(got.kind, 'still');
  assert.ok(!existsSync(made), 'the refused motion file is gone');
  assert.ok(existsSync(got.file));
  const [a] = db.alarms('T-2');
  assert.equal(a.ticket, 'T-2');
  assert.match(a.text, /^T-2 ships a still, not motion: the capture runs 9 seconds, longer than 6/);
});

test('when the still fails too the feature ships type only, and that writes a second alarm on its ticket', async () => {
  const dir = folder(), db = engine();
  const got = await captureFeature({ ticket: 'T-3', dir, db,
    record: async () => { throw new Error('the browser did not start'); },
    still: async () => { throw new Error('no screen'); } });
  assert.equal(got.kind, 'type');
  assert.equal(got.file, null);
  const texts = db.alarms('T-3').map(a => a.text).sort();
  assert.equal(texts.length, 2);
  assert.match(texts[0], /^T-3 ships a still, not motion: the browser did not start/);
  assert.match(texts[1], /^T-3 ships type only, no motion and no still: no screen/);
});

test('.gitignore keeps motion files out of git', () => {
  for (const f of ['.motion/T-1.mp4', '.motion/T-1.png']) {
    const r = spawnSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: root });
    assert.equal(r.status, 0, `${f} is not ignored`);
  }
});
