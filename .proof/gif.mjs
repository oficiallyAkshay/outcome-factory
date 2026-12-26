import fs from 'node:fs';
function decode(data, minCode) {
  const clear = 1 << minCode, eoi = clear + 1; let size = minCode + 1, next = eoi + 1;
  let dict = []; const out = []; let bits = 0, acc = 0, prev = null, i = 0;
  const reset = () => { dict.length = clear + 2; size = minCode + 1; next = eoi + 1; prev = null; };
  const expand = (c) => { const r = []; while (c !== null) { r.push(dict[c].s); c = dict[c].p; } return r.reverse(); };
  for (let c0 = 0; c0 < clear; c0++) dict[c0] = { s: c0, p: null };
  while (true) {
    while (bits < size && i < data.length) { acc |= data[i++] << bits; bits += 8; }
    if (bits < size) break;
    const code = acc & ((1 << size) - 1); acc >>>= size; bits -= size;
    if (code === clear) { reset(); continue; } if (code === eoi) break;
    let entry;
    if (prev === null) entry = [code];
    else if (code < next) entry = expand(code);
    else entry = [...expand(prev)], entry.push(entry[0]);
    if (prev !== null && next < 4096) { dict[next++] = { s: entry[0], p: prev }; if (next === (1 << size) && size < 12) size++; }
    for (const e of entry) out.push(e); prev = code;
    if (prev !== null && dict[prev] === undefined) throw new Error('bad');
  }
  return out;
}
function encode(px, minCode, resetEvery) {
  const clear = 1 << minCode, eoi = clear + 1; const bytes = []; let acc = 0, bits = 0;
  const put = (c, s) => { acc |= c << bits; bits += s; while (bits >= 8) { bytes.push(acc & 255); acc >>>= 8; bits -= 8; } };
  let size, next, dict, emitted = 0;
  const init = () => { dict = new Map(); size = minCode + 1; next = eoi + 1; };
  init(); put(clear, size);
  let cur = px[0];
  for (let k = 1; k < px.length; k++) {
    const key = cur * 256 + px[k];
    if (dict.has(key)) { cur = dict.get(key); continue; }
    put(cur, size); emitted++;
    if (next < 4096) { dict.set(key, next++); if (next - 1 === (1 << size) && size < 12) size++; }
    if (next >= 4096 || (resetEvery && emitted % resetEvery === 0)) { put(clear, size); init(); }
    cur = px[k];
  }
  put(cur, size); emitted++;
  // decoder grows its table one entry behind the encoder after the first code
  put(eoi, size); if (bits) put(0, 8 - bits);
  return Buffer.from(bytes);
}
function subblocks(buf) { const p = []; for (let i = 0; i < buf.length; i += 255) { const c = buf.subarray(i, i + 255); p.push(Buffer.from([c.length]), c); } p.push(Buffer.from([0])); return Buffer.concat(p); }
export function rewrite(file, resetEvery) {
  const b = fs.readFileSync(file); const parts = []; let o = 13; const fl = b[10]; if (fl & 0x80) o += 3 * (2 << (fl & 7));
  parts.push(b.subarray(0, o));
  while (b[o] !== 0x3b) {
    if (b[o] === 0x21) { const s = o; o += 2; while (b[o] !== 0) o += b[o] + 1; o++; parts.push(b.subarray(s, o)); }
    else { const s = o; const f2 = b[o + 9]; o += 10; if (f2 & 0x80) o += 3 * (2 << (f2 & 7)); parts.push(b.subarray(s, o)); const min = b[o++]; const chunks = [];
      while (b[o] !== 0) { chunks.push(b.subarray(o + 1, o + 1 + b[o])); o += b[o] + 1; } o++;
      const data = Buffer.concat(chunks); const px = decode(data, min); parts.push(Buffer.from([min]), subblocks(encode(px, min, resetEvery))); }
  }
  parts.push(Buffer.from([0x3b])); return Buffer.concat(parts);
}
