// Pictures of what the owner decides on (owner, 2026-12-09: "design review items are missing their attachments, no images").
// An agent names a picture as a file in its worktree; the engine keeps its bytes, and the question's choice draws them. A choice
// about a thing that can be seen and has no picture goes back to the agent once; after that the question is asked as it is.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { typeOfPage } from './pages.mjs';
import { basename, extname, resolve, sep } from 'node:path';

const PICTURES = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const MAX = 5_000_000;
// What the page can draw as it is: a data or web address, or the hash of a kept file.
export const isRef = s => typeof s === 'string' && s.length <= 1_500_000 && /^(?:data:image\/|https?:\/\/|[0-9a-f]{64}$)/.test(s);

// The picture file `path` of the folder `dir`, kept: { hash, name, type }. Null for a file that is no picture, is too large,
// is missing or is outside the folder.
export function keep(db, dir, path) {
  const type = PICTURES.has(extname(String(path)).toLowerCase()) ? typeOfPage(path) : null;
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
  'Do no new work and change no code. For each one, take (or use again) a picture that shows the fault itself, cut to that part. Save it in your worktree, do not commit it to your branch, and give the same list again with "image":"<path of the picture in the worktree>" on each. ' +
  'Never picture code, a query or a file excerpt: a code finding needs no picture, so set "visible":false on it and frame it by its outcome, its felt effect and its architecture. Draw a diagram only where an architecture point needs one. Set "visible":false on one that cannot be seen.';

// ---- Before and After ----------------------------------------------------------------------------------------------------
// A finding that changes something visible carries two labeled pictures, Before and After, so the owner judges the fix by looking
// at it. After is a real rendering of the fix: a drawn picture (an SVG) is no After. A diagram or a thing that cannot be seen needs none.
const shotOf = (x, label) => (Array.isArray(x?.images) ? x.images : []).find(s => typeof s?.image === 'string' && String(s.label ?? '').trim().toLowerCase() === label);
const drawn = (x, s) => aboutImage(s.image).type === 'image/svg+xml' || [x?.picture, ...(x?.pictures ?? [])].some(p => p?.hash === s.image && p.type === 'image/svg+xml');
export const paired = x => { const after = shotOf(x, 'after'); return !!shotOf(x, 'before') && !!after && !drawn(x, after); };
export const unpaired = list => list.filter(x => String(x?.shows ?? '').toLowerCase() !== 'diagram' && seen(x) && !paired(x));
export const ASK_PAIR = names => `${names.length} finding${names.length === 1 ? '' : 's'} change${names.length === 1 ? 's' : ''} something the owner can see and ${names.length === 1 ? 'has' : 'have'} no Before and After pair: ${names.join('; ').slice(0, 1500)}. ` +
  'Commit nothing to your branch. For each one, save two pictures in your worktree, cut to the same part: Before shows the fault as it is now; After is a real rendering of the proposed fix (apply the fix in a scratch copy, render it with a headless browser or the app, take the picture, then undo the fix), never a drawing or a mock-up. ' +
  'Give the same list again with "images":[{"label":"Before","image":"<path>","shows":"screen"},{"label":"After","image":"<path>","shows":"screen"}] on each. A finding that cannot be seen says "visible":false and carries no picture.';

// ---- No picture of code ------------------------------------------------------------------------------------------------
// A picture of code, a query or a file excerpt never reaches the owner, whatever the agent sends (owner, 2026-12-18, on an audit
// pick that showed test files as a picture: "why is it still showing me goddamn code pictures !"). The agent says what each picture
// shows in `shows` (on the finding or choice, or on one screen of its `images`): screen, diagram or code. Undeclared, a drawn
// picture (an SVG) is a diagram and a file name that names code is code; a picture on a thing whose words name a source file or a
// test is in doubt: it goes back to the agent once, and a doubt that is still undeclared is dropped.
const CODE_SHOWS = /^(?:code|query|sql|excerpt|file|file excerpt|snippet|source|diff|log|terminal)$/;
const NAMES_CODE = /\b[\w./-]+\.(?:m?[jt]sx?|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|cs|php|sh|sql|css|html?|json|ya?ml|toml)\b|\b(?:tests?|code|quer(?:y|ies)|sql|snippets?|excerpts?|source files?)\b/i;
const IMAGE_END = /\.(?:png|jpe?g|gif|webp|svg)$/i;
// What a picture's own address tells: its type and its file name.
export const aboutImage = image => {
  const s = String(image ?? ''), data = /^data:(image\/[\w.+-]+)/.exec(s);
  return data ? { type: data[1], name: '' } : { type: /\.svg$/i.test(s) ? 'image/svg+xml' : '', name: basename(s) };
};
// 'kept', 'code' or 'doubt' for one picture of `item` (`shot`: one screen of its `images`).
function verdict(item, shot, { type = '', name = '' } = {}) {
  const said = String(shot?.shows ?? item?.shows ?? '').trim().toLowerCase();
  if (said) return CODE_SHOWS.test(said) ? 'code' : 'kept';
  if (type === 'image/svg+xml') return 'kept';
  if (NAMES_CODE.test(String(name).replace(IMAGE_END, '').replace(/[-_]+/g, ' '))) return 'code';
  return NAMES_CODE.test(words(item)) ? 'doubt' : 'kept';
}
const shotsOf = item => [...(typeof item?.image === 'string' ? [[null, item.image]] : []), ...(Array.isArray(item?.images) ? item.images.filter(x => typeof x?.image === 'string').map(x => [x, x.image]) : [])];

// The things whose picture is in doubt: undeclared, on words that name a source file or a test.
export const doubtful = (list, about = aboutImage) => list.filter(x => shotsOf(x).some(([s, image]) => verdict(x, s, about(image)) === 'doubt'));

// The list without its pictures of code (and of doubt): { list, dropped }, `dropped` the addresses of the pictures taken off. A thing
// left with no picture says `visible: false`, so it is not asked for one again.
export function dropCode(list, about = aboutImage) {
  const dropped = [];
  const out = list.map(x => {
    if (!x || typeof x !== 'object') return x;
    const gone = new Set(shotsOf(x).filter(([s, image]) => verdict(x, s, about(image)) !== 'kept').map(([, image]) => image));
    if (!gone.size) return x;
    dropped.push(...gone);
    const { image, images, ...rest } = x;
    const left = (images ?? []).filter(s => !gone.has(s?.image));
    const kept = { ...rest, ...(typeof image === 'string' && !gone.has(image) ? { image } : {}), ...(left.length ? { images: left } : {}) };
    return kept.image || kept.images ? kept : { ...kept, visible: false };
  });
  return { list: out, dropped };
}

export const ASK_SHOWS = names => `${names.length} thing${names.length === 1 ? '' : 's'} you put to the owner carr${names.length === 1 ? 'ies' : 'y'} a picture and name${names.length === 1 ? 's' : ''} a source file or a test: ${names.join('; ').slice(0, 1500)}. ` +
  'Do no new work and change no code. Say what each picture shows: "shows":"screen" (an app screen or page), "shows":"diagram" (a drawn diagram) or "shows":"code" (code, a query or a file excerpt). The engine never shows a picture of code to the owner, so take it off and frame that thing by its outcome, its felt effect and its architecture. Give the same list again.';

// Once at engine start: the open, unanswered questions asked before this check lose their pictures of code. A question is never
// changed (src/db.mjs), so the reader's view of it drops them: the choice's picture, its pick's picture, and the attached file.
export function sweepCodePictures(db) {
  if (db.kv('code-pictures-swept')) return 0;
  let n = 0;
  for (const ticket of db.openQuestionIds()) {
    const q = db.openQuestion(ticket);
    const body = q?.body ?? {};
    const files = body.attachments ?? [];
    const about = image => { const a = files.find(f => f.hash === image || f.name === image); return a ? { type: a.type, name: a.name } : aboutImage(image); };
    // A choice's words are its own and its finding's plain problem (its evidence names files whatever the picture shows).
    const pickOf = c => (body.picks ?? []).find(p => p.label === c?.label);
    const judged = (body.choices ?? []).map(c => (typeof c === 'string' ? c : { ...c, text: pickOf(c)?.plain ?? '' }));
    const { list, dropped } = dropCode(judged, about);
    if (!dropped.length) continue;
    const gone = new Set(dropped);
    const choices = list.map((c, i) => (typeof c === 'string' ? c : (({ text, visible, ...k }) => k)(c)));
    const picks = (body.picks ?? []).map(p => (gone.has(p.image) ? (({ image, picture, ...k }) => k)(p) : p));
    const used = new Set(choices.flatMap(c => [c?.image, ...(c?.images ?? []).map(x => x.image)]));
    const attachments = files.filter(f => used.has(f.hash) || used.has(f.name) || !(gone.has(f.hash) || gone.has(f.name)));
    db.setQuestionView(ticket, q.round, { ...(db.questionView(ticket, q.round) ?? {}), choices, ...(body.picks ? { picks } : {}), attachments });
    n += dropped.length;
  }
  db.kv('code-pictures-swept', String(Date.now()));
  return n;
}

// ---- Options that look the same ----------------------------------------------------------------------------------------------
// A look question whose option pictures show the same thing never reaches the owner (owner, 2026-12-20: three rounds of one layout
// question; in two he could not tell the options, or before from after, apart). Each picture is read as a 48 by 48 grid of mean
// brightness; two pictures are alike when fewer than ALIKE of the cells differ by more than CELL. The three rounds of that question
// measured 0.017 to 0.067 for the options he could not tell apart and 0.125 or more for the round that passed
// (tests/pick-pictures.test.mjs). Only a PNG is read (node has no other decoder); a JPEG, WebP, GIF or SVG picture is not compared.
const GRID = 48, CELL = 0.08;
export const ALIKE = 0.1;

// A PNG's brightness, one byte for each pixel: { width, height, gray }. Null for a file that is no 8-bit, non-interlaced PNG.
export function grayOf(buf) {
  try { return readGray(buf); } catch { return null; } // a cut or broken file is no picture
}
function readGray(buf) {
  const b = Buffer.from(buf ?? []);
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) return null;
  let o = 8, width = 0, height = 0, depth = 0, type = 0, laced = 0, pal = null;
  const data = [];
  while (o + 8 <= b.length) {
    const len = b.readUInt32BE(o), tag = b.toString('latin1', o + 4, o + 8), d = b.subarray(o + 8, o + 8 + len);
    if (tag === 'IHDR') [width, height, depth, type, laced] = [d.readUInt32BE(0), d.readUInt32BE(4), d[8], d[9], d[12]];
    else if (tag === 'PLTE') pal = d;
    else if (tag === 'IDAT') data.push(d);
    else if (tag === 'IEND') break;
    o += 12 + len;
  }
  const px = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  if (depth !== 8 || laced || !px || !width || !height || (type === 3 && !pal)) return null;
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * px;
  if (raw.length < (stride + 1) * height) return null;
  const gray = Buffer.alloc(width * height);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride), p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];
    for (let x = 0; x < stride; x++) {
      const a = x >= px ? cur[x - px] : 0, up = prev[x], c = x >= px ? prev[x - px] : 0, r = raw[p++];
      let v = r;
      if (f === 1) v = r + a;
      else if (f === 2) v = r + up;
      else if (f === 3) v = r + ((a + up) >> 1);
      else if (f === 4) { const q = a + up - c, pa = Math.abs(q - a), pb = Math.abs(q - up), pc = Math.abs(q - c); v = r + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c); }
      cur[x] = v & 255;
    }
    for (let x = 0; x < width; x++) {
      const i = x * px, [R, G, B] = type === 3 ? [pal[cur[i] * 3], pal[cur[i] * 3 + 1], pal[cur[i] * 3 + 2]] : px >= 3 ? [cur[i], cur[i + 1], cur[i + 2]] : [cur[i], cur[i], cur[i]];
      gray[y * width + x] = (R * 3 + G * 6 + B) / 10;
    }
    [prev, cur] = [cur, prev];
  }
  return { width, height, gray };
}

