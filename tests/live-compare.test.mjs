import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { judgeLive } from '../src/live-compare.mjs';

const shot = (w, h, boxes = []) => {
  const rows = [];
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(w + 1); for (let x = 0; x < w; x++) r[x + 1] = boxes.some(([bx, by, bw, bh]) => x >= bx && x < bx + bw && y >= by && y < by + bh) ? 30 : 235; rows.push(r); }
  const chunk = (tag, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(tag, 4, 'latin1'); d.copy(b, 8); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
};
const HEAD = [20, 20, 200, 40], FOOT = [20, 340, 200, 40], CLOCK = [300, 10, 60, 20];
const FILES = { 'base.png': shot(400, 400, [CLOCK]), 'head.png': shot(400, 400, [CLOCK, HEAD]), 'foot.png': shot(400, 400, [CLOCK, FOOT]) };
const bytesOf = r => FILES[r] ?? null;
const change = (name, after, more = {}) => ({ name, text: `The ${name} changes.`, page: '/p', pairs: [{ size: '400x400', before: 'base.png', after, ...more }] });
const run = (changes, kinds, lives) => { const filed = []; const r = judgeLive({ changes, kinds, bytesOf, liveOf: c => lives[c.name], file: (c, why) => { filed.push([c.name, why]); return `FIX-${filed.length}`; } }); return { r, filed }; };
const ok = (bytes, ref = 'live.png') => ({ bytes, ref });

test('a live page that looks like the after picture matches and files nothing', () => {
  const { r, filed } = run([change('header', 'head.png')], {}, { header: ok(shot(400, 400, [CLOCK, HEAD])) });
  assert.equal(r.header.state, 'matches'); assert.equal(r.header.fix, null); assert.deepEqual(filed, []);
});

test('a real difference shows both pictures and files one fix', () => {
  const { r, filed } = run([change('header', 'head.png')], {}, { header: ok(shot(400, 400, [CLOCK, [20, 20, 100, 40]]), 'live-x.png') });
  assert.equal(r.header.state, 'differs'); assert.equal(r.header.before, 'head.png'); assert.equal(r.header.after, 'live-x.png'); assert.equal(r.header.fix, 'FIX-1'); assert.equal(filed.length, 1);
});

test('a page whose only difference is a moving time still matches', () => {
  const live = shot(400, 400, [[300, 10, 40, 20], HEAD]);
  const { r } = run([change('header', 'head.png', { ignore: [{ x: 290, y: 0, width: 110, height: 40 }] })], {}, { header: ok(live) });
  assert.equal(r.header.state, 'matches');
});

test('a page that cannot be read is never said to match', () => {
  for (const live of [{ error: 'sign-in needed' }, null, { bytes: Buffer.from('not a picture') }, ok(shot(300, 400, [HEAD]))]) {
    const { r, filed } = run([change('header', 'head.png')], {}, { header: live });
    assert.equal(r.header.state, 'not-compared'); assert.ok(r.header.why); assert.equal(r.header.fix, null); assert.deepEqual(filed, []);
  }
});

test('a live page with the old look never matches a shipped change', () => {
  const { r } = run([change('header', 'head.png')], { header: 'shipped' }, { header: ok(FILES['base.png']) });
  assert.equal(r.header.state, 'differs'); assert.match(r.header.why, /still has the before look/);
});

test('a shipped and a kept change are each judged alone', () => {
  const changes = [change('header', 'head.png'), change('footer', 'foot.png')];
  const live = shot(400, 400, [CLOCK, HEAD]); // header shipped, footer kept at its before look
  const { r } = run(changes, { header: 'shipped', footer: 'kept' }, { header: ok(live), footer: ok(live) });
  assert.equal(r.header.state, 'matches'); assert.equal(r.footer.state, 'matches');
  const bad = run(changes, { header: 'shipped', footer: 'kept' }, { header: ok(live), footer: ok(shot(400, 400, [CLOCK, FOOT])) });
  assert.equal(bad.r.header.state, 'matches'); assert.equal(bad.r.footer.state, 'differs'); assert.equal(bad.r.footer.before, 'base.png'); assert.equal(bad.filed.length, 1);
});

test('a change whose release is not live is left out', () => {
  const { r } = run([{ ...change('header', 'head.png'), released: false }], {}, {});
  assert.deepEqual(r, {});
});
