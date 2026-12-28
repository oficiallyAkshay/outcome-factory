// The thing a wait waits for, typed (src/moot.mjs reads it). `until` (src/until.mjs) says what ends a wait; `thing` says what that is, so
// the engine can check that it can still happen. Words stay as the reason shown and are never the thing.
//   { type: 'ticket', id }                                   a ticket
//   { type: 'question', ticket, round, repo, answer? }       an open question that the card shows and a person can answer
//   { type: 'pull-request', repo, number }
//   { type: 'release', tool, machine?, repo }                a release of a self-updating tool
//   { type: 'process', machine, pid, started } or { type: 'process', machine, job }   a process (a background job is one)
//   { type: 'repository', repo }
//   { type: 'time', at, repo? }                              a time; a wait on a failure, a merge or a retry also names its repository
// This file is a leaf (src/db.mjs loads it).

export const TYPES = ['ticket', 'question', 'pull-request', 'release', 'process', 'repository', 'time'];
// What a wait for a time may name as the thing it watches (thingOf below): never a question, a repository or a time.
export const WATCHABLE = ['ticket', 'pull-request', 'release', 'process'];

const s = v => typeof v === 'string' && v.length > 0;
const CHECKS = {
  ticket: t => (s(t.id) ? null : 'a ticket thing names no ticket'),
  question: t => (s(t.ticket) && Number.isInteger(t.round) && t.round > 0 && typeof t.repo === 'string' ? null : 'a question thing names no ticket, round and repository'),
  'pull-request': t => (s(t.repo) && Number.isInteger(t.number) && t.number > 0 ? null : 'a pull-request thing names no repository and number'),
  release: t => (s(t.tool) && typeof t.repo === 'string' ? null : 'a release thing names no tool and repository'),
  process: t => (s(t.machine) && ((Number.isInteger(t.pid) && t.pid > 0 && s(t.started)) || s(t.job)) ? null : 'a process thing names no machine, and no process id with its start time or job id'),
  repository: t => (s(t.repo) ? null : 'a repository thing names no repository'),
  time: t => (Number.isFinite(t.at) ? null : 'a time thing names no time'),
};

// Why `t` is no typed thing (a sentence), or null.
export function thingFault(t) {
  if (!t || typeof t !== 'object') return 'it names no thing';
  const check = CHECKS[t.type];
  return check ? check(t) : `its type "${t.type}" is none of ${TYPES.join(', ')}`;
}

// The thing an `until` names, for a wait written without one (and for a wait stored before things existed). `look` gives the tracker repository
// of a ticket and the pull request of the run: { repoOf(ticket), pr }. null when nothing in the wait names a thing.
export function deriveThing(until, output, run, look = {}) {
  const repo = look.repoOf?.(run.ticket) ?? '';
  if (until?.kind === 'time') return { type: 'time', at: until.at, ...(repo ? { repo } : {}) };
  if (until?.kind === 'ticket') return { type: 'ticket', id: until.ticket };
  if (until?.kind === 'question') return { type: 'question', ticket: until.ticket, round: until.round, repo: look.repoOf?.(until.ticket) ?? '', ...(until.answer ? { answer: true } : {}) };
  if (until?.kind !== 'event') return null;
  const r = output?.release;
  if (r?.tool) return { type: 'release', tool: r.tool, ...(r.machine ? { machine: r.machine } : {}), repo };
  if (!repo) return null;
  return look.pr ? { type: 'pull-request', repo, number: look.pr } : { type: 'repository', repo };
}

// The thing a step output names: an explicit one that fits its `until`, else the one the `until` names. A wait for a time may name a
// watched ticket, pull request, release or process; an event may name any; the other kinds always read their own.
export function thingOf(output, run, look) {
  const t = output?.thing, u = output?.until;
  if (t && !thingFault(t) && ((u?.kind === 'time' && WATCHABLE.includes(t.type)) || (u?.kind === 'event' && t.type !== 'time'))) return t;
  return deriveThing(u, output, run, look);
}

// A short phrase for the instruction and the card.
export function describe(t) {
  switch (t?.type) {
    case 'ticket': return `ticket ${t.id}`;
    case 'question': return `question ${t.round} of ${t.ticket}`;
    case 'pull-request': return `pull request ${t.number} of ${t.repo}`;
    case 'release': return `a release of ${t.tool}`;
    case 'process': return t.job ? `job ${t.job} on ${t.machine}` : `process ${t.pid} on ${t.machine}`;
    case 'repository': return `repository ${t.repo}`;
    default: return 'a time';
  }
}
