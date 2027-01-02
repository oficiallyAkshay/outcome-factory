// Cleans what a release packs before it is packed: the package archive (npm pack) and the page archive (Pages artifact).
// Image files lose their metadata (jpeg segments other than the picture's own, png text/exif/time chunks, gif comment and
// application blocks, svg comments and metadata); text files lose home paths, private hosts and every word of the private list.
// Only counts by rule and kind of file are printed: never a found word. The private list is read as leak-scan reads it
// (OF_LEAK_WORDS or the list file of the engine Mac), in memory only.
//   node scripts/release-clean.mjs [--check] <dir> [<dir> ...]   cleans in place; with --check it changes nothing and exits 1 on a find
import { readFileSync, writeFileSync, readdirSync, lstatSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { leakWords } from './leak-scan.mjs';

const KEEP_HOMES = 'node|runner|user|root|app|nobody';
const HOME_PATH = new RegExp(`(/Users/|/home/)(?!(?:${KEEP_HOMES})\\b)[\\w.-]+`, 'g');
const HOSTS = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b|(?:[\w-]+\.)+ts\.net\b/gi;
const esc = w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Text: { text, counts: { 'private-word': n, 'private-path': n, hostname: n } }
export function scrubText(text, words = leakWords()) {
  const counts = { 'private-word': 0, 'private-path': 0, hostname: 0 };
  let out = text.replace(HOME_PATH, (_m, root) => { counts['private-path']++; return `${root}user`; });
  out = out.replace(HOSTS, () => { counts.hostname++; return 'host.invalid'; });
  if (words.length) out = out.replace(new RegExp(words.map(esc).join('|'), 'gi'), () => { counts['private-word']++; return 'redacted'; });
  return { text: out, counts };
}

// A jpeg keeps its image segments; app segments other than the JFIF header, the Adobe colour one and the ICC profile, and comments, go.
export function stripJpeg(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return { buf: b, n: 0 };
  const parts = [b.subarray(0, 2)]; let i = 2, n = 0;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const m = b[i + 1];
    if (m === 0xda || m === 0xd9) break;
    const len = b.readUInt16BE(i + 2), seg = b.subarray(i, i + 2 + len);
    const head = seg.subarray(4, 16).toString('latin1');
    const drop = m === 0xfe || (m >= 0xe1 && m <= 0xef && !head.startsWith('ICC_PROFILE') && !head.startsWith('Adobe'));
    if (drop) n++; else parts.push(seg);
    i += 2 + len;
  }
  parts.push(b.subarray(i));
  return { buf: Buffer.concat(parts), n };
}

const PNG_DROP = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME']);
export function stripPng(b) {
  if (b.length < 8 || b.readUInt32BE(0) !== 0x89504e47) return { buf: b, n: 0 };
  const parts = [b.subarray(0, 8)]; let i = 8, n = 0;
  while (i + 12 <= b.length) {
    const len = b.readUInt32BE(i), type = b.toString('latin1', i + 4, i + 8), end = i + 12 + len;
    if (PNG_DROP.has(type)) n++; else parts.push(b.subarray(i, end));
    i = end;
  }
  return { buf: Buffer.concat(parts), n };
}

// A gif keeps its frames and timing (graphic control); comment extensions (0xFE), plain text and application blocks other than the loop count go.
export function stripGif(b) {
  if (b.toString('latin1', 0, 3) !== 'GIF') return { buf: b, n: 0 };
  const flags = b[10]; let i = 13 + (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  const parts = [b.subarray(0, i)]; let n = 0;
  const skipSub = p => { while (p < b.length && b[p] !== 0) p += b[p] + 1; return p + 1; };
  while (i < b.length) {
    const t = b[i];
    if (t === 0x3b) { parts.push(b.subarray(i)); break; }
    if (t === 0x21) {
      const label = b[i + 1]; let end;
      if (label === 0xff) { end = skipSub(i + 3 + b[i + 2]); } else if (label === 0xf9) { end = i + 8; } else end = skipSub(i + 2);
      const loop = label === 0xff && b.toString('latin1', i + 3, i + 14) === 'NETSCAPE2.0';
      if (label === 0xf9 || loop) parts.push(b.subarray(i, end)); else n++;
      i = end;
    } else if (t === 0x2c) {
      const f = b[i + 9]; let p = i + 10 + (f & 0x80 ? 3 * 2 ** ((f & 7) + 1) : 0) + 1;
      p = skipSub(p); parts.push(b.subarray(i, p)); i = p;
    } else { parts.push(b.subarray(i)); break; }
  }
  return { buf: Buffer.concat(parts), n };
}

export function stripSvg(text) {
  let n = 0;
  const out = text.replace(/<!--[\s\S]*?-->/g, () => { n++; return ''; }).replace(/<metadata[\s\S]*?<\/metadata>/gi, () => { n++; return ''; });
  return { text: out, n };
}

const TEXT = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.html', '.css', '.txt', '.sh', '.yml', '.yaml', '.svg', '.toml', '.jsonc', '']);
function* walk(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n), s = lstatSync(p);
    if (s.isSymbolicLink()) continue;
    if (s.isDirectory()) { if (n !== 'node_modules' && n !== '.git') yield* walk(p); } else yield p;
  }
}

// Cleans (or, with check, only counts) every file of the folders. Returns counts by rule, with the kind of file: { rule: { kind: n } }.
export function cleanTree(dirs, { check = false, words = leakWords() } = {}) {
  const found = {}; const add = (rule, kind, n) => { if (n) { (found[rule] ??= {})[kind] = (found[rule][kind] ?? 0) + n; } };
  for (const dir of dirs) for (const f of walk(dir)) {
    const ext = extname(f).toLowerCase(); let buf = readFileSync(f), next = null;
    if (ext === '.jpg' || ext === '.jpeg') { const r = stripJpeg(buf); add('image-metadata', 'jpeg', r.n); if (r.n) next = r.buf; }
    else if (ext === '.png') { const r = stripPng(buf); add('image-metadata', 'png', r.n); if (r.n) next = r.buf; }
    else if (ext === '.gif') { const r = stripGif(buf); add('image-metadata', 'gif', r.n); if (r.n) next = r.buf; }
    else if (TEXT.has(ext)) {
      let text = buf.toString('utf8');
      if (text.includes('\u0000')) continue;
      if (ext === '.svg') { const r = stripSvg(text); add('image-metadata', 'svg', r.n); text = r.text; }
      const r = scrubText(text, words);
      for (const [rule, n] of Object.entries(r.counts)) add(rule, ext.slice(1) || 'text', n);
      if (r.text !== buf.toString('utf8')) next = Buffer.from(r.text);
    }
    if (next && !check) writeFileSync(f, next);
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), check = args.includes('--check'), dirs = args.filter(a => a !== '--check');
  if (!dirs.length) { console.error('usage: release-clean.mjs [--check] <dir> [<dir> ...]'); process.exit(2); }
  const found = cleanTree(dirs, { check });
  const lines = Object.entries(found).flatMap(([rule, kinds]) => Object.entries(kinds).map(([kind, n]) => `${rule} in ${kind} files: ${n}`));
  console.log(lines.length ? `${check ? 'found' : 'cleaned'}:\n${lines.join('\n')}` : 'nothing to clean');
  if (check && lines.length) process.exit(1);
}
