// An open pull request on the engine's branches whose title or body names a ticket: its title and body are written again without the
// ticket words (src/ticket-words.mjs). One pass with the stray sweep; a pull request already clean costs no write. Off with
// adapters.agent.branchNames: "ticket" (the old names come back, and the old words with them).
import { hasTicketWords, scrubTicketWords } from './ticket-words.mjs';
import { guarded, SKIPPED } from './refused-call.mjs';

export async function tidyPulls(db, hubs, { prefix = 'of/', names = 'code' } = {}) {
  if (names === 'ticket') return 0;
  let n = 0;
  for (const hub of hubs) {
    if (!hub?.openPrTexts || !hub?.editPr) continue;
    const prs = await guarded(db, { name: 'pull-words', target: hub.slug ?? 'repository', settings: { prefix }, named: true }, () => hub.openPrTexts(prefix));
    if (prs === SKIPPED) continue;
    for (const p of prs) {
      if (!hasTicketWords(p.title) && !hasTicketWords(p.body)) continue;
      const title = scrubTicketWords(p.title) || 'Work', body = scrubTicketWords(p.body);
      await hub.editPr(p.number, { title, body }); n++;
    }
  }
  return n;
}
