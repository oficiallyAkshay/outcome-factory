// The tickets one question holds (src/cause.mjs): the one that carries it, those that joined it by a note, and those whose waiting
// run names it. Kept apart so src/questions.mjs can list them in the text it posts.
export const HOLDS = 'holds:';

// With live, a ticket that is done or stopped is left out.
export function holdsOf(db, ticket, round, { live = false } = {}) {
  const out = [ticket], tail = `:${ticket}:${round}`;
  for (const e of db.keyed(HOLDS)) if (e.key.endsWith(tail)) out.push(e.key.slice(HOLDS.length).split(':')[0]);
  for (const r of db.runsIn('waiting')) {
    const j = db.waitingStep(r.id)?.output?.joins;
    if (j?.ticket === ticket && j.round === round) out.push(r.ticket);
  }
  const all = [...new Set(out)];
  return live ? all.filter(id => id === ticket || !['done', 'stopped'].includes(db.ticket(id)?.stage ?? 'done')) : all;
}

