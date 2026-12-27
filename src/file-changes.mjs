// What changed in a file since the version the owner read (a plan or report attached to a question: src/documents.mjs numbers its
// versions per ticket and file name). Two halves: the record of which version he read, and the comparison of two versions.
//
// Read: a version is read when he answered the question that held it, or closed its card after he opened its text (the app reports
// that close). The routes that record it take the owner only (src/api.mjs ownerOnly), so an answer or an open by the supervisor, a
// build or the chat never marks one. The card compares with the last read version older than the one it shows, so a second look at the
// same question still shows the changes. The record is per ticket and file name: the same name on another ticket is another file.
//
// Compare: both versions are cut into parts (a heading, a paragraph, a list item, a table row, a code line). A part is the same when its
// text is the same once spaces and line ends are folded. The result lists every part of the new file in order, each marked same, changed
// (with its old text), moved (otherwise the same, from another place) or added, so the parts joined give the new file exactly; the parts
// the new file lost come apart as `removed`. With no version read, or when more than half of the parts changed, the whole file is given
// and `whole` says which of the two it is.

import { kvJson } from './kv-json.mjs';

const READ = 'file-read:';
const keyOf = (ticket, name) => `${READ}${ticket}:${name}`;

// The versions of a file the owner read, oldest first: [{ version, hash }].
export function readsOf(db, ticket, name) {
  const v = kvJson(db, keyOf(ticket, name), []);
  return Array.isArray(v) ? v : [];
}

// Mark the version of a document attachment read. A file with no version (a plain attachment) is no plan series and is left out.
export function markRead(db, ticket, a) {
  if (!a?.name || !a.version || a.notes) return false;
  const reads = readsOf(db, ticket, a.name);
  if (reads.some(r => r.version === a.version && r.hash === a.hash)) return false;
  db.kv(keyOf(ticket, a.name), JSON.stringify([...reads.filter(r => r.version !== a.version), { version: a.version, hash: a.hash }].sort((x, y) => x.version - y.version)));
  return true;
}

// The last read version older than `a`'s: { version, hash } or null.
export const lastReadBefore = (db, ticket, a) => readsOf(db, ticket, a.name).filter(r => r.version < a.version).at(-1) ?? null;

const fold = s => String(s).replace(/\s+/g, ' ').trim();
const LIST = /^\s*(?:[-*+]|\d+[.)])\s+/, HEAD = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/, FENCE = /^\s*(```|~~~)/, ROW = /^\s*\|/;

// The parts of a text: { kind, text (folded), raw (as written, with its line ends and the blank lines after it), heading }.
// The raws joined give the text back.
export function partsOf(source) {
  const lines = String(source).match(/[^\n]*\n|[^\n]+$/g) ?? [], parts = [];
  const levels = [];
  let heading = '', fenced = null, last = null;
  const open = (kind, line) => { last = { kind, raw: line, body: [line], heading }; parts.push(last); };
  for (const line of lines) {
    if (fenced) {
      if (new RegExp(`^\\s*${fenced}`).test(line)) fenced = null;
      open('code', line); continue;
    }
    const fence = FENCE.exec(line);
    if (fence) { fenced = fence[1]; open('code', line); continue; }
    if (!line.trim()) { if (last) { last.raw += line; last.closed = true; } else open('blank', line); continue; }
    const h = HEAD.exec(line);
    if (h) {
      const level = h[1].length;
      while (levels.length && levels.at(-1).level >= level) levels.pop();
      heading = levels.map(x => x.text).join(' > ');
      open('heading', line);
      levels.push({ level, text: fold(h[2]) });
      heading = levels.map(x => x.text).join(' > ');
      continue;
    }
    if (ROW.test(line)) { open('row', line); continue; }
    if (LIST.test(line)) { open('item', line); continue; }
    // A line that goes on a paragraph or a list item, when no blank line has closed it.
    if (last && !last.closed && (last.kind === 'paragraph' || last.kind === 'item')) { last.raw += line; last.body.push(line); continue; }
    open('paragraph', line);
  }
  return parts.map(p => ({ kind: p.kind, text: fold(p.body.join(' ')), raw: p.raw, heading: p.heading }));
}

const words = s => new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
const like = (a, b) => { const x = words(a), y = words(b); if (!x.size && !y.size) return 1; let n = 0; for (const w of x) if (y.has(w)) n++; return n / (x.size + y.size - n || 1); };
const same = (a, b) => a.kind === b.kind && a.text === b.text;

// The longest run of parts both files hold in the same order: pairs [old index, new index].
function anchors(a, b) {
  const t = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) t[i][j] = same(a[i], b[j]) ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (same(a[i], b[j])) { out.push([i, j]); i++; j++; } else if (t[i + 1][j] >= t[i][j + 1]) i++; else j++;
  }
  return out;
}

// What changed from `before` to `after` (both are the texts of the file). With no `before`: the whole file, as the first version.
export function changesBetween(before, after) {
  const text = String(after ?? '');
  if (before == null) return { whole: 'first', text };
  const a = partsOf(before).filter(p => p.kind !== 'blank' || p.text), b = partsOf(text);
  const fixed = anchors(a, b), status = new Array(b.length).fill(null), gone = new Set(a.map((_, i) => i));
  for (const [i, j] of fixed) { status[j] = { status: 'same' }; gone.delete(i); }
  // A part that is otherwise the same but sits elsewhere is moved, not new.
  for (let j = 0; j < b.length; j++) {
    if (status[j]) continue;
    const i = [...gone].find(k => same(a[k], b[j]));
    if (i !== undefined) { gone.delete(i); status[j] = { status: 'moved', from: a[i].heading }; }
  }
  // Between the anchors, a new part of the same kind that reads like an old one (a third of its words) is that part changed.
  let [pa, pb] = [-1, -1];
  for (const [ai, bj] of [...fixed, [a.length, b.length]]) {
    for (let j = pb + 1; j < bj; j++) {
      if (status[j] || b[j].kind === 'blank') continue;
      const olds = [...gone].filter(m => m > pa && m < ai && a[m].kind === b[j].kind);
      const lone = olds.length === 1 && b.slice(pb + 1, bj).filter((x, n) => !status[pb + 1 + n] && x.kind === b[j].kind).length === 1; // the one for the one
      const k = lone ? olds[0] : olds.find(m => like(a[m].text, b[j].text) >= 0.3);
      if (k !== undefined) { gone.delete(k); status[j] = { status: 'changed', old: a[k].text }; }
    }
    [pa, pb] = [ai, bj];
  }
  const parts = b.map((p, j) => ({ ...(status[j] ?? { status: p.kind === 'blank' ? 'same' : 'added' }), kind: p.kind, heading: p.heading, text: p.text, raw: p.raw }));
  const removed = [...gone].map(i => ({ kind: a[i].kind, heading: a[i].heading, old: a[i].text }));
  const touched = parts.filter(p => p.status !== 'same').length, count = Math.max(parts.filter(p => p.kind !== 'blank').length, a.length, 1);
  if ((touched + removed.length) * 2 > count) return { whole: 'most', text };
  return { whole: null, text, parts, removed };
}

// The changes without the unchanged parts: what a card shows.
export const changedParts = r => (r.parts ?? []).filter(p => p.status !== 'same').map(({ status, kind, heading, text, old, from }) => ({ status, kind, heading, text, ...(old !== undefined ? { old } : {}), ...(from !== undefined ? { from } : {}) }));
