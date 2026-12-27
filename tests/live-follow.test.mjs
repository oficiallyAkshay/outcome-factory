import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { open } from '../src/db.mjs';
import { ask, answer } from '../src/questions.mjs';
import { followLive } from '../src/live-follow.mjs';

const shot = (w, h, boxes = []) => {
  const rows = [];
  for (let y = 0; y < h; y++) { const r = Buffer.alloc(w + 1); for (let x = 0; x < w; x++) r[x + 1] = boxes.some(([bx, by, bw, bh]) => x >= bx && x < bx + bw && y >= by && y < by + bh) ? 30 : 235; rows.push(r); }
  const chunk = (tag, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(tag, 4, 'latin1'); d.copy(b, 8); return b; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
};
const HEAD = [20, 20, 200, 40], FOOT = [20, 340, 200, 40];
const FILES = { 'base.png': shot(400, 400), 'head.png': shot(400, 400, [HEAD]), 'foot.png': shot(400, 400, [FOOT]) };
const bytesOf = r => FILES[r] ?? null;
const change = (name, after) => ({ name, text: `The ${name} changes.`, page: '/p', pairs: [{ size: '400x400', before: 'base.png', after }] });

function world() {
  const db = open(':memory:');
  db.upsertTicket({ id: 'T-1', source: 'local', title: 'Look', job: 'build', intent: 'open' });
  ask(db, 'T-1', { text: 'Which look do you want?', choices: ['Yes'], need: { kind: 'step', step: 'make' }, suggestion: 'Yes', evidence: ['the pictures'], changes: [change('header', 'head.png'), change('footer', 'foot.png')] });
  assert.ok(answer(db, 'T-1', { round: 1, choice: 'Yes', kept: ['footer'] }));
  const filed = [], state = { merged: true, released: true, live: {}, on: true };
  const pass = () => followLive(db, { on: () => state.on, merged: () => state.merged, released: () => state.released, bytesOf,
    shoot: async c => state.live[c.name], file: async (rec, c, why) => { filed.push([c.name, why]); return `FIX-${filed.length}`; } });
  return { db, state, filed, pass, live: () => db.questionView('T-1', 1)?.live };
}
const png = (bytes, ref = 'live.png') => ({ bytes, ref });

test('a shipped and a kept change are each stored with their own live state', async () => {
  const w = world();
  w.state.live = { header: png(FILES['head.png']), footer: png(FILES['base.png']) };
  await w.pass();
  assert.equal(w.live().header.state, 'matches'); assert.equal(w.live().footer.state, 'matches');
  assert.deepEqual(w.filed, []);
});

test('a change that differs files exactly one fix ticket, and a run again files no second', async () => {
  const w = world();
  w.state.live = { header: png(shot(400, 400, [[20, 20, 100, 40]]), 'live-h.png'), footer: png(FILES['base.png']) };
  await w.pass(); await w.pass();
  assert.equal(w.live().header.state, 'differs'); assert.equal(w.live().header.fix, 'FIX-1'); assert.equal(w.live().header.after, 'live-h.png');
  assert.equal(w.filed.length, 1);
});

test('a live page that cannot be read stores not-compared with its reason', async () => {
  const w = world();
  w.state.live = { header: { error: 'sign-in needed' }, footer: undefined };
  await w.pass();
  assert.equal(w.live().header.state, 'not-compared'); assert.match(w.live().header.why, /sign-in needed/);
  assert.equal(w.live().footer.state, 'not-compared'); assert.deepEqual(w.filed, []);
});

test('a change whose release is not live has no result until the release comes', async () => {
  const w = world();
  w.state.released = false; w.state.live = { header: png(FILES['head.png']), footer: png(FILES['base.png']) };
  assert.deepEqual(await w.pass(), []); assert.equal(w.live(), undefined);
  w.state.released = true;
  await w.pass();
  assert.equal(w.live().header.state, 'matches');
});

test('with cards.reviews off an answered question gets no live check', async () => {
  const w = world();
  w.state.on = false; w.state.live = { header: png(FILES['head.png']), footer: png(FILES['base.png']) };
  assert.deepEqual(await w.pass(), []); assert.equal(w.live(), undefined);
});
