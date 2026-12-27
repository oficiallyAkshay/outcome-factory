import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask, takeInstructions } from '../src/questions.mjs';
import { attachmentsOf } from '../src/attachment-files.mjs';
import { cutPng } from '../src/spot.mjs';

// A PNG of w x h RGBA pixels; pixel (x, y) is [x, y, 7, 255].
function png(w, h) {
  const rows = [];
  for (let y = 0; y < h; y++) { const r = [0]; for (let x = 0; x < w; x++) r.push(x, y, 7, 255); rows.push(Buffer.from(r)); }
  const chunk = (tag, d) => { const o = Buffer.alloc(12 + d.length); o.writeUInt32BE(d.length, 0); o.write(tag, 4, 'latin1'); d.copy(o, 8); o.writeUInt32BE(crc32(o.subarray(4, 8 + d.length)) >>> 0, 8 + d.length); return o; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const pixels = buf => { const b = Buffer.from(buf); const d = []; let o = 8, w = 0, h = 0; while (o + 8 <= b.length) { const len = b.readUInt32BE(o), t = b.toString('latin1', o + 4, o + 8); if (t === 'IHDR') { w = b.readUInt32BE(o + 8); h = b.readUInt32BE(o + 12); } if (t === 'IDAT') d.push(b.subarray(o + 8, o + 8 + len)); o += 12 + len; } return { w, h, raw: inflateSync(Buffer.concat(d)) }; };

async function setup() {
  const db = open();
  db.upsertTicket({ id: 'T-1', source: 't', title: 'Make the board', rank: 1 });
  db.upsertTicket({ id: 'T-2', source: 't', title: 'Other', rank: 2 });
  const shot = db.putBlob(png(10, 10), 'image/png'), other = db.putBlob(png(8, 8), 'image/png');
  ask(db, 'T-1', { text: 'Which one do you want merged?', choices: [{ label: 'Round corners', image: shot }, { label: 'Square' }], need: { kind: 'ticket' }, suggestion: 'Round corners', evidence: 'the mock' });
  const srv = createApi(db, {}).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  const post = (spot, text = 'make this part smaller', ticket = 'T-1') => fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/${ticket}/notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, spot }) });
  return { db, srv, post, shot, other };
}

test('a build gets the note words, the cut picture and the name of the change', async () => {
  const { db, srv, post, shot } = await setup();
  const r = await post({ picture: shot, x: 0.2, y: 0.3, w: 0.4, h: 0.5 });
  assert.equal(r.status, 201);
  const [text] = takeInstructions(db, 'T-1', 'run1', 'build');
  assert.match(text, /make this part smaller/);
  assert.match(text, /Round corners/);
  const file = attachmentsOf(db, 'T-1').find(a => text.includes(a.name));
  assert.ok(file, 'the instruction names the cut file kept on the ticket');
  const cut = pixels(db.blob(file.hash).data);
  assert.deepEqual([cut.w, cut.h], [4, 5]);
  assert.deepEqual([...cut.raw.subarray(1, 5)], [2, 3, 7, 255]); // the first pixel of the cut is pixel (2, 3)
  assert.equal(db.openQuestion('T-1').round, 1, 'the note answers nothing');
  srv.close();
});

test('a spot outside the picture, or on a picture of another question, is refused', async () => {
  const { db, srv, post, shot, other } = await setup();
  assert.equal((await post({ picture: shot, x: 0.7, y: 0, w: 0.5, h: 0.5 })).status, 400);
  assert.equal((await post({ picture: shot, x: -0.1, y: 0, w: 0.5, h: 0.5 })).status, 400);
  assert.equal((await post({ picture: shot, x: 0, y: 0, w: 0, h: 0.5 })).status, 400);
  const elsewhere = await post({ picture: other, x: 0, y: 0, w: 0.5, h: 0.5 });
  assert.equal(elsewhere.status, 400);
  assert.match((await elsewhere.json()).error ?? '', /not in the question/);
  assert.equal(takeInstructions(db, 'T-1', 'run1', 'build').length, 0);
  assert.equal(attachmentsOf(db, 'T-1').length, 0);
  assert.equal((await post({ picture: shot, x: 0, y: 0, w: 1, h: 1 }, 'x', 'T-2')).status, 400, 'a ticket with no open question has no picture to mark');
  srv.close();
});

test('cutPng gives null for a file that is no PNG', () => {
  assert.equal(cutPng(Buffer.from('nope'), { x: 0, y: 0, w: 1, h: 1 }), null);
});
