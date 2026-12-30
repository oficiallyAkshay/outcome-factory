// Which Done-when line a fix ticket serves, read from its title: the tickets of a plan that sit on a line they do not serve. Pure, and it
// imports no filing module, so the door (src/filing-door.mjs) and the tree filer (src/outcome-file.mjs) both use it. Line texts are
// passed already without their line key (lineTitle of src/outcome-file.mjs).
import { wordsOf } from './instructions.mjs';
import { titleKeys, withKey } from './stage.mjs';

// How many words of a ticket title a line's text holds (a trailing "s" never splits two forms of one word). Pure.
const stem = w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const stems = t => new Set([...wordsOf(t)].map(stem));
export function lineFit(title, lineText) {
  const a = stems(withKey(title, null)), b = stems(lineText);
  let n = 0;
  for (const w of a) if (b.has(w)) n++;
  return n;
}

// The tickets that sit on a line they do not serve. lines: the outcome's lines [{ line, key?, text }] (the new ones included); tickets: [{ key, title, line, lineKey? }].
// A ticket names its line by `lineKey` or by a line key at the end of its title; a line number that names another line than that key, a key no line
// has, and a number whose line shares fewer words with the title than another line does are each a fault, naming the line the title fits.
// Returns [{ ticket, line, fits: { line, key, text }, why }]. Pure.
export function misplacedTickets(lines, tickets) {
  const out = [], byKey = new Map(lines.filter(l => l.key).map(l => [l.key, l]));
  const show = l => ({ line: l.line, key: l.key ?? null, text: l.text });
  for (const t of tickets) {
    const keys = [t.lineKey, ...titleKeys(t.title)].filter(Boolean);
    const named = keys.map(k => byKey.get(k)).filter(Boolean);
    const best = [...lines].sort((x, y) => lineFit(t.title, y.text) - lineFit(t.title, x.text))[0];
    const fits = best && lineFit(t.title, best.text) > 0 ? best : null;
    if (t.lineKey && !byKey.has(t.lineKey)) { out.push({ ticket: t.key, line: t.line ?? null, fits: fits ? show(fits) : null, why: `names the line key "${t.lineKey}", which no line of the outcome has` }); continue; }
    if (named.length && t.line != null && !named.some(l => l.line === t.line)) { out.push({ ticket: t.key, line: t.line, fits: show(named[0]), why: `names line ${t.line} by number and line ${named[0].line} by key` }); continue; }
    if (named.length || t.line == null) continue;
    const mine = lines.find(l => l.line === t.line);
    if (mine && fits && fits.line !== t.line && lineFit(t.title, mine.text) < lineFit(t.title, fits.text)) out.push({ ticket: t.key, line: t.line, fits: show(fits), why: `sits on line ${t.line} ("${mine.text}"), which it does not serve` });
  }
  return out;
}

// The words a refusal of a misplaced ticket says.
export const misplacedText = m => `${m.ticket} ${m.why}${m.fits ? `: its title fits line ${m.fits.line} ("${m.fits.text}")${m.fits.key ? `, key ${m.fits.key}` : ''}. Name that line by its key` : '. Name its line by its key'}`;
