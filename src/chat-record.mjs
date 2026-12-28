// The full record of a proof, as the blocks its chat reply reads. Each fact says where it came from and its time; the newest reading is first.
// Items a check found (file names and the like) are kept with the reading, so the reply can name them.
const iso = t => (Number.isFinite(t) ? new Date(t).toISOString() : 'unknown time');
const clip = (v, n) => String(typeof v === 'string' ? v : JSON.stringify(v ?? null)).slice(0, n);
const ITEMS = 40;

const readingLine = (r, src) => {
  const items = Array.isArray(r.items) ? r.items.slice(0, ITEMS) : [];
  const more = Math.max(0, (r.items?.length ?? 0) - items.length) + (r.itemsCut > 0 ? r.itemsCut : 0);
  return `[reading] time: ${iso(r.made)}; source: ${r.source ?? src ?? 'not recorded'}; ${r.skipped ? `skipped: ${r.skipped}` : r.unread ? `not read: ${r.reason ?? 'no reason recorded'}` : `found: ${clip(r.value, 300)}`}`
    + (items.length ? `; items: ${items.map(i => `${i.name ?? i}${i.ok === false ? ' (not ok)' : ''}`).join(', ')}${more ? ` (and ${more} more)` : ''}` : '');
};

export function proofBlocks(db, outcome, line) {
  const t = db.ticket(outcome), l = line;
  const readings = db.checkIns(outcome, l.line, { manual: true }).slice().sort((a, b) => b.made - a.made).slice(0, 30);
  const edits = (l.edits ?? []).map(e => `[edit] time: ${iso(e.at)}; by: ${e.by}; changes: ${clip(e.changes, 400)}`);
  const under = db.tickets().filter(x => x.parent === outcome && String(x.line ?? '').split(',').map(Number).includes(l.line));
  const runs = under.flatMap(x => db.runsOf(x.id).filter(r => r.state === 'running').map(r => `${x.id} runs now (${r.job ?? 'step'})`));
  return [
    `[claim] source: the outcome's Done-when line ${l.line}; ${JSON.stringify({ outcome, line: l.line, key: l.key, text: l.text, detail: l.detail ?? null })}`,
    `[goal and measure] source: the proof of the line\nGoal: ${t?.title ?? outcome}\nProof: ${l.proof ? clip(l.proof, 3000) : '(none)'}`,
    `Readings, newest first (the newest reading wins over any older one; when none holds the answer, say so):\n${readings.map(r => readingLine(r, l.proof?.source?.type)).join('\n') || '(none)'}`,
    `State: source: the line record, time ${iso(l.at)}\n${clip({ state: l.state, value: l.value ?? null, evidence: l.evidence ?? null, removed: l.removed ?? null }, 1500)}`,
    `Edits and reasons, oldest first:\n${edits.join('\n') || '(none)'}`,
    `Tickets under this line (source: the board):\n${under.map(x => `[ticket ${x.id}] ${x.title ?? ''}; state: ${x.stage}; intent: ${x.intent}`).join('\n') || '(none)'}`,
    `What runs now and when the next check is (source: the line record and its runs, as of ${iso(db.now?.() ?? Date.now())}):\n${[...runs, `next check: ${l.next ? iso(l.next) : 'none planned'}`].join('\n')}`,
    `Outcome text (source: ${outcome}, its description):\n${clip(t?.body ?? '', 6000) || '(none)'}`,
  ];
}
