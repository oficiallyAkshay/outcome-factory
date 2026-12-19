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

// ---- Before and After ----------------------------------------------------------------------------------------------------
// A finding that changes something visible carries two labeled pictures, Before and After, so the owner judges the fix by looking
// at it. After is a real rendering of the fix: a drawn picture (an SVG) is no After. A diagram or a thing that cannot be seen needs none.
const shotOf = (x, label) => (Array.isArray(x?.images) ? x.images : []).find(s => typeof s?.image === 'string' && String(s.label ?? '').trim().toLowerCase() === label);
const drawn = (x, s) => aboutImage(s.image).type === 'image/svg+xml' || [x?.picture, ...(x?.pictures ?? [])].some(p => p?.hash === s.image && p.type === 'image/svg+xml');
export const paired = x => { const after = shotOf(x, 'after'); return !!shotOf(x, 'before') && !!after && !drawn(x, after); };
export const unpaired = list => list.filter(x => String(x?.shows ?? '').toLowerCase() !== 'diagram' && seen(x) && !paired(x));
export const ASK_PAIR = names => `${names.length} finding${names.length === 1 ? '' : 's'} change${names.length === 1 ? 's' : ''} something the owner can see and ${names.length === 1 ? 'has' : 'have'} no Before and After pair: ${names.join('; ').slice(0, 1500)}. ` +
  'Commit nothing. For each one, save two pictures in your worktree, cut to the same part: Before shows the fault as it is now; After is a real rendering of the proposed fix (apply the fix in a scratch copy, render it with a headless browser or the app, take the picture, then undo the fix), never a drawing or a mock-up. ' +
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
