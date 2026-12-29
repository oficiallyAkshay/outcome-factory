// The size of each attachment (width and height of a picture, bytes of any file) is read once when the file is stored and sent with
// the question list, one question and the ticket (src/image-size.mjs, src/questions.mjs, src/attachments.mjs, src/attachment-sizes.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { open } from '../src/db.mjs';
import { createApi } from '../src/api.mjs';
import { ask } from '../src/questions.mjs';
import { imageSize } from '../src/image-size.mjs';
import { backfillSizes } from '../src/attachment-sizes.mjs';

const be32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const be16 = n => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
const le16 = n => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const le24 = n => Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);
const png = (w, h) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), be32(13), Buffer.from('IHDR'), be32(w), be32(h), Buffer.alloc(9)]);
const gif = (w, h) => Buffer.concat([Buffer.from('GIF89a'), le16(w), le16(h), Buffer.alloc(4)]);
const webpX = (w, h) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(4), Buffer.alloc(4), le24(w - 1), le24(h - 1), Buffer.alloc(4)]);
const webpL = (w, h) => { const v = Buffer.alloc(4); v.writeUInt32LE((w - 1) | ((h - 1) << 14)); return Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8L'), Buffer.alloc(4), Buffer.from([0x2f]), v, Buffer.alloc(4)]); };
const webpLossy = (w, h) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(4), Buffer.alloc(3), Buffer.from([0x9d, 0x01, 0x2a]), le16(w), le16(h), Buffer.alloc(4)]);
// An Exif block with one orientation entry (big endian).
const exif = turn => { const t = Buffer.concat([Buffer.from('MM'), be16(42), be32(8), be16(1), be16(0x0112), be16(3), be32(1), be16(turn), be16(0), be32(0)]); return Buffer.concat([Buffer.from([0xff, 0xe1]), be16(t.length + 8), Buffer.from('Exif\0\0'), t]); };
const jpeg = (w, h, turn) => Buffer.concat([Buffer.from([0xff, 0xd8]), turn ? exif(turn) : Buffer.alloc(0), Buffer.from([0xff, 0xc0]), be16(17), Buffer.from([8]), be16(h), be16(w), Buffer.alloc(10)]);

const ASK = { need: { kind: 'ticket' }, suggestion: 'yes', evidence: ['a test'], text: 'Which look?' };
const fresh = () => { const db = open(); db.upsertTicket({ id: 'T-1', source: 'local' }); return db; };
const get = async (db, path) => {
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try { return await (await fetch(`http://127.0.0.1:${srv.address().port}${path}`)).json(); } finally { srv.close(); }
};

test('attachment size: each type', () => {
  assert.deepEqual(imageSize(png(640, 480)), { width: 640, height: 480 });
  assert.deepEqual(imageSize(gif(33, 21)), { width: 33, height: 21 });
  assert.deepEqual(imageSize(webpX(800, 600)), { width: 800, height: 600 });
  assert.deepEqual(imageSize(webpL(321, 123)), { width: 321, height: 123 });
  assert.deepEqual(imageSize(webpLossy(300, 200)), { width: 300, height: 200 });
  assert.deepEqual(imageSize(jpeg(40, 20)), { width: 40, height: 20 });
  assert.deepEqual(imageSize(jpeg(40, 20, 1)), { width: 40, height: 20 });
  assert.deepEqual(imageSize(jpeg(40, 20, 6)), { width: 20, height: 40 }); // turned by its orientation mark
  assert.deepEqual(imageSize(jpeg(40, 20, 8)), { width: 20, height: 40 });
});

