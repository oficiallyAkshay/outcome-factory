// The record of a setup up to its first real release (src/npm-setup.mjs keeps the rows). A record is `published` only when npm holds
// a version of the package that is not the placeholder, that a trusted publisher of the setup's repository published (the release
// workflow), after the trusted publisher was added, and the record is a set-up one of the owner's press whose steps all finished after
// that press. A version a person published, the placeholder, a setup by hand and a test or planted setup never count. A trusted
// publisher added and no release within 36 hours is said on each ticket that waits, before npm's limit of 2 days ends.
import { recordsOf, askedOf, advanceSteps, KIND, TWO_DAYS, RECHECK_MS } from './npm-setup.mjs';
import { STEPS, PLACEHOLDER_VERSION } from './npm-run.mjs';
import { isTestTicket } from './test-ticket.mjs';

export const LATE_MS = 36 * 3_600_000;
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A release of the workflow: a real version, published by a trusted publisher from the setup's repository.
const release = (v, f) => v.version !== PLACEHOLDER_VERSION && v.publishedBy === 'trusted-publisher' && same(v.repository, f.repo);

// Reads the registry once and moves the newest record of the package as far as the registry shows. A registry that cannot be read throws:
// it is unread, never "no release". Answers { state, via }.
export async function settle(db, pkg, { registry }) {
  const recs = recordsOf(db, pkg), last = recs.at(-1);
  if (!last || last.state === 'published' || !last.fields) return { state: last?.state ?? null, via: last?.via ?? null };
  const seen = await registry(pkg), press = recs[0].startedAt ?? recs[0].at, s = last.steps ?? {};
  const real = (seen?.versions ?? []).filter(v => release(v, last.fields) && v.at >= press);
  if (!real.length || last.via !== 'card') return { state: last.state, via: last.via };
  const whole = STEPS.every(k => s[k]?.done && s[k].at >= press) && !s.trust.skipped;
  const first = real.filter(v => v.at >= s.trust?.at).sort((a, b) => a.at - b.at)[0];
  if (whole && last.state === 'set-up' && !isTestTicket(last.ticket) && first) { advanceSteps(db, pkg, { state: 'published', version: first.version }); return { state: 'published', via: 'card' }; }
  // A real release the setup did not lead to: the owner finished it by hand.
  advanceSteps(db, pkg, { via: 'hand' });
  return { state: last.state, via: 'hand' };
}

// A trusted publisher was added (the setup is set up) and 36 hours passed with no release: each ticket that waits gets one note, with
// the time that is left before npm ends the publisher. Answers the tickets it wrote to.
export function noticeLate(db, pkg, now = db.now()) {
  const last = recordsOf(db, pkg).at(-1), at = last?.steps?.trust?.at;
  if (last?.state !== 'set-up' || !at || now - at < LATE_MS) return [];
  const hours = Math.max(0, Math.floor((TWO_DAYS - (now - at)) / 3_600_000));
  const text = `The trusted publisher of ${pkg} was added ${Math.floor((now - at) / 3_600_000)} hours ago and no release followed. npm ends it after 2 days${hours ? `: about ${hours} hours are left` : ': it has ended or ends now'}. Run the release workflow.`;
  const tickets = askedOf(db, pkg).filter(a => a.state === 'asked').map(a => a.ticket);
  for (const t of tickets) db.addEntry({ ticket: t, kind: 'note', key: `npm-late:${pkg}:${t}:${at}`, body: { text } });
  return tickets;
}

// One pass over every package with a record that is not published. An engine that cannot read the registry waits for the next pass.
export async function passPublished(db, { registry, log = () => {} }) {
  const packages = [...new Set(db.keyed(`${KIND}:record:`).map(e => e.body.package))];
  for (const p of packages) {
    try { await settle(db, p, { registry }); noticeLate(db, p); }
    catch (e) { log(`npm setup of ${p}: the registry was not read (${String(e?.message ?? e).slice(0, 200)}); read again in ${RECHECK_MS / 60_000} minutes`); }
  }
}
