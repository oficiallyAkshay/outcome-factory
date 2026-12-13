// The board's own copies of the shipped agent instructions (template/index/*.md, seeded into <config folder>/index by init)
// follow a release line by whole line, at each engine start. A shipped line missing from a copy the board never edited is
// added; a copy that was edited is not written, and the shipped lines new since the last start are listed in one engine
// alarm until the copy holds them. A line only in the copy stays, and the shipped file is never written.
// The record (state/instructions.json) keeps, for each file, the shipped text and the copy as this code last left them.
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SHIPPED = fileURLToPath(new URL('../template/index', import.meta.url));
const read = f => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const real = t => t.split('\n').filter(l => l.trim());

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
  const record = JSON.parse(read(state) ?? '{}'), added = [], flagged = [];
  for (const name of readdirSync(shipped).filter(n => n.endsWith('.md')).sort()) {
    const file = join(base, 'index', name), copy = read(file);
    if (copy == null) continue; // the board does not use it (the report falls back to the engine's own copy)
    const ship = readFileSync(join(shipped, name), 'utf8'), was = record[name] ?? {};
    const shipLines = real(ship), have = new Set(copy.split('\n'));
    const missing = [...new Set(shipLines.filter(l => !have.has(l)))];
    // Never edited: the copy is as this code last left it (null once it was found edited), or (a board older than the record) holds only shipped lines.
    const edited = 'copy' in was ? was.copy !== copy : real(copy).some(l => !shipLines.includes(l));
    let now = copy, flags = [];
    if (!edited && missing.length) {
      now = mergeLines(copy, ship, missing);
      writeFileSync(file, now);
      added.push({ file: `index/${name}`, lines: missing });
    } else if (edited) {
      // Only lines new in this release are flagged: a line the owner left out before stays out. A board met for the first time has no last release.
      const before = new Set(was.shipped != null ? real(was.shipped) : shipLines);
      flags = missing.filter(l => (was.flagged ?? []).includes(l) || !before.has(l));
      if (flags.length) flagged.push({ file: `index/${name}`, lines: flags });
    }
    record[name] = { shipped: ship, copy: edited ? was.copy ?? null : now, flagged: flags }; // an edited copy stays edited
  }
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(state, `${JSON.stringify(record, null, 2)}\n`);
  return { added, flagged };
}

// The alarm text of the flagged files: one line per file, each new line quoted.
export const flagText = flagged => flagged.map(f => `${f.file} was edited, so these new shipped lines were not added: ${f.lines.map(l => JSON.stringify(l)).join(' ')}`).join('\n');
