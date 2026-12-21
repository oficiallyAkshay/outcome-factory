// The board's own copies of the shipped agent instructions (template/index/*.md, seeded into <config folder>/index by init)
// follow a release line by whole line, at each engine start. A shipped line missing from a copy the board never edited is
// added; a copy that was edited is not written, and the shipped lines new since the last start are listed in one engine
// alarm until the copy holds them. A line only in the copy stays, and the shipped file is never written. A line of a form a
// release retired (RETIRED) is replaced by the shipped line of its current form in every copy, also an edited one.
// The record (state/instructions.json) keeps, for each file, the shipped text and the copy as this code last left them.
// A copy the engine cannot write (a read-only index folder, such as one linked to a pinned copy) is left as it is and
// listed in `unwritable` with the shipped lines it lacks, so the engine raises an alarm instead of only a log line.
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIPPED = fileURLToPath(new URL('../template/index', import.meta.url));
const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : null);
// Retired line forms: in `file`, a copy line holding `old` is replaced by the shipped line holding `now`.
export const RETIRED = [
  { file: 'review.md', old: '"met":true|false', now: 'RESULT: {"status":"done"' }, // the Done-when verdict is read only as "result" (pull request 295)
  // Proofs have no deadline and are checked as often as their evidence can change (owner, 2026-12-19).
  { file: 'review.md', old: 'Reach >= 15 merged PRs; 30 days', now: '- `addProof`: a line with no `proof`' },
  // A proof is a typed record written by one writer, never a row of text (owner, 2026-12-20).
  { file: 'review.md', old: '- `proofRow`: a line with no `proof`', now: '- `addProof`: a line with no `proof`' },
  { file: 'review.md', old: 'A `proofRow` nothing produces', now: 'The engine writes an `addProof` on the line' },
  { file: 'review.md', old: 'It never gets a Proof row or a `proofRow`', now: 'It never gets a proof or an `addProof`' },
  // The old proof system is removed: nothing reads a proof as text any more.
  { file: 'review.md', old: 'and a `proofRow` (the old text form) is sent back too', now: 'The engine writes an `addProof` on the line' },
  { file: 'proof-why.md', old: '`late` (no reading came in time)', now: '- `state`: `not met` (its due date passed)' },
];
const real = t => t.split('\n').filter(l => l.trim());
const READ_ONLY = new Set(['EACCES', 'EPERM', 'EROFS']);

// The copy with each of `add` put after the copy's place of the nearest earlier shipped line it holds (at the top when none).
export function mergeLines(copy, shipped, add) {
  const out = copy.split('\n'), want = new Set(add);
  let at = 0;
  for (const l of shipped.split('\n')) {
    const end = out.length - (out.at(-1) === '' ? 1 : 0);
    if (want.delete(l)) { out.splice(Math.min(at, end), 0, l); at = Math.min(at, end) + 1; continue; }
    const i = out.indexOf(l, at);
    if (i >= 0) at = Math.min(i + 1, end);
  }
  return out.join('\n');
}

export function syncInstructions({ base, state, shipped = SHIPPED }) {
  const record = JSON.parse(read(state) ?? '{}'), added = [], flagged = [], replaced = [], unwritable = [];
  for (const name of readdirSync(shipped).filter(n => n.endsWith('.md')).sort()) {
    const file = join(base, 'index', name), found = read(file);
    if (found == null) continue; // the board does not use it (the report falls back to the engine's own copy)
    const ship = readFileSync(join(shipped, name), 'utf8'), was = record[name] ?? {}, shipLines = real(ship);
    // Never edited: the copy is as this code last left it (null once it was found edited), or (a board older than the record) holds only shipped lines.
    const edited = 'copy' in was ? was.copy !== found : real(found).some(l => !shipLines.includes(l));
    // Writes the copy; a copy the engine may not write keeps its text, and the lines it would have taken are listed.
    const lacks = [], put = (text, lines) => {
      try { writeFileSync(file, text); return true; } catch (e) {
        if (!READ_ONLY.has(e.code)) throw e;
        lacks.push(...lines);
        return false;
      }
    };
    let swaps = [], copy = found.split('\n').map(l => {
      const r = RETIRED.find(r => r.file === name && l.includes(r.old)), to = r && shipLines.find(s => s.includes(r.now));
      if (to == null || to === l) return l;
      swaps.push({ from: l, to });
      return to;
    }).join('\n');
    if (swaps.length && put(copy, swaps.map(s => s.to))) replaced.push({ file: `index/${name}`, lines: swaps });
    else if (swaps.length) { swaps = []; copy = found; }
    const have = new Set(copy.split('\n')), missing = [...new Set(shipLines.filter(l => !have.has(l)))];
    let now = copy, flags = [];
    if (!edited && missing.length) {
      const merged = mergeLines(copy, ship, missing);
      if (put(merged, missing)) { now = merged; added.push({ file: `index/${name}`, lines: missing }); }
    } else if (edited) {
      // Only lines new in this release are flagged: a line the owner left out before stays out. A board met for the first time has no last release.
      const before = new Set(was.shipped != null ? real(was.shipped) : shipLines);
      flags = missing.filter(l => (was.flagged ?? []).includes(l) || !before.has(l));
      if (flags.length) flagged.push({ file: `index/${name}`, lines: flags });
    }
    if (lacks.length) unwritable.push({ file: `index/${name}`, lines: [...new Set(lacks)] });
    record[name] = { shipped: ship, copy: edited ? was.copy ?? null : now, flagged: flags, replaced: [...(was.replaced ?? []), ...swaps] }; // an edited copy stays edited
  }
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(state, `${JSON.stringify(record, null, 2)}\n`);
  return { added, flagged, replaced, unwritable };
}

// The alarm text of the flagged and the unwritable files: one line per file, each line it lacks quoted.
const quote = lines => lines.map(l => JSON.stringify(l)).join(' ');
export const flagText = (flagged, unwritable = []) => [
  ...flagged.map(f => `${f.file} was edited, so these new shipped lines were not added: ${quote(f.lines)}`),
  ...unwritable.map(f => `${f.file} cannot be written (its index folder is read-only), so it lacks these shipped lines: ${quote(f.lines)}`),
].join('\n');