// The grid of a picture, or of its columns from x0 to x1 (one side of a pair), or of its top `top` share of rows only.
export function gridOf({ width, height, gray }, x0 = 0, x1 = width, top = 1) {
  const h = Math.max(1, Math.round(height * top)), cols = GRID, rows = top < 1 ? 8 : GRID;
  const sum = new Float64Array(cols * rows), n = new Float64Array(cols * rows);
  for (let y = 0; y < h; y += top < 1 ? 1 : 2) for (let x = x0; x < x1; x += 2) {
    const k = Math.min(rows - 1, Math.floor(y * rows / h)) * cols + Math.min(cols - 1, Math.floor((x - x0) * cols / (x1 - x0)));
    sum[k] += gray[y * width + x]; n[k]++;
  }
  return sum.map((v, i) => (n[i] ? v / n[i] / 255 : 0));
}
// The share of cells two grids differ in: 0 is the same picture.
export const apart = (a, b) => a.reduce((n, v, i) => n + (Math.abs(v - b[i]) > CELL ? 1 : 0), 0) / a.length;

// The pictures of a choice that stand for it: its `image`, else the first of its `images`.
const leadOf = c => (typeof c?.image === 'string' ? c.image : (Array.isArray(c?.images) ? c.images.find(x => typeof x?.image === 'string')?.image : null));
const nameWords = s => String(s ?? '').replace(IMAGE_END, '').replace(/[-_.]+/g, ' ');
const PAIR = /\b(?:before|after|pairs?)\b/i;

