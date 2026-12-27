// A note that marks a spot on a picture of the open question: { picture, x, y, w, h } with the box as parts of the picture's width
// and height. The engine cuts that part out of the picture, keeps it on the ticket as a file, and gives the build the note, the cut
// and the name of the change the picture shows. A note alone answers nothing and stops nothing: the build reads it at its next step.
import { deflateSync, inflateSync, crc32 } from 'node:zlib';
import { httpError } from './http-error.mjs';
import { picturesOf } from './questions.mjs';

const SLACK = 1e-9;
const parts = ['x', 'y', 'w', 'h'];

// A cut of an 8-bit, non-interlaced PNG: the box in pixels, the same colour kind. Null for a picture it cannot read.
export function cutPng(buf, box) {
  try { return cut(Buffer.from(buf ?? []), box); } catch { return null; }
}
function cut(b, box) {
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) return null;
  let o = 8, width = 0, height = 0, depth = 0, type = 0, laced = 0, head = null;
  const data = [], extra = [];
  while (o + 8 <= b.length) {
    const len = b.readUInt32BE(o), tag = b.toString('latin1', o + 4, o + 8), d = b.subarray(o + 8, o + 8 + len);
    if (tag === 'IHDR') { [width, height, depth, type, laced] = [d.readUInt32BE(0), d.readUInt32BE(4), d[8], d[9], d[12]]; head = d; }
    else if (tag === 'IDAT') data.push(d);
    else if (tag === 'PLTE' || tag === 'tRNS') extra.push([tag, d]);
    else if (tag === 'IEND') break;
    o += 12 + len;
  }
  const px = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (depth !== 8 || laced || !px || !width || !height) return null;
  const x0 = Math.floor(box.x * width + SLACK), y0 = Math.floor(box.y * height + SLACK);
  const w = Math.max(1, Math.min(width - x0, Math.round(box.w * width))), h = Math.max(1, Math.min(height - y0, Math.round(box.h * height)));
  const raw = inflateSync(Buffer.concat(data)), stride = width * px;
  if (raw.length < (stride + 1) * height) return null;
  const rows = [];
  let prev = Buffer.alloc(stride), p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++], cur = Buffer.alloc(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= px ? cur[x - px] : 0, up = prev[x], c = x >= px ? prev[x - px] : 0, r = raw[p++];
      let v = r;
      if (f === 1) v = r + a;
      else if (f === 2) v = r + up;
      else if (f === 3) v = r + ((a + up) >> 1);
      else if (f === 4) { const q = a + up - c, pa = Math.abs(q - a), pb = Math.abs(q - up), pc = Math.abs(q - c); v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c); }
      cur[x] = v & 255;
    }
    if (y >= y0 && y < y0 + h) rows.push(Buffer.concat([Buffer.from([0]), cur.subarray(x0 * px, (x0 + w) * px)]));
    prev = cur;
  }
  const chunk = (tag, d) => {
    const out = Buffer.alloc(12 + d.length);
    out.writeUInt32BE(d.length, 0); out.write(tag, 4, 'latin1'); d.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + d.length)) >>> 0, 8 + d.length);
    return out;
  };
  const ihdr = Buffer.from(head); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  return Buffer.concat([b.subarray(0, 8), chunk('IHDR', ihdr), ...extra.map(([t, d]) => chunk(t, d)), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

// The spot as the question allows it, or a refusal (400) that says why: { picture, caption, box }.
export function checkSpot(db, ticket, spot) {
  if (!spot || typeof spot !== 'object' || Array.isArray(spot)) throw httpError(400, 'spot must be { picture, x, y, w, h }');
  const q = db.openQuestion(ticket);
  if (!q) throw httpError(400, 'a spot needs an open question: there is no picture to mark');
  const shown = picturesOf(q.body).find(p => p.image === spot.picture);
  if (typeof spot.picture !== 'string' || !shown) throw httpError(400, 'the spot is on a picture that is not in the question');
  const box = {};
  for (const k of parts) {
    if (typeof spot[k] !== 'number' || !Number.isFinite(spot[k])) throw httpError(400, `spot.${k} must be a number`);
    box[k] = spot[k];
  }
  if (box.x < 0 || box.y < 0 || box.w <= 0 || box.h <= 0 || box.x + box.w > 1 + SLACK || box.y + box.h > 1 + SLACK) throw httpError(400, 'the spot is outside the picture: x, y, w and h are parts of its width and height, and the box must lie inside it');
  return { picture: shown.image, caption: shown.caption ?? '', box, round: q.round };
}

// Keep the note with its spot: the cut as a file on the ticket and one instruction for the build. Returns { key, added, cut }.
export function keepSpot(db, ticket, { key, text }, spot) {
  const found = checkSpot(db, ticket, spot);
  const blob = db.blob(found.picture);
  const png = blob && cutPng(blob.data ?? blob, found.box);
  if (!png) throw httpError(400, 'the picture of the spot cannot be cut: it is no 8-bit PNG');
  const name = `spot-${found.picture.slice(0, 8)}-${[found.box.x, found.box.y, found.box.w, found.box.h].map(v => Math.round(v * 1000)).join('-')}.png`;
  const hash = db.putBlob(png, 'image/png');
  const change = found.caption || db.ticket(ticket)?.title || ticket;
  const pct = v => `${Math.round(v * 100)}%`, { x, y, w, h } = found.box;
  const words = `The owner marked a spot on the picture of the change "${change}" (the box starts ${pct(x)} from the left and ${pct(y)} from the top, and is ${pct(w)} wide and ${pct(h)} high) and wrote: ${text}\nThe cut of the picture is the file ${name} in your attachments folder.`;
  return db.tx(() => {
    db.addEntry({ ticket, kind: 'attachment', key: `attachment:${ticket}:${hash}:${name}`, body: { name, type: 'image/png', size: png.length, hash, url: null } });
    const added = db.addEntry({ ticket, kind: 'instruction', key, body: { text: words, note: text } });
    return { key, added: !!added, cut: hash };
  });
}
