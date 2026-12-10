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
export function pictured(db, dir, item) {
  if (typeof item?.image !== 'string') return item;
  const { image, ...rest } = item;
  if (isRef(image)) return item;
  const picture = keep(db, dir, image);
  return picture ? { ...rest, image: picture.hash, picture } : rest;
}

// Words that say a thing can be seen. A finding or a choice may say so itself: `visible` true or false.
const SEEN = /\b(?:page|site|screen|screenshot|phone|mobile|desktop view|layout|button|contrast|overlaps?|footer|header|menu|viewport|font|colou?r|icon|dark mode|light mode|dashboard|wide|width|scrolls?)\b|\b\d+ ?px\b/i;
export const seen = x => x?.visible !== false && (x?.visible === true || SEEN.test([x?.title, x?.label, x?.plain, x?.description, x?.text, x?.detail].filter(Boolean).join(' ')));
export const unpictured = list => list.filter(x => !x?.image && seen(x));

export const ASK_AGAIN = names => `${names.length} thing${names.length === 1 ? '' : 's'} you put to the owner can be seen and ${names.length === 1 ? 'has' : 'have'} no picture: ${names.join('; ').slice(0, 1500)}. ` +
  'Do no new work and change no code. For each one, take (or use again) a picture that shows the fault itself, cut to that part. Save it in your worktree, do not commit it, and give the same list again with "image":"<path of the picture in the worktree>" on each. Set "visible":false on one that cannot be seen.';