// A before and after in one file: two sides of one screen. Its label is drawn above each side, so the top strip (TOP of the rows) of
// the two sides differs; an unlabeled pair of one screen shows the same app header on both sides (measured: 0.000 for the three
// unlabeled pairs of round 1, 0.098 or more for the three labeled ones of round 3). A picture at least WIDE_PAIR times wider than
// high whose sides share that strip and are close overall is a pair without labels, whatever its file is called.
// Documented misses: a pair whose only change sits in its top strip reads as labeled; a pair in a JPEG or WebP is not read.
// A top strip of one flat shade holds no app header: a wide picture cropped to one row with a margin above it is no pair, whatever its
// sides measure (owner ticket, 2026-12-22: options cropped to the part that changes).
const TOP = 0.06, WIDE_PAIR = 1.6, SIDES_CLOSE = 0.3;
const blankTop = ({ width, height, gray }) => { const s = gray.subarray(0, Math.max(1, Math.round(height * TOP)) * width); let lo = 255, hi = 0; for (const v of s) { if (v < lo) lo = v; if (v > hi) hi = v; } return hi - lo <= CELL * 255; };

// A choice that turns the look down is no design of its own: its picture may be the same one, and nothing is compared with it
// (live, 2026-12-29: "Approve held boxes" and "Send back for another look" went back twice for looking alike).
const TURNS_DOWN = /^(?:send (?:it |this )?back|not (?:yet|this)|change (?:it|(?:the|this) (?:look|design|drawing))$|redraw|draw (?:it )?again|another (?:look|idea)|reject)\b/i;

