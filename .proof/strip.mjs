import fs from 'node:fs';
const [,, ...files] = process.argv;
for (const f of files) {
  let b = fs.readFileSync(f); const parts = [];
  if (b.readUInt32BE(0) === 0x89504e47) {
    parts.push(b.subarray(0, 8)); let o = 8;
    while (o + 12 <= b.length) {
      const len = b.readUInt32BE(o), t = b.toString('latin1', o + 4, o + 8);
      if (!['tEXt','zTXt','iTXt','eXIf'].includes(t)) parts.push(b.subarray(o, o + 12 + len));
      o += 12 + len; if (t === 'IEND') break;
    }
  } else if (b[0] === 0xff && b[1] === 0xd8) {
    parts.push(b.subarray(0, 2)); let o = 2;
    while (o + 4 <= b.length && b[o] === 0xff) {
      const m = b[o + 1]; if (m === 0xda) { parts.push(b.subarray(o)); o = b.length; break; }
      const len = b.readUInt16BE(o + 2);
      const flagged = m === 0xfe || (m >= 0xe1 && m <= 0xef && m !== 0xe2 && m !== 0xee);
      if (!flagged) parts.push(b.subarray(o, o + 2 + len));
      o += 2 + len;
    }
  } else continue;
  fs.writeFileSync(f, Buffer.concat(parts));
}
