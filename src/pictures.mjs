// Pictures of what the owner decides on (owner, 2026-12-09: "design review items are missing their attachments, no images").
// An agent names a picture as a file in its worktree; the engine keeps its bytes, and the question's choice draws them. A choice
// about a thing that can be seen and has no picture goes back to the agent once; after that the question is asked as it is.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, resolve, sep } from 'node:path';

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
const MAX = 5_000_000;
// What the page can draw as it is: a data or web address, or the hash of a kept file.
export const isRef = s => typeof s === 'string' && s.length <= 1_500_000 && /^(?:data:image\/|https?:\/\/|[0-9a-f]{64}$)/.test(s);

// The picture file `path` of the folder `dir`, kept: { hash, name, type }. Null for a file that is no picture, is too large,
// is missing or is outside the folder.
export function keep(db, dir, path) {
  const type = TYPES[extname(String(path)).toLowerCase()];
  if (!dir || !type) return null;
  try {
    const top = realpathSync(dir), f = realpathSync(resolve(top, String(path)));
    if (!f.startsWith(top + sep) || statSync(f).size > MAX) return null;
    return { hash: db.putBlob(readFileSync(f), type), name: basename(f), type };
  } catch { return null; }
}

// A finding or a choice with its picture made drawable: `image` becomes the kept file's hash (`picture` names the file), a
// data or web address stays, and anything the page cannot draw is dropped.
// `names`: attachment file names, which the page draws as they are.
export function pictured(db, dir, item, names = []) {
  const one = image => (isRef(image) || names.includes(image) ? { image } : (p => p && { image: p.hash, picture: p })(keep(db, dir, image)));
  let out = item;
  if (typeof item?.image === 'string') {
    const { image, ...rest } = item, got = one(image);
    out = got ? { ...rest, ...got } : rest;
  }
  // Several screens of one choice (owner ticket: four screens stitched into one strip read as a thin line): each is its own
  // picture with a short label, kept in order. A picture the page cannot draw is dropped.
  if (Array.isArray(item?.images)) {
    const got = item.images.filter(x => typeof x?.image === 'string').map(x => ({ label: String(x.label ?? '').trim().slice(0, 80), ...one(x.image) })).filter(x => x.image);
    const { images, ...rest } = out;
    out = got.length ? { ...rest, images: got.map(({ label, image }) => ({ label, image })), pictures: got.map(x => x.picture).filter(Boolean) } : rest;
  }
  return out;
}

// A picture far wider than it is high is several screens stitched into one strip: the page shows it as a thin unreadable line.
export const WIDE = 4;
export function sizeOf(buf) {
  const b = Buffer.from(buf ?? []);
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b.length >= 10 && b.toString('latin1', 0, 3) === 'GIF') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}
export const stitched = buf => { const s = sizeOf(buf); return !!s && s.height > 0 && s.width > WIDE * s.height; };
export const ASK_SPLIT = names => `${names.join('; ').slice(0, 1500)} ${names.length === 1 ? 'is' : 'are'} more than ${WIDE} times wider than high: several screens stitched into one strip, which the owner sees as a thin unreadable line. ` +
  'Do no new work and change no code. Save one file for each screen or state, never a contact sheet or a stitched strip, and ask again with that choice\'s "images": [{"label":"<short name of the screen>","image":"<path of its file in the worktree>"}], in order.';

// Words that say a thing can be seen. A finding or a choice may say so itself: `visible` true or false.
// A code finding needs no picture (owner, 2026-12-16: never show pictures of lines of code; frame options by outcome, felt
// effect and architecture). Words that are as often code words (a header, a font, a width) count only when the text names no
// code: a source file, a line of it, a function, a query or a test.
const SEEN = /\b(?:page|site|screen|screenshot|phone|mobile|desktop view|layout|button|contrast|overlaps?|footer|menu|viewport|icon|dark mode|light mode|dashboard)\b|\b\d+ ?px\b/i;
const SEEN_LOOSE = /\b(?:header|font|colou?r|wide|width|scrolls?)\b/i;
const CODE = /\b[\w./-]+\.(?:m?[jt]sx?|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|cs|php|sh|sql|ya?ml|toml)\b|\bline \d+\b|\b(?:function|method|regex|query|queries|SQL|schema|test|module|endpoint|route|handler|code)\b/i;
const words = x => [x?.title, x?.label, x?.plain, x?.description, x?.text, x?.detail].filter(Boolean).join(' ');
export const seen = x => {
  if (x?.visible === false) return false;
  if (x?.visible === true) return true;
  const t = words(x);
  return SEEN.test(t) || (SEEN_LOOSE.test(t) && !CODE.test(t));
};
export const unpictured = list => list.filter(x => !x?.image && !x?.images?.length && seen(x));

export const ASK_AGAIN = names => `${names.length} thing${names.length === 1 ? '' : 's'} you put to the owner can be seen and ${names.length === 1 ? 'has' : 'have'} no picture: ${names.join('; ').slice(0, 1500)}. ` +
  'Do no new work and change no code. For each one, take (or use again) a picture that shows the fault itself, cut to that part. Save it in your worktree, do not commit it, and give the same list again with "image":"<path of the picture in the worktree>" on each. ' +
  'Never picture code, a query or a file excerpt: a code finding needs no picture, so set "visible":false on it and frame it by its outcome, its felt effect and its architecture. Draw a diagram only where an architecture point needs one. Set "visible":false on one that cannot be seen.';
