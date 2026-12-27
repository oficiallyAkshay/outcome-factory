// After a page change ships, the live page is checked against the approved pictures, one change at a time. A shipped change must
// look like its after picture; a change the owner kept as it was must look like its before picture. Only the touched area of the
// change is compared, minus the `ignore` boxes of a pair (a time or a count that moves). The result of a change is
// `{ state, why, before, after, fix }`: state `matches`, `differs` or `not-compared`; before the approved picture, after the live one.
import { grayOf } from './pictures.mjs';
import { pairsOf } from './page-changes.mjs';

const LEVEL = 24, NEAR = 0.05;

const inBox = (x, y, boxes) => boxes.some(b => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height);

// The pixels a change touches (before and after differ), leaving out the ignored boxes; null when a picture cannot be read.
function area(b, a, ignore) {
  const [x, y] = [grayOf(b), grayOf(a)];
  if (!x || !y || x.width !== y.width || x.height !== y.height) return null;
  const idx = [];
  for (let i = 0; i < x.gray.length; i++) if (Math.abs(x.gray[i] - y.gray[i]) > LEVEL && !inBox(i % x.width, Math.floor(i / x.width), ignore)) idx.push(i);
  return { width: x.width, height: x.height, idx };
}
// The share of the area where a picture differs from the live one.
const far = (ar, g, live) => ar.idx.reduce((n, i) => n + (Math.abs(g.gray[i] - live.gray[i]) > LEVEL ? 1 : 0), 0) / ar.idx.length;

// One pair against the live page: { state, why }.
function judgePair(p, kind, bytesOf, live) {
  if (live?.reason) return { state: 'not-compared', why: live.reason }; // a reason given word for word (no signed-in browser, a sign-in page)
  if (!live || live.error || !live.bytes) return { state: 'not-compared', why: `the live page could not be read${live?.error ? `: ${live.error}` : ''}` };
  const [b, a] = [bytesOf(p.before), bytesOf(p.after)], l = grayOf(live.bytes);
  if (!l) return { state: 'not-compared', why: 'the live picture could not be read as a PNG' };
  const ar = b && a && area(b, a, p.ignore ?? []);
  if (!ar) return { state: 'not-compared', why: 'the approved pictures could not be read and told apart' };
  if (!ar.idx.length) return { state: 'not-compared', why: 'the approved pictures differ only in what is left out' };
  if (l.width !== ar.width || l.height !== ar.height) return { state: 'not-compared', why: `the live picture is ${l.width}x${l.height} and the approved pictures are ${ar.width}x${ar.height}` };
  const [dBefore, dAfter] = [far(ar, grayOf(b), l), far(ar, grayOf(a), l)];
  const want = kind === 'kept' ? dBefore : dAfter, other = kind === 'kept' ? dAfter : dBefore;
  if (want <= NEAR) return { state: 'matches', why: `the touched area looks like the ${kind === 'kept' ? 'before' : 'after'} picture` };
  return { state: 'differs', why: other <= NEAR ? `the live page still has the ${kind === 'kept' ? 'after' : 'before'} look` : `the touched area differs from the ${kind === 'kept' ? 'before' : 'after'} picture` };
}

// The result of each change: `kinds[name]` is `shipped` or `kept`; `liveOf(change, pair)` gives `{ bytes, ref }` or `{ error }`;
// `file(change, why)` files the fix ticket of a change that differs and gives its id. A change whose release has not come
// (`released === false`) is left out: it is judged when its release is live.
export function judgeLive({ changes, kinds = {}, bytesOf, liveOf, file }) {
  const out = {};
  for (const c of (changes ?? []).filter(x => x && typeof x === 'object')) {
    if (c.released === false) continue;
    const kind = kinds[c.name] === 'kept' ? 'kept' : 'shipped';
    const rs = pairsOf(c).map(p => { const live = liveOf(c, p); return { ...judgePair(p, kind, bytesOf, live), p, live }; });
    const bad = rs.find(r => r.state === 'differs'), skip = rs.find(r => r.state === 'not-compared');
    const first = bad ?? skip ?? rs[0];
    const state = bad ? 'differs' : skip ? 'not-compared' : 'matches';
    const shown = first?.p;
    out[c.name] = {
      state, why: first?.why ?? 'the change has no picture',
      before: state === 'differs' ? (kind === 'kept' ? shown.before : shown.after) : null,
      after: state === 'differs' ? (first.live?.ref ?? null) : null,
      fix: state === 'differs' ? file(c, first.why) : null,
    };
  }
  return out;
}
