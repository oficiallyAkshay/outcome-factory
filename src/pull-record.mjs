// Which pull request belongs to which ticket. The engine writes one record when it opens a pull request (ticket, repository,
// branch, number). Every lookup from GitHub to a ticket (a merge, a finished check, a stray, a leftover branch, red main, a run
// on another machine) goes through `ticketOfPull`: the record first, then the old reading of the branch name or an id in the title,
// so a pull request opened before the record still reaches its ticket. An engine branch that matches no ticket raises one alarm.
import { createHash } from 'node:crypto';
import { ticketOf } from '../adapters/github.mjs';

const byNumber = (repo, n) => `pull:${repo}#${n}`;
const byBranch = (repo, b) => `pullbranch:${repo}:${b}`;

// away: the run's agent ran on another machine, where its own `gh pr create` took no turn from the engine's limiter (the audit of
// src/write-audit.mjs reads this mark, so it counts that pull request as made away, not as a write that skipped the limiter).
export function recordPull(db, { ticket, repo, branch, number, away = false }) {
  if (!ticket || !repo || !Number.isFinite(Number(number))) return;
  if (away) db.kv(`pullaway:${repo}#${Number(number)}`, '1');
  const rec = JSON.stringify({ ticket, repo, branch: branch ?? null, number: Number(number) });
  db.kv(byNumber(repo, Number(number)), rec);
  if (branch) db.kv(byBranch(repo, branch), rec);
}

const read = raw => { try { return JSON.parse(raw)?.ticket ?? null; } catch { return null; } };

// The ticket the record holds for a pull request: its number first, then its branch.
export function recordedTicket(db, { repo, number, branch }) {
  if (!db?.kv || !repo) return null;
  const n = Number(number);
  return (Number.isFinite(n) && read(db.kv(byNumber(repo, n)))) || (branch && read(db.kv(byBranch(repo, branch)))) || null;
}

// The ticket whose engine branch is this digest branch (the digest branchFor makes in adapters/agent/worktree.mjs), or null. A pull request
// closed and opened again, or a check that ends before the first look of the landing, has no record yet: its branch still names its ticket.
function ticketOfDigest(db, prefix, branch) {
  const m = branch?.startsWith(prefix) && /^b-([0-9a-f]{12})$/.exec(branch.slice(prefix.length));
  if (!m || !db?.tickets) return null;
  return db.tickets().find(t => createHash('sha256').update(String(t.id)).digest('hex').slice(0, 12) === m[1])?.id ?? null;
}

// The one lookup: (branch, title, { repo, number, numbers }) -> ticket id or null. `numbers` lists pull requests a check run names.
export function ticketOfPull(db, prefix = 'of/') {
  const known = ({ repo, number, numbers = [], branch }) =>
    recordedTicket(db, { repo, number, branch }) ?? numbers.map(n => recordedTicket(db, { repo, number: n })).find(Boolean) ?? ticketOfDigest(db, prefix, branch);
  return ticketOf(prefix, known);
}

// An open pull request on an engine branch whose ticket nothing knows: one alarm, never silence.
export function alarmUnmatched(db, { repo, number, branch }) {
  db.alarm({ key: `pull-unmatched:${repo}#${number}`, text: `pull request ${number} of ${repo} is on the engine branch ${branch} but matches no ticket: no record holds it and its branch names none.` });
}

// Whether the pull request was opened by an agent that ran on another machine.
export const madeAway = (db, repo, number) => !!db?.kv?.(`pullaway:${repo}#${Number(number)}`);
