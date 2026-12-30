// The open lines of the fix outcomes of one audit round, and what a plan or a rerun audit owes them. A round keeps one fix outcome for
// one set of root causes: a plan of the same round goes into that outcome and adds only the lines that are new (src/filing-place.mjs,
// src/filing-door.mjs, src/audit-shape.mjs). Pure reads of the board.
import { lineTitle } from './outcome-file.mjs';
import { isOpenOutcome, isGate, ended } from './board-facts.mjs';
import { auditTitle } from './audit-shape.mjs';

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

const BODY_MAX = 1200, TICKETS_MAX = 80;
// The tickets of the audit's repository that it must read before it files: open ones, and ones done since the audit started, each with its
// body (cut at BODY_MAX). The prompt holds them, so a machine that cannot read the board still reads them. '' with none. Pure.
export function readFirstText(db, ticket) {
  if (!db?.tickets || !ticket?.repo) return '';
  const since = Number(ticket.created) || 0;
  const rows = db.tickets().filter(t => t.id !== ticket.id && t.repo === ticket.repo && !isGate(t) && !auditTitle(t) && t.intent !== 'cancelled'
    && (!ended(t) || (t.stage === 'done' && Number(t.updated) >= since))).slice(-TICKETS_MAX);
  if (!rows.length) return '';
  const one = t => `- ${t.id} (${ended(t) ? 'done' : 'open'}) "${lineTitle(t.title)}"\n  ${String(t.body ?? '').trim().slice(0, BODY_MAX).replace(/\n/g, '\n  ')}`;
  return `Tickets of this repository that are open, or done since this audit started, with their bodies (read them before you file):\n${rows.map(one).join('\n')}\n`;
}

// What an audit is told of earlier work: the open fix outcomes under its round, with their open lines and the lines no ticket serves,
// then the tickets it must read before it files. '' when none.
export function earlierFixesText(db, ticket, parentJob = 'review') {
  const round = ticket?.parent, found = db?.children ? openRoundLines(db, round, parentJob, [ticket?.id]) : [];
  const rows = found.map(o => `- ${o.id} "${o.title}": ${o.lines.length ? o.lines.map(l => `line ${l.line} (${l.text})${l.served ? '' : ' has no ticket'}`).join('; ') : 'no open line'}`);
  const outcomes = found.length ? `This audit's round ${round} already holds fix outcomes from earlier runs of it. File your plan as usual, with \`outcome.parent\` set to the round: the engine places it in the open fix outcome and adds the lines that are new with their proof or reason. Serve the lines with no ticket first.\n${rows.join('\n')}\n` : '';
  return outcomes + readFirstText(db, ticket);
}
