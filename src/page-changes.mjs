// A question about a page's look is a list of changes, each with its own before and after picture (setting `cards.reviews`). One
// after picture that shows two changes would make a yes to one look like a yes to both. A change has a short name, one sentence, the
// page's address and, for each window size, a pair: a before and an after picture of the same page, state, data and size, the
// after picture with only that change switched on. A phone and a desktop pair of one change are two pairs of that one change.
import { grayOf, sizeOf } from './pictures.mjs';

const CELLS = 32, LEVEL = 24;
const sizeWords = s => (s && typeof s === 'object' && s.width && s.height ? `${s.width}x${s.height}` : String(s ?? '').trim().toLowerCase().replace(/\s*[x×]\s*/, 'x'));

// The pairs of a change: its `pairs`, or its own before, after and size as one pair.
export function pairsOf(c) {
  const list = Array.isArray(c?.pairs) && c.pairs.length ? c.pairs : [{ label: c?.label, size: c?.size, before: c?.before, after: c?.after }];
  return list.filter(p => p && typeof p === 'object');
}

// The cells of a 32 by 32 grid where two pictures of one size differ by LEVEL grey levels in any pixel; null when one cannot be read.
export function touched(a, b) {
  const [x, y] = [grayOf(a), grayOf(b)];
  if (!x || !y || x.width !== y.width || x.height !== y.height) return null;
  const cells = new Set();
  for (let i = 0; i < x.gray.length; i++) {
    if (Math.abs(x.gray[i] - y.gray[i]) <= LEVEL) continue;
    cells.add(Math.min(CELLS - 1, Math.floor(Math.floor(i / x.width) * CELLS / x.height)) * CELLS + Math.min(CELLS - 1, Math.floor((i % x.width) * CELLS / x.width)));
  }
  return cells;
}

// The faults of a question's changes, each a line for the build. `bytesOf(ref)`: the picture's bytes, or null.
export function changeFaults(changes, bytesOf) {
  const out = [], list = (changes ?? []).filter(c => c && typeof c === 'object');
  const bytes = ref => { const b = bytesOf(ref); return b ? Buffer.from(b) : null; };
  const seen = new Map(); // after picture -> the change that uses it
  const regions = []; // { name, page, size, cells }
  list.forEach((c, i) => {
    const name = String(c.name ?? '').trim(), at = name ? `"${name}"` : `change ${i + 1}`;
    if (!name) out.push(`change ${i + 1} has no short name`);
    if (!String(c.text ?? '').trim()) out.push(`${at} has no sentence`);
    if (!String(c.page ?? '').trim()) out.push(`${at} has no page address`);
    for (const p of pairsOf(c)) {
      const where = `${at}${p.label ? ` (${p.label})` : ''}`;
      if (!p.before || !p.after) { out.push(`${where} needs both a before and an after picture`); continue; }
      if (!sizeWords(p.size)) out.push(`${where} has no window size`);
      const [b, a] = [bytes(p.before), bytes(p.after)];
      if (p.before === p.after || (b && a && b.equals(a))) out.push(`${where}: the before and after pictures are the same picture`);
      const [sb, sa] = [b && sizeOf(b), a && sizeOf(a)];
      if (sb && sa && (sb.width !== sa.width || sb.height !== sa.height)) out.push(`${where}: the before picture is ${sb.width}x${sb.height} and the after picture is ${sa.width}x${sa.height}; both must have one size`);
      else if (sa && sizeWords(p.size) && /^\d+x\d+$/.test(sizeWords(p.size)) && sizeWords(p.size) !== `${sa.width}x${sa.height}`) out.push(`${where}: the window size says ${sizeWords(p.size)} and the pictures are ${sa.width}x${sa.height}`);
      const other = seen.get(p.after);
      if (other && other !== name) out.push(`${where}: its after picture is also the after picture of "${other}"; each change has its own`);
      else if (!other) seen.set(p.after, name);
      const cells = b && a && touched(b, a);
      if (cells) regions.push({ name, page: String(c.page ?? '').trim(), size: sizeWords(p.size) || `${sa?.width}x${sa?.height}`, cells });
    }
  });
  // On one page and one size, the area a change touches is its own: an after picture that also shows another change touches theirs.
  for (let i = 0; i < regions.length; i++) for (let j = i + 1; j < regions.length; j++) {
    const [x, y] = [regions[i], regions[j]];
    if (x.name === y.name || x.page !== y.page || x.size !== y.size) continue;
    if ([...x.cells].some(k => y.cells.has(k))) out.push(`the after picture of "${x.name}" and the one of "${y.name}" both change the same part of ${x.page} at ${x.size}: show each change alone, or give both as one change that names both in its sentence`);
  }
  return out;
}

export const ASK_CHANGES = (faults, text) => `The pictures of your page changes cannot be told apart: ${faults.join('; ').slice(0, 1500)}. ` +
  'Give each change its own pair: the before and after picture of one page, state, data and window size, the after picture with only that change switched on. ' +
  'When changes cannot be shown apart, give them as one change that names both in its sentence. Then ask your question again (status blocked). ' +
  `Your question was: ${String(text).slice(0, 1500)}`;

// The changes as the question keeps them: the fields a reader draws, each pair with its two pictures.
export const keptChanges = (changes, pic) => (changes ?? []).filter(c => c && typeof c === 'object').map(c => ({
  name: String(c.name ?? '').trim().slice(0, 80), text: String(c.text ?? '').trim().slice(0, 300), page: String(c.page ?? '').trim().slice(0, 300),
  pairs: pairsOf(c).map(p => ({ ...(p.label ? { label: String(p.label).trim().slice(0, 80) } : {}), size: sizeWords(p.size), before: pic(p.before), after: pic(p.after) })),
}));
