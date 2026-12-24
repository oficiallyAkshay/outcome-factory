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