// The faults of a look question's pictures, each a line for the agent: two options alike, a before and after that look the same,
// and a before and after that does not say which side is which. `bytesOf(ref)`: the picture's bytes, or null; `nameOf(ref)`: its
// file name.
export function lookFaults(choices = [], bytesOf, nameOf = () => '') {
  const memo = new Map();
  const read = ref => { if (!memo.has(ref)) memo.set(ref, grayOf(bytesOf(ref))); return memo.get(ref); };
  const whole = new Map(), grid = ref => { if (!whole.has(ref)) { const g = read(ref); whole.set(ref, g && gridOf(g)); } return whole.get(ref); };
  // The share of the two pictures that differs, null when one cannot be read; one file twice differs in nothing.
  const gap = (a, b) => (a === b ? 0 : grid(a) && grid(b) ? apart(grid(a), grid(b)) : null);
  const alike = (a, b, what) => { const d = gap(a, b); if (d !== null && d < ALIKE) out.push(`${what} show the same thing (${measured(d)})`); };
  const list = (choices ?? []).filter(c => c && typeof c === 'object');
  const out = [];
  const label = c => String(c.label ?? '').trim(), yes = list.filter(c => /^approve\b/i.test(label(c)));
  // Two choices of which one approves: the other is the no, whatever its words are ("Change the look first").
  const designs = list.length === 2 && yes.length === 1 ? yes : list.filter(c => !TURNS_DOWN.test(label(c)));
  const leads = designs.map(c => [c.label, leadOf(c)]).filter(([, r]) => r);
  for (let i = 0; i < leads.length; i++) for (let j = i + 1; j < leads.length; j++)
    alike(leads[i][1], leads[j][1], `the pictures of "${leads[i][0]}" and "${leads[j][0]}"`);
  for (const c of list) {
    const shot = l => (c.images ?? []).find(s => typeof s?.image === 'string' && String(s.label ?? '').trim().toLowerCase() === l)?.image;
    const [before, after] = [shot('before'), shot('after')];
    if (before && after) { alike(before, after, `the Before and After of "${c.label}"`); continue; }
    const g = typeof c.image === 'string' ? read(c.image) : null;
    if (!g) continue;
    const m = g.width >> 1, sides = apart(gridOf(g, 0, m), gridOf(g, m, g.width)), heads = apart(gridOf(g, 0, m, TOP), gridOf(g, m, g.width, TOP));
    const named = PAIR.test(nameWords(nameOf(c.image))) || /\bbefore\b[^.]{0,40}\bafter\b/i.test(words(c));
    if (!named && !(g.width >= WIDE_PAIR * g.height && heads < 0.03 && sides < SIDES_CLOSE && !blankTop(g))) continue;
    if (sides < ALIKE) out.push(`the two sides of the before and after picture of "${c.label}" show the same thing (${measured(sides)})`);
    if (heads < 0.03) out.push(`the before and after picture of "${c.label}" does not say which side is which`);
  }
  return out;
}

