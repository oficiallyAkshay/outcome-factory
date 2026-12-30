// The open lines of the fix outcomes of one audit round, and what a plan or a rerun audit owes them. A round keeps one fix outcome for
// one set of root causes: a filing line that says what an open line of a sibling outcome already says is a repeat, and a rerun of an
// audit adds to the outcomes its earlier runs filed (src/filing-door.mjs, src/audit-shape.mjs). Pure reads of the board.
import { lineTitle } from './outcome-file.mjs';
import { isOpenOutcome, isGate, ended } from './board-facts.mjs';
import { wordsOf } from './instructions.mjs';
import { titleKeys, withKey } from './stage.mjs';

const norm = s => lineTitle(s).toLowerCase().replace(/\s+/g, ' ').trim();
// A proof's measure as one string: its source and select, never the evidence or the machine that reads it. Null with no source.
export function proofSig(proof) {
  const s = proof?.source;
  if (!s || typeof s !== 'object') return null;
  const { evidence: _e, machine: _m, ...rest } = s;
  const keys = o => (o && typeof o === 'object' ? (Array.isArray(o) ? o.map(keys) : Object.fromEntries(Object.keys(o).sort().map(k => [k, keys(o[k])]))) : o);
  return JSON.stringify(keys(rest));
}
const sameLine = (a, b) => (!!a.title && a.title === b.title) || (!!a.sig && a.sig === b.sig);

// The open outcomes under `parent` that are not `skip`, each with its lines that are not met: [{ id, title, lines: [{ line, text, sig, served }] }].
export function openRoundLines(db, parent, parentJob = 'review', skip = []) {
  if (!parent) return [];
  return db.children(parent).filter(c => !skip.includes(c.id) && isOpenOutcome(db, c, parentJob)).map(c => {
    const kids = db.children(c.id).filter(k => !isGate(k) && !ended(k));
    const serves = n => kids.some(k => [k.line].flat().flatMap(l => (typeof l === 'string' ? l.split(',') : [l])).map(Number).includes(n));
    return { id: c.id, title: c.title, lines: db.lines(c.id).filter(l => l.state !== 'met').map(l => ({ line: l.line, text: lineTitle(l.text), title: norm(l.text), sig: proofSig(l.proof), served: serves(l.line) })) };
  });
}

// Each plan line (its text and its proof, by 1-based number) that repeats an open line of a sibling outcome:
// [{ planLine, outcome, line, text }]. `lines` are the plan's line texts, `proofs` its [{ line, proof }].
export function repeatedLines(db, parent, lines, proofs, parentJob = 'review', skip = []) {
  const mine = lines.map((t, i) => ({ title: norm(t), sig: proofSig((Array.isArray(proofs) ? proofs : []).find(p => p?.line === i + 1)?.proof) }));
  const out = [];
  for (const o of openRoundLines(db, parent, parentJob, skip)) for (const l of o.lines) {
    const i = mine.findIndex(m => sameLine(m, l));
    if (i >= 0) out.push({ planLine: i + 1, outcome: o.id, line: l.line, text: l.text });
  }
  return out;
}

// What a rerun audit is told: the open fix outcomes under its round, with their open lines and the lines no ticket serves. '' when none.
export function earlierFixesText(db, ticket, parentJob = 'review') {
  const round = ticket?.parent, found = openRoundLines(db, round, parentJob, [ticket?.id]);
  if (!found.length) return '';
  const rows = found.map(o => `- ${o.id} "${o.title}": ${o.lines.length ? o.lines.map(l => `line ${l.line} (${l.text})${l.served ? '' : ' has no ticket'}`).join('; ') : 'no open line'}`);
  return `This audit's round ${round} already holds fix outcomes from earlier runs of it. Add to them: file with \`"into": "<id>"\` the tickets that serve their open lines, the lines with no ticket first, and never file a second outcome for the same causes. A new outcome is only for causes none of their open lines names.\n${rows.join('\n')}\n`;
}

// How many words of a ticket title a line's text holds (a trailing "s" never splits two forms of one word). Pure.
const stem = w => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const stems = t => new Set([...wordsOf(t)].map(stem));
export function lineFit(title, lineText) {
  const a = stems(withKey(title, null)), b = stems(lineTitle(lineText));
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
  const show = l => ({ line: l.line, key: l.key ?? null, text: lineTitle(l.text) });
  for (const t of tickets) {
    const keys = [t.lineKey, ...titleKeys(t.title)].filter(Boolean);
    const named = keys.map(k => byKey.get(k)).filter(Boolean);
    const best = [...lines].sort((x, y) => lineFit(t.title, y.text) - lineFit(t.title, x.text))[0];
    const fits = best && lineFit(t.title, best.text) > 0 ? best : null;
    if (t.lineKey && !byKey.has(t.lineKey)) { out.push({ ticket: t.key, line: t.line ?? null, fits: fits ? show(fits) : null, why: `names the line key "${t.lineKey}", which no line of the outcome has` }); continue; }
    if (named.length && t.line != null && !named.some(l => l.line === t.line)) { out.push({ ticket: t.key, line: t.line, fits: show(named[0]), why: `names line ${t.line} by number and line ${named[0].line} by key` }); continue; }
    if (named.length || t.line == null) continue;
    const mine = lines.find(l => l.line === t.line);
    if (mine && fits && fits.line !== t.line && lineFit(t.title, mine.text) < lineFit(t.title, fits.text)) out.push({ ticket: t.key, line: t.line, fits: show(fits), why: `sits on line ${t.line} ("${lineTitle(mine.text)}"), which it does not serve` });
  }
  return out;
}

// The words a refusal of a misplaced ticket says.
export const misplacedText = m => `${m.ticket} ${m.why}${m.fits ? `: its title fits line ${m.fits.line} ("${m.fits.text}")${m.fits.key ? `, key ${m.fits.key}` : ''}. Name that line by its key` : '. Name its line by its key'}`;
