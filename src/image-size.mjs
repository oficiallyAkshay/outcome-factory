// The width and height of a picture, read from its header (PNG, JPEG, GIF, WebP), and the size of a stored file in bytes.
// A leaf: no engine import. `imageSize(data)` is { width, height } or null for anything that is not a readable picture.
// A JPEG turned by its orientation mark (5 to 8) gives its sides as the page draws it.
const ok = (w, h) => (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 ? { width: w, height: h } : null);

function png(b) {
  return b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR' ? ok(b.readUInt32BE(16), b.readUInt32BE(20)) : null;
}
function gif(b) {
  return b.length >= 10 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6)) ? ok(b.readUInt16LE(6), b.readUInt16LE(8)) : null;
}
function webp(b) {
  if (b.length < 25 || b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8X') return b.length < 30 ? null : ok(1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
  if (kind === 'VP8L') { if (b[20] !== 0x2f) return null; const v = b.readUInt32LE(21); return ok((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1); }
  if (kind === 'VP8 ') return b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a ? ok(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff) : null;
  return null;
}
// The orientation (1 to 8) of an Exif block (the data after "Exif\0\0"), or 1.
function orientation(t) {
  if (t.length < 14) return 1;
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') return 1;
  const u16 = o => (le ? t.readUInt16LE(o) : t.readUInt16BE(o)), u32 = o => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  const at = u32(4);
  if (at + 2 > t.length) return 1;
  const n = u16(at);
  for (let i = 0; i < n; i++) {
    const o = at + 2 + i * 12;
    if (o + 12 > t.length) return 1;
    if (u16(o) === 0x0112) { const v = u16(o + 8); return v >= 1 && v <= 8 ? v : 1; }
  }
  return 1;
}
function jpeg(b) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let o = 2, turn = 1;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) { o++; continue; }
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; }
    const len = b.readUInt16BE(o + 2);
    if (len < 2) return null;
    if (m === 0xe1 && b.toString('latin1', o + 4, o + 10) === 'Exif\0\0') turn = orientation(b.subarray(o + 10, o + 2 + len));
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (o + 9 > b.length) return null;
      const h = b.readUInt16BE(o + 5), w = b.readUInt16BE(o + 7);
      return turn >= 5 ? ok(h, w) : ok(w, h);
    }
    if (m === 0xda) return null;
    o += 2 + len;
  }
  return null;
}
export function imageSize(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  try { return png(b) ?? jpeg(b) ?? gif(b) ?? webp(b); } catch { return null; }
}
// The fields an attachment carries: `bytes` always, `width` and `height` only for a picture that reads. Nothing is ever 0 or a guess.
export function sizeFields(data) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  return { ...(b.length ? { bytes: b.length } : {}), ...(imageSize(b) ?? {}) };
}