test('attachment size: not a picture', () => {
  assert.equal(imageSize(Buffer.from('<html><body>hi</body></html>')), null);
  assert.equal(imageSize(Buffer.from('%PDF-1.4\n')), null);
  assert.equal(imageSize(png(10, 10).subarray(0, 14)), null); // broken
  assert.equal(imageSize(jpeg(40, 20).subarray(0, 8)), null);
  assert.equal(imageSize(png(0, 5)), null); // never 0
  const db = fresh();
  const html = db.putBlob(Buffer.from('<html></html>'), 'text/html'), bad = db.putBlob(png(10, 10).subarray(0, 14), 'image/png');
  assert.equal(ask(db, 'T-1', { ...ASK, attachments: [{ hash: html, name: 'a.html', type: 'text/html' }, { hash: bad, name: 'b.png', type: 'image/png' }] }), 1);
  const [a, b] = db.entries('T-1', 'question')[0].body.attachments;
  assert.equal(a.bytes, 13); assert.ok(!('width' in a) && !('height' in a));
  assert.ok(b.bytes > 0); assert.ok(!('width' in b));
});

test('attachment size: every route', async () => {
  const db = fresh();
  const hash = db.putBlob(png(640, 480), 'image/png');
  ask(db, 'T-1', { ...ASK, attachments: [{ hash, name: 'a.png', type: 'image/png' }] });
  const want = { width: 640, height: 480, bytes: png(640, 480).length };
  const list = await get(db, '/api/questions?state=open');
  assert.deepEqual([list[0].attachments[0].width, list[0].attachments[0].height, list[0].attachments[0].bytes], [want.width, want.height, want.bytes]);
  const one = await get(db, '/api/tickets/T-1');
  const q = one.entries.find(e => e.kind === 'question').body.attachments[0];
  assert.deepEqual([q.width, q.height, q.bytes], [want.width, want.height, want.bytes]);
  const srv = createApi(db).listen(0, '127.0.0.1');
  await new Promise(r => srv.once('listening', r));
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/tickets/T-1/attachments?name=s.png`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png(7, 9) });
    const made = await r.json();
    assert.deepEqual([made.width, made.height, made.bytes], [7, 9, png(7, 9).length]);
  } finally { srv.close(); }
  const entry = (await get(db, '/api/tickets/T-1')).entries.find(e => e.kind === 'attachment').body;
  assert.deepEqual([entry.width, entry.height, entry.bytes], [7, 9, png(7, 9).length]);
});

test('attachment size: old files', async () => {
  const db = fresh();
  const hash = db.putBlob(png(50, 60), 'image/png');
  // As stored before the change: no size fields.
  db.addEntry({ ticket: 'T-1', kind: 'question', round: 1, key: 'q:T-1:1', body: { text: 'Old?', choices: [], class: 'owner', suggestion: 'a', evidence: 'e', attachments: [{ hash, name: 'old.png', type: 'image/png' }, { hash: 'f'.repeat(64), name: 'gone.png', type: 'image/png' }] } });
  const r = await backfillSizes(db, { log: console.log });
  assert.equal(r.stamped, 1); assert.equal(r.skipped, 1); // the lost file is skipped and does not stop the rest
  const [a, gone] = (await get(db, '/api/questions?state=open'))[0].attachments; // as a read sends them
  assert.deepEqual([a.width, a.height], [50, 60]); assert.ok(a.bytes > 0);
  assert.ok(!('bytes' in gone));
});

test('attachment size: file first', () => {
  const db = fresh();
  const events = [];
  assert.throws(() => ask(db, 'T-1', { ...ASK, attachments: [{ hash: 'a'.repeat(64), name: 'x.png', type: 'image/png' }] }), /not stored/);
  assert.equal(db.entries('T-1', 'question').length, 0); // nothing was announced
  void events;
});

test('attachment size: no file read', async () => {
  const db = fresh();
  const hash = db.putBlob(png(640, 480), 'image/png');
  ask(db, 'T-1', { ...ASK, attachments: [{ hash, name: 'a.png', type: 'image/png' }] });
  let reads = 0;
  const blob = db.blob.bind(db);
  db.blob = h => { reads++; return blob(h); };
  const list = await get(db, '/api/questions?state=open');
  assert.equal(list.length, 1);
  assert.equal(reads, 0);
});
