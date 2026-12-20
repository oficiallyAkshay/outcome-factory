// The filing check: is an outcome fully filed, so the engine runs every line of it with no question? One function holds the
// rules, with no agent. `GET /api/filing/check/:outcome` answers it and `scripts/check-filing.mjs <outcome id>` prints that answer.
// Each fault is data: { ticket, rule, text, line? }. A work stream that is off is no fault: it is a note.
import { doneWhenDetail } from './stage.mjs';

// The ticket the engine files itself for a Done-when line its review found not met (src/steps.mjs): it serves no line of the filing.
export const ENGINE_LINE_TICKET = /^Make this true: /;
const HEAD = /^\s*parent:/i;
const repoLabels = t => (t.labels ?? []).map(String).filter(l => l.startsWith('repo:'));
const linesOf = t => [t.line].flat().flatMap(l => (typeof l === 'string' ? l.split(',') : [l])).map(Number).filter(n => Number.isInteger(n) && n > 0);

// The title rules of a Done-when line: a 2 to 5 word title with its sentence indented under it.
export function lineTitleFaults(lines) {
  const out = [];
  lines.forEach((l, i) => {
    const words = l.text.split(/\s+/).length, line = i + 1;
    if (words > 5) out.push({ line, text: `line ${line} title is over 5 words: "${l.text}"` });
    if (words < 2) out.push({ line, text: `line ${line} title is under 2 words` });
    if (!l.detail) out.push({ line, text: `line ${line} has no description under it` });
  });
  return out;
}

// The rules of one ticket under an outcome, read from the ticket alone: it serves one of the outcome's lines, has one repository with a
// key in adapters.repos, and has its own "Done when" list. lines: the outcome's line count (0: not known). repos: the repository keys
// (null: not known). stated: only what the ticket states is judged (a line it names, a repository it names), which is how fileChild
// (src/child.mjs) runs them on every ticket the engine files.
export function ticketFaults(c, { repos = null, lines = 0, stated = false } = {}) {
  const out = [], fault = (rule, text) => out.push({ ticket: c.id, rule, text });
  const served = linesOf(c), repo = c.labels ? repoLabels(c).map(l => l.slice('repo:'.length)) : [c.repo].filter(Boolean);
  if (served.length !== 1 && !(stated && !served.length)) fault('serves', `must serve one line, serves ${served.length}`);
  else if (served.length === 1 && lines && served[0] > lines) fault('serves', `serves line ${served[0]}, the outcome has ${lines} line${lines === 1 ? '' : 's'}`);
  if (repo.length !== 1) { if (!stated || repo.length > 1) fault('repository', `needs one repo: label, has ${repo.length}`); }
  else if (repos && !repos.includes(repo[0])) fault('repo-key', `repository ${repo[0]} has no key in adapters.repos of the engine config`);
  if (!stated && !doneWhenDetail(c.body).length) fault('done-when', 'no "Done when" list');
  return out;
}

// outcome: the outcome ticket ({ id, title, body }); tickets: its child tickets ({ id, title, body, labels, line, intent, kind }).
// ctx: what the engine reads for them.
//  - streamOf(t): the work stream that runs t ({ id, mode }), or null when it is in none (unplaced, the catch-all, or no lane takes it).
//  - repos: the repository keys of adapters.repos.
//  - labels: the tracker's label names on the team, or null when the tracker keeps none (no label rule then).
//  - team: the team the labels were read for, named in the fault.
export function checkFiling(outcome, tickets, { streamOf = () => null, repos = [], labels = null, team = null } = {}) {
  const faults = [], notes = [];
  const fault = (ticket, rule, text, line) => faults.push({ ticket, rule, text, ...(line ? { line } : {}) });
  const off = new Set();
  const stream = t => {
    const s = streamOf(t);
    if (s && s.mode === 'off' && !off.has(s.id)) { off.add(s.id); notes.push({ ticket: t.id, rule: 'stream-off', text: `work stream ${s.id} is off: nothing in it starts until it is live again` }); }
    return s;
  };
  const lines = doneWhenDetail(outcome.body);
  if (!HEAD.test(outcome.title ?? '')) fault(outcome.id, 'title', 'title does not start with "Parent:"');
  if (!lines.length) fault(outcome.id, 'done-when', 'no "Done when" list');
  if (!stream(outcome)) fault(outcome.id, 'stream', 'in no work stream');
  for (const f of lineTitleFaults(lines)) fault(outcome.id, 'line-title', f.text, f.line);
  const live = tickets.filter(c => c.intent !== 'cancelled' && c.kind !== 'gate');
  // A session ticket serves its line; the engine's own line ticket does not, so a line only it serves is not filed.
  const session = live.filter(c => !ENGINE_LINE_TICKET.test(c.title ?? ''));
  lines.forEach((l, i) => {
    if (!session.some(c => linesOf(c).includes(i + 1))) fault(outcome.id, 'line-ticket', `line ${i + 1} "${l.text}" has no session ticket`, i + 1);
  });
  for (const c of session.filter(c => ['open', 'held'].includes(c.intent ?? 'open') && !HEAD.test(c.title ?? ''))) {
    const own = ticketFaults(c, { repos, lines: lines.length }), repo = repoLabels(c);
    faults.push(...own.filter(f => f.rule !== 'done-when'));
    if (repo.length === 1 && labels && !labels.some(l => l.toLowerCase() === repo[0].toLowerCase())) fault(c.id, 'repo-label', `label ${repo[0]} is missing on team ${team ?? c.team ?? '?'}`);
    // A ticket in a tracker state the engine never runs (Backlog, Triage, an unmapped one) is held: it never starts.
    if (c.intent === 'held') fault(c.id, 'held', `is held${c.unmapped ? ` in "${c.unmapped}"` : ''}, a state the engine never runs: move it to Todo`);
    if (!stream(c)) fault(c.id, 'stream', 'in no work stream: nothing would ever start it');
    faults.push(...own.filter(f => f.rule === 'done-when'));
  }
  return { outcome: outcome.id, ok: !faults.length, faults, notes };
}

// A work ticket outside any checked outcome still needs a repository the engine runs: with none it waits as a question.
export function looseFaults(t) {
  if (t.job === 'review' || t.kind === 'gate') return [];
  if (repoLabels(t).length !== 1) return [{ ticket: t.id, rule: 'repository', text: `needs one repo: label, has ${repoLabels(t).length}` }];
  if (!t.job) return [{ ticket: t.id, rule: 'repo-key', text: 'the engine will not run it: is the repository in the config?' }];
  return [];
}
