// The open lines of the fix outcomes of one audit round, and what a plan or a rerun audit owes them. A round keeps one fix outcome for
// one set of root causes: a plan of the same round goes into that outcome and adds only the lines that are new (src/filing-place.mjs,
// src/filing-door.mjs, src/audit-shape.mjs). Pure reads of the board.
import { lineTitle } from './outcome-file.mjs';
import { isOpenOutcome, isGate, ended } from './board-facts.mjs';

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
  return `This audit's round ${round} already holds fix outcomes from earlier runs of it. File your plan as usual, with \`outcome.parent\` set to the round: the engine places it in the open fix outcome, adds the lines that are new with their proof or reason, and files no ticket that an open or a finished ticket already covers (the receipt names that ticket). Serve the lines with no ticket first.\n${rows.join('\n')}\n`;
}