// The measure an agent reads (owner ticket, 2026-12-22: a build drew two goal row designs and was sent back twice without knowing how
// far off it was): the share of the grid that differs and the share needed.
const pct = x => `${Math.round(x * 1000) / 10}%`;
const measured = d => `${pct(d)} of the picture differs, at least ${pct(ALIKE)} must`;

// A small change on a full screen shot measures as the same picture: the part that changes fills few cells of the grid. Cropped to
// that part, at one size, it fills the picture (tests/pick-pictures.test.mjs). The limit stays: the owner could not tell such options apart.
const CROP = `Crop every picture to the part that changes (the one row, card or control, with a little of what is around it), every option at the same size and no more than ${WIDE} times wider than high, so that part fills the picture: ` +
  `the engine compares the pictures on a ${GRID} by ${GRID} grid, and a small change on a full screen shot fills too few of its cells. ` +
  `Name each crop after the reviewed picture it is cut from, with -crop before the extension (a crop of none-desktop-controls.png is none-desktop-controls-crop.png): the engine accepts a crop only by that name.`;
export const ASK_ALIKE = faults => `The owner cannot tell the pictures of your look question apart: ${faults.join('; ').slice(0, 1500)}. ` +
  `Do not ask it this way. ${CROP} Draw each option as its own, clearly different design, in the same scene, so the difference shows at a glance; drop an option that is not different. ` +
  'In a before and after picture, write "Before: <what it shows>" above the left side and "After: <the option>" above the right side, in large letters inside the picture. ' +
  'Then ask your question again (status blocked), with the new pictures.';

// The third look question whose options still look the same: the build goes on with its own first choice, shown as one before and
// after, and the owner gets the look question as usual (owner ticket, 2026-12-22: never Try again or Drop it for this).
export const ASK_ALIKE_ONE = faults => `Your look question's pictures were sent back twice and still look the same: ${faults.join('; ').slice(0, 1500)}. ` +
  'Stop drawing more options. Take your own first choice and ask the look question with that one choice: its picture is one before and after, the part as it is now on the left and your choice on the right, ' +
  `"Before: <what it shows>" and "After: <your choice>" written above each side in large letters inside the picture. ${CROP} ` +
  'Give that choice its "description" (what it changes for the owner), make it your "suggestion", and ask again (status blocked).';
