// The layout of a work stream's graph, for display only: where each card sits and its size, the frames that group cards
// (title, bounds, member outcome ids) and a short note on a card. The planner, the router and the tracker sync never read it,
// and it is never written to the tracker. Each item is written alone; the last write of an item wins.
import { httpError } from './http-error.mjs';

export const KINDS = ['cards', 'frames', 'notes'];
export const NOTE_MAX = 80;
const num = v => typeof v === 'number' && Number.isFinite(v);
const size = v => num(v) && v > 0;
const SHAPES = {
  cards: { x: num, y: num, w: size, h: size },
  frames: { title: v => typeof v === 'string', x: num, y: num, w: size, h: size, members: v => Array.isArray(v) && v.every(m => typeof m === 'string' && m) },
  notes: { text: v => typeof v === 'string', w: size, h: size },
};

// The fields an item of this kind must hold, each of its type; a missing, wrong or unknown field is a 400.
export function checkItem(kind, item) {
  const shape = SHAPES[kind];
  if (!shape) throw httpError(400, `kind must be one of ${KINDS.join(', ')}`);
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw httpError(400, `a ${kind.slice(0, -1)} is an object`);
  const bad = [...Object.keys(shape).filter(k => !shape[k](item[k])), ...Object.keys(item).filter(k => !(k in shape)).map(k => `${k} (unknown)`)];
  if (bad.length) throw httpError(400, `a ${kind.slice(0, -1)} needs ${Object.keys(shape).join(', ')}; wrong: ${bad.join(', ')}`, { details: bad });
  return item;
}

const box = r => ({ x1: r.x, y1: r.y, x2: r.x + r.w, y2: r.y + r.h });
const overlaps = (a, b) => { const p = box(a), q = box(b); return p.x1 < q.x2 && q.x1 < p.x2 && p.y1 < q.y2 && q.y1 < p.y2; };

// The frame rules a whole layout keeps: no two frames overlap, no card is in two frames, a frame is at least as wide and as high as
// the cards it holds take together, and a note is at most 80 characters. Each break is one { rule, item, message }.
export function layoutProblems({ cards = {}, frames = {}, notes = {} }) {
  const out = [];
  const ids = Object.keys(frames).sort();
  ids.forEach((a, i) => ids.slice(i + 1).forEach(b => {
    if (overlaps(frames[a], frames[b])) out.push({ rule: 'overlap', item: `frames/${a}`, message: `frame ${a} overlaps frame ${b}` });
  }));
  const home = {};
  for (const f of ids) for (const m of new Set(frames[f].members)) {
    if (home[m]) out.push({ rule: 'two_frames', item: `frames/${f}`, message: `card ${m} is in frames ${home[m]} and ${f}` });
    else home[m] = f;
  }
  for (const f of ids) {
    const held = frames[f].members.map(m => cards[m]).filter(Boolean).map(box);
    if (!held.length) continue;
    const w = Math.max(...held.map(b => b.x2)) - Math.min(...held.map(b => b.x1));
    const h = Math.max(...held.map(b => b.y2)) - Math.min(...held.map(b => b.y1));
    if (frames[f].w < w || frames[f].h < h) out.push({ rule: 'too_small', item: `frames/${f}`, message: `frame ${f} is ${frames[f].w}x${frames[f].h}, smaller than its cards (${w}x${h})` });
  }
  for (const [id, n] of Object.entries(notes)) {
    if ([...n.text].length > NOTE_MAX) out.push({ rule: 'note_too_long', item: `notes/${id}`, message: `the note on ${id} is ${[...n.text].length} characters; at most ${NOTE_MAX}` });
  }
  return out;
}

// One item written (an object) or taken away (null), checked against the layout it makes; a break throws 409 with each problem and
// the stored layout, which the client loads in place of its own.
export function writeItem(db, stream, kind, id, item) {
  if (item !== null) checkItem(kind, item);
  else if (!KINDS.includes(kind)) throw httpError(400, `kind must be one of ${KINDS.join(', ')}`);
  return db.tx(() => {
    const now = db.layout(stream);
    const next = { ...now, [kind]: { ...now[kind] } };
    if (item === null) delete next[kind][id]; else next[kind][id] = item;
    const problems = layoutProblems(next);
    if (problems.length) throw httpError(409, problems.map(p => p.message).join('; '), { code: 'layout_refused', details: { problems, layout: now } });
    db.setLayoutItem(stream, kind, id, item);
    return next;
  });
}
