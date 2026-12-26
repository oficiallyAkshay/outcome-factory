// Which repository a stored pull request number belongs to. The engine keeps a run's pull request as a number only (db.pr). After a
// repository switch the new repository numbers its pull requests from 1 again, so an old number means another pull request there.
// A repository entry in adapters.repos may name its archive and the time of the switch: { archive: { github: 'owner/old', switched: <ISO time or ms> } }.
// A number a run opened before that time is read from the archive; a later one, or any repository with no archive, from the repository itself.

const timeOf = v => (typeof v === 'number' ? v : Date.parse(v));

// The GitHub repository (owner/name) that holds the pull request a run opened. repo: the adapters.repos entry; openedAt: ms.
export function pullHome(repo, openedAt) {
  const a = repo?.archive, at = timeOf(a?.switched);
  if (!a?.github || !Number.isFinite(at) || openedAt == null) return repo?.github;
  return openedAt < at ? a.github : repo.github;
}

// Every live read of a stored number asks the hub this gives: adapters.githubFor(ticket, run) uses it (src/engine.mjs).
export const hubFor = (adapters, ticket, run) => adapters.githubFor?.(ticket, run) ?? adapters.github;

// A stored number opened before GitHub made the repository it is read in belongs to an earlier repository of the same name (the old one was
// replaced): GitHub says it by the repository's own creation time, so no setting names it. Null: it cannot be told now (a failed read).
export async function foreignPr(db, hub, run) {
  if (db.pr(run) === null) return false;
  const made = await Promise.resolve(hub?.created?.()).catch(() => null), opened = db.prOpened(run);
  return Number.isFinite(made) && Number.isFinite(opened) ? opened < made : false;
}

// A run holding such a number forgets it, and its steps from the first push, pull request or landing step on run again, so the finished work gets
// a pull request in the repository that stands now. Returns the forgotten number, or null.
export async function dropForeignPr(db, { run, runbook, ticket, adapters, scope = '' }) {
  if (scope || db.pr(run) === null) return null;
  let hub;
  try { hub = adapters.githubFor?.(db.ticket(ticket.id) ?? ticket) ?? adapters.github; } catch { return null; }
  if (!(await foreignPr(db, hub, run))) return null;
  const n = db.pr(run), from = runbook.steps.findIndex(s => s.run === 'github.push' || s.run === 'github.pr.open' || s.until === 'github.pr.merged');
  db.tx(() => {
    db.setPr(run, null);
    db.meta(`prforeign:${run}`, n);
    db.addEntry({ ticket: ticket.id, kind: 'note', key: `pr-foreign:${run}:${n}`, body: { text: `Pull request ${n} was opened in an earlier repository of the same name, which GitHub has replaced. It is not read here; the finished work gets a pull request in the repository that stands now.` } });
    if (from >= 0) for (const s of runbook.steps.slice(from)) db.setStep(run, `${runbook.id}/${s.id}`, 'redo');
  });
  return n;
}
