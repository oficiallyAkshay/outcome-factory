// The built-in code steps and wait checks that runbooks name. A config may add its own module of steps.
import { exec } from '../adapters/exec.mjs';
import { raise } from './questions.mjs';
import { NO_CHANGE, MERGE_LATER } from '../adapters/github.mjs';

// A build whose branch held no new commits opened no pull request: the PR steps pass through.
const noPr = outputs => Object.values(outputs).includes(NO_CHANGE);

export function builtins(adapters) {
  // One install may span many repositories: the ticket's repo picks its GitHub adapter.
  const hub = ticket => adapters.githubFor?.(ticket) ?? adapters.github;
  const code = {
    'shell': async ({ step, ticket }) => (await exec('sh', ['-c', step.command ?? 'true'], { env: { OF_TICKET: ticket.id } })).trim(),
    'question.ask': ({ db, ticket, step }) => raise(db, ticket.id, { text: step.text ?? `Is ${ticket.id} ready to go on?`, choices: step.choices, suggestion: step.suggestion }, adapters),
    // The repository's own check before a push (its command in the step), run in the run's worktree.
    // A failure goes back to the agent through the step's onFail, with the failure lines first.
    'repo.check': async ({ run, ticket, step }) => {
      const cwd = step.cwd ?? (await adapters.agent?.dir?.({ run, ticket }));
      return (await exec('sh', ['-c', step.command ?? 'true'], { cwd: cwd ?? undefined, env: { OF_TICKET: ticket.id } })).trim().slice(-2000);
    },
    'tracker.comment': async ({ ticket, outputs }) => adapters.tracker?.comment?.(ticket.id, report(outputs)),
    'github.push': async ({ ticket, outputs, step }) => hub(ticket).push({ branch: branchOf(ticket, outputs, step), cwd: step.cwd }),
    'github.pr.open': async ({ ticket, outputs, step }) => hub(ticket).openPr({ branch: branchOf(ticket, outputs, step), title: step.title ?? ticket.title ?? ticket.id, body: step.body ?? `Closes ${ticket.id}\n\nBuilt by Outcome Factory.` /* the closing word lets the tracker close it on merge */, base: step.base }),
    'github.pr.arm': async ({ ticket, outputs }) => (noPr(outputs) ? null : hub(ticket).armMerge(prNumber(outputs))),
    'github.pr.merge': async ({ ticket, outputs, step }) => hub(ticket).merge(prNumber(outputs), { auto: !!step.auto }),
    'github.pr.conflicts': async ({ ticket, outputs }) => ({ conflicting: await hub(ticket).conflicts(prNumber(outputs)) }),
    'github.release': async ({ ticket, step }) => hub(ticket).release({ tag: step.tag, title: step.title, notes: step.notes, target: step.target }),
  };
  const waits = {
    'question.answered': ({ db, ticket }) => {
      const q = db.entries(ticket.id, 'question').at(-1);
      return !q || db.entries(ticket.id, 'answer').some(a => a.round === q.round);
    },
    // Met when every check passes; waits while any run; fails the job on a failed check or a conflict.
    'github.checks.green': patient(async ({ ticket, outputs, step }) => {
      if (noPr(outputs)) return true;
      const n = prNumber(outputs);
      if (await hub(ticket).conflicts(n)) throw Object.assign(new Error(`merge conflict on pull request ${n}`), { conflict: true });
      const { state, failing } = await hub(ticket).checks(n);
      if (state === 'fail') throw new Error(`checks failed: ${failing.join(', ')}`);
      return state === 'pass' || (state === 'none' && !!step.allowNone);
    }),
    'github.pr.merged': patient(async ({ ticket, outputs }) => {
      if (noPr(outputs)) return true;
      const n = prNumber(outputs);
      const { state, mergeable, mergeStateStatus } = await hub(ticket).pr(n);
      if (state === 'MERGED') return true;
      if (state === 'CLOSED') throw new Error(`pull request ${n} closed without merging`);
      if (mergeable === 'CONFLICTING' || await hub(ticket).conflicts?.(n)) throw Object.assign(new Error(`merge conflict on pull request ${n}`), { conflict: true });
      // Failed checks never merge: once every check has finished, the run goes back to fix them (onConflict).
      const checks = await hub(ticket).checks?.(n);
      if (checks?.failing?.length && !checks.pending?.length)
        throw Object.assign(new Error(`checks failed on pull request ${n}: ${checks.failing.join(', ')}`), { checksFailed: true });
      // A repository that wants branches up to date never merges one that is behind main: bring it up to date.
      if (mergeStateStatus === 'BEHIND') { await hub(ticket).updateBranch?.(n); return false; }
      // Armed by hand (the repo has no auto-merge): merge once the checks pass; armMerge waits again while they run.
      if (Object.values(outputs).includes(MERGE_LATER)) await hub(ticket).armMerge(n);
      return false;
    }),
  };
  return { code, waits };
}

// A rate-limited wait check is simply not met yet.
const patient = check => async ctx => {
  try { return await check(ctx); }
  catch (e) { if (e.rateLimited) return false; throw e; }
};

function branchOf(ticket, outputs, step) {
  if (step.branch) return step.branch;
  if (typeof outputs.branch === 'string') return outputs.branch;
  for (const v of Object.values(outputs)) if (v && typeof v.branch === 'string') return v.branch;
  return `of/${ticket.id}`;
}

function prNumber(outputs) {
  for (const v of Object.values(outputs)) {
    const m = typeof v === 'string' && v.match(/\/pull\/(\d+)/);
    if (m) return Number(m[1]);
  }
  throw new Error('no pull request in earlier outputs');
}

// The closing comment: what the agent says it did, and the pull request, in two plain lines.
function report(outputs) {
  const vals = Object.values(outputs);
  const result = vals.find(v => v && typeof v.result === 'string')?.result;
  const pr = vals.find(v => typeof v === 'string' && /\/pull\/\d+/.test(v));
  return [`Done: ${result ?? 'the runbook finished'}`, pr === undefined ? (vals.includes(NO_CHANGE) ? 'No pull request: main already held the work.' : null) : `Pull request: ${pr}`].filter(Boolean).join('\n');
}
