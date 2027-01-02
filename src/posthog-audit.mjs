// The audit that stores the PostHog record. The record comes from a done audit of the repository (src/posthog-record.mjs, keepPosthog), and
// nothing started one for the engine and the Mac app, so `faults --reports` counted "no record yet" for each, for ever. Each pass: a counted
// repository with no record, or a newest record near the stale age, with no open audit of it that can run gets one audit ticket filed. Pure of the clock.
import { COUNTED_REPOS, REPORTS_STALE_DAYS, recordsOfRepo } from './posthog-record.mjs';
import { AUDIT_SHAPE } from './audit-shape.mjs';
import { ENGINE_ROLE } from './filing-check.mjs';
import { ended } from './board-facts.mjs';

export const RENEW_DAYS = REPORTS_STALE_DAYS - 2; // a new audit is filed this long after the newest record, before the count goes stale
export const titleOf = key => `Audit the PostHog fault reports of ${key}`;
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

// The repository keys the board holds for the counted repositories: [{ key, github }]. Pure.
export const countedKeys = repoInfo => Object.entries(repoInfo ?? {}).filter(([, v]) => COUNTED_REPOS.some(c => same(c, v?.github))).map(([key, v]) => ({ key, github: v.github }));

// Which counted repositories are owed an audit now: no record, or the newest one older than RENEW_DAYS; and no open audit ticket of it.
export function owed(db, repoInfo, now = db.now()) {
  return countedKeys(repoInfo).filter(({ key, github }) => {
    const last = recordsOfRepo(db, github).at(-1);
    const due = !last || now - Date.parse(last.body.to) > RENEW_DAYS * 86_400_000;
    // An open audit held by a blocker that is not done runs no read, so it stands for no audit: a held one never made a record, and the
    // count stayed at "no record yet" for ever behind it. A new audit is owed, and an audit that runs holds the next pass off as before.
    const open = db.tickets().some(t => t.title === titleOf(key) && !ended(t) && !(t.blockers ?? []).some(id => { const b = db.ticket(id); return b && !ended(b); }));
    return due && !open;
  });
}

const bodyOf = key => [`Read PostHog for the repository ${key}: the fault reports its engine sent, and whether each fix held. Start from the "PostHog from" time you are given, and end now.`,
  'Give the "posthog" object in your done RESULT line (docs/reference/faults.md, "The PostHog record of an audit"): repo, from, to, complete, reports, installs, bad, tickets and fixes. The engine keeps it as the record that `outcome-factory faults --reports` reads.',
  'This audit has one part: the read of PostHog. It has no screen, no look and no page to open, so list no part that needs a browser.',
  AUDIT_SHAPE].join('\n\n');

// File one audit ticket for each repository owed one. ctx: { db, tracker, repoInfo, into: cfg.filing.alarms, now }. Returns the ids filed.
export async function fileAudits(ctx) {
  const { db, tracker, repoInfo, into } = ctx, made = [];
  if (!tracker?.create) return made;
  const head = into?.under && db.ticket(into.under), under = head && !ended(head) ? into.under : null;
  const day = new Date(db.now()).toISOString().slice(0, 10);
  for (const { key } of owed(db, repoInfo, db.now())) {
    // The tracker keeps one ticket for one key. An audit that closed the same day with no record left its key taken, so a second audit the
    // same day got that closed ticket back and none ever ran: the count of earlier audits of this repository ends the key.
    const title = titleOf(key), body = bodyOf(key), roles = [ENGINE_ROLE], round = db.tickets().filter(t => t.title === title).length;
    const { refused: _r, unmapped: _u, stage: _s, ...m } = await tracker.create({ title, body, parent: under, repo: key, job: 'audit', roles, key: `posthog-audit:${key}:${day}${round ? `:${round}` : ''}` });
    if (!db.ticket(m.id)) db.upsertTicket({ title, body, parent: under, blockers: [], job: 'audit', ...m, roles, source: tracker.name ?? m.source }, { by: 'engine' });
    made.push(m.id);
  }
  return made;
}

// `faults --reports --list`: for each counted repository with no record, the open audit ticket that should make one and why it does not
// run (a blocker, or its stage), so a count held at "no record yet" names what holds it. Reads the board only.
export function auditHolds(db, repoInfo) {
  const lines = [];
  for (const { key, github } of countedKeys(repoInfo)) {
    if (recordsOfRepo(db, github).length) continue;
    const open = db.tickets().filter(t => t.title === titleOf(key) && !ended(t));
    if (!open.length) { lines.push(`audit: ${github} has no record and no open audit`); continue; }
    for (const t of open) {
      const held = (t.blockers ?? []).filter(id => { const b = db.ticket(id); return b && !ended(b); });
      lines.push(`audit: ${github} has no record; ${t.id} is ${t.stage ?? 'open'}${held.length ? `, held by ${held.join(', ')}` : ''}`);
    }
  }
  return lines;
}
