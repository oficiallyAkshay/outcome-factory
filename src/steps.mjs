// The built-in code steps and wait checks that runbooks name. A config may add its own module of steps.
import { exec } from '../adapters/exec.mjs';
import { raise } from './questions.mjs';
import { DEFAULT_POLICY } from './policy.mjs';
import { openQuestion } from './router.mjs';
import { NO_CHANGE, MERGE_LATER } from '../adapters/github.mjs';
import { screenChildren, fileChild } from './child.mjs';
import { branchFor } from '../adapters/agent/worktree.mjs';
import { closeOutcome, capDecision, reviewRounds, tickMet, REVIEW_ROUNDS } from './outcomes.mjs';
import { privateWords, screenDiff, screenText, cleared } from './screen.mjs';

// The run's pull request number, the one fact the open step recorded.
const pullOf = (db, run) => db.pr(run) ?? (() => { throw new Error('no pull request opened in this run'); })();

// A build whose branch held no new commits opened no pull request: the PR steps pass through.
const noPr = outputs => Object.values(outputs).includes(NO_CHANGE);

export function builtins(adapters, rules = {}) {
  // One install may span many repositories: the ticket's repo picks its GitHub adapter.
  const hub = ticket => adapters.githubFor?.(ticket) ?? adapters.github;
  // The outbound screen (src/screen.mjs) with the install's settings; the word list is read at each use, so an
  // edit of the file needs no restart and a file gone refuses.
  const screen = rules.screen ?? {};
  const words = () => privateWords(screen.wordsFile);
  const say = (db, ticket, texts) => cleared(db, ticket.id, screenText(texts, words()));
  // A step's own `timeout` (seconds) wins over the policy's step timeout.
  const timeoutOf = step => step.timeout ? step.timeout * 1000 : rules.policy?.stepTimeout;
  // The output of the work's own command is content, not a fault of the transport: its text (a test that prints
  // 'connection refused' or 'database is locked') must not read as a network or local fault. A command that exits
  // non-zero is tagged fatal, so it goes to onFail or fails the step; a timeout, an abort or a spawn fault keeps its own kind.
  const content = e => { if (typeof e?.code === 'number' && !e.timedOut && !e.aborted && !e.kind) e.kind = 'fatal'; throw e; };
  const code = {
    'shell': async ({ step, ticket }) => (await exec('sh', ['-c', step.command ?? 'true'], { env: { OF_TICKET: ticket.id }, timeout: timeoutOf(step) }).catch(content)).trim(),
    'question.ask': ({ db, ticket, step }) => raise(db, ticket.id, { text: step.text ?? `Is ${ticket.id} ready to go on?`, choices: step.choices, class: step.class, suggestion: step.suggestion, evidence: step.evidence }, adapters, rules),
    // The repository's own check before a push (its command in the step), run in the run's worktree.
    // A failure goes back to the agent through the step's onFail, with the failure lines first.
    'repo.check': async ({ run, ticket, step }) => {
      const cwd = step.cwd ?? (await adapters.agent?.dir?.({ run, ticket }));
      return (await exec('sh', ['-c', step.command ?? 'true'], { cwd: cwd ?? undefined, env: { OF_TICKET: ticket.id }, timeout: timeoutOf(step) }).catch(content)).trim().slice(-2000);
    },
    'tracker.comment': async ({ db, run, ticket, outputs, step }) => {
      const text = report(outputs);
      say(db, ticket, { comment: text });
      return adapters.tracker?.comment?.(ticket.id, text, `report:${run}${step?.id ? `:${step.id}` : ''}`);
    },
    // A push passes the screen first: the branch name, and the diff against the base.
    'github.push': async ({ db, ticket, outputs, step }) => {
      const h = hub(ticket), branch = branchOf(ticket, outputs, step, adapters.agent?.branchPrefix), at = { branch, base: step.base, cwd: step.cwd };
      const w = words(), stops = screenText({ branch }, w);
      if (h.diff) {
        let diff;
        try { diff = await h.diff(at); }
        catch (e) { throw Object.assign(new Error(`outbound screen refused: the diff cannot be read: ${e.message}`), { kind: 'refused' }); }
        stops.push(...await screenDiff(diff, { ...screen, words: w }, host => h.named(host, at)));
      }
      cleared(db, ticket.id, stops);
      return h.push({ branch, cwd: step.cwd });
    },
    'github.pr.open': async ({ db, run, ticket, outputs, step }) => {
      const pr = { branch: branchOf(ticket, outputs, step, adapters.agent?.branchPrefix), title: step.title ?? ticket.title ?? ticket.id, body: step.body ?? `Closes ${ticket.id}\n\nBuilt by Outcome Factory.` /* the closing word lets the tracker close it on merge */, base: step.base };
      say(db, ticket, { branch: pr.branch, title: pr.title, body: pr.body });
      const url = await hub(ticket).openPr(pr);
      db.setPr(run, prNumber({ url })); // the run's one pull request fact: later steps and the controller read it, never an output
      return url;
    },
    'github.pr.arm': async ({ db, run, ticket, outputs }) => (noPr(outputs) ? null : hub(ticket).armMerge(pullOf(db, run))),
    'github.pr.merge': async ({ db, run, ticket, step }) => hub(ticket).merge(pullOf(db, run), { auto: !!step.auto }),
    // The outcome review. children: what the review reads. apply: act on its verdict (met, more or ask).
    // Each child carries its kind: work, or gate (a closing ticket or round review that closes with the outcome), and
    // its alarms (engine faults) when it has any; the outcome's own alarms come last, as an item of kind outcome.
    'outcome.children': ({ db, ticket }) => {
      const alarmed = t => { const a = db.alarms(t.id); return a.length ? { ...t, alarms: a } : t; };
      const own = db.alarms(ticket.id);
      return [...db.tickets('parent=?', ticket.id).map(t => alarmed({ id: t.id, title: t.title, stage: t.stage, kind: t.kind, blockers: t.blockers })),
        ...(own.length ? [{ id: ticket.id, kind: 'outcome', alarms: own }] : [])];
    },
    // with.rounds: the review rounds that may write work before the outcome asks its owner (default 3).
    'outcome.apply': ({ db, run, ticket, outputs, step }) => applyReview(db, run, ticket, outputs, adapters, rules, { rounds: step.rounds ?? rules.policy?.reviewRounds ?? REVIEW_ROUNDS }),
    'github.release': async ({ ticket, step }) => hub(ticket).release({ tag: step.tag, title: step.title, notes: step.notes, target: step.target }),
  };
  const waits = {
    'question.answered': ({ db, ticket }) => openQuestion(db, ticket.id) === null,
    // Met when every check passes; waits while any run; fails the job on a failed check or a conflict.
    'github.checks.green': wakesOn(['check.finished'], patient(async ({ db, run, ticket, outputs, step }) => {
      if (noPr(outputs)) return true;
      const n = pullOf(db, run);
      if (await hub(ticket).conflicts(n)) throw Object.assign(new Error(`merge conflict on pull request ${n}`), { conflict: true, kind: 'conflict' });
      const { state, failing } = await hub(ticket).checks(n);
      if (['pass', 'fail'].includes(state)) await noteCi(db, run, ticket, hub(ticket), n);
      if (state === 'fail') throw Object.assign(new Error(`checks failed: ${failing.join(', ')}`), { kind: 'checks-failed' });
      return state === 'pass' || (state === 'none' && !!step.allowNone);
    })),
    // A merge is armed once the checks pass, so a finished check wakes the merge wait too.
    'github.pr.merged': wakesOn(['pr.merged', 'check.finished'], patient(async ({ db, run, ticket, outputs }) => {
      if (noPr(outputs)) return true;
      const n = pullOf(db, run);
      const { state, conflicting, behind, checks, branch, head } = await hub(ticket).pr(n);
      if (state === 'merged') { if (branch) await hub(ticket).deleteBranch?.(branch); return true; }
      if (state === 'closed') throw Object.assign(new Error(`pull request ${n} closed without merging`), { kind: 'fatal' });
      if (conflicting) throw Object.assign(new Error(`merge conflict on pull request ${n}`), { conflict: true, kind: 'conflict' });
      // Failed checks never merge: once every check has finished, the run goes back to fix them (onConflict).
      // The adapter's check read names a billing refusal in the failed checks' annotations (a billing error).
      // A cancelled check (a lost runner, a newer push) runs again once per run before it counts as failed.
      const again = checks.cancelled.filter(url => db.addEntry({ ticket: ticket.id, kind: 'finding', body: { rerun: url }, key: `rerun:${run}:${url}` }));
      for (const url of again) await hub(ticket).rerun(url);
      if (again.length) return false;
      if (checks.failing.length && !checks.pending.length) {
        await hub(ticket).checks(n); // not discarded: the adapter's check read throws a billing error when the failure is a billing refusal
        throw Object.assign(new Error(`checks failed on pull request ${n}: ${checks.failing.join(', ')}`), { checksFailed: true, kind: 'checks-failed', pr: n, head });
      }
      // A repository that wants branches up to date never merges one that is behind main: bring it up to date.
      // One that falls behind again and again (other pull requests merge first, each update starts the checks again) is
      // updated at most limits.transientTries times in a run: the policy count of short faults a step waits out.
      if (behind) {
        const done = db.keyed(`behind:${run}:`).length;
        if (done >= (rules.policy?.transientTries ?? DEFAULT_POLICY.transientTries)) throw Object.assign(new Error(`pull request ${n} fell behind its base ${done} times: it is not updated again`), { kind: 'fatal' });
        db.addEntry({ ticket: ticket.id, kind: 'finding', body: { updated: n }, key: `behind:${run}:${done + 1}` });
        await hub(ticket).updateBranch?.(n);
        return false;
      }
      // Armed by hand (the repo has no auto-merge): merge once the checks pass; armMerge waits again while they run.
      if (Object.values(outputs).includes(MERGE_LATER)) await hub(ticket).armMerge(n);
      return false;
    })),
  };
  return { code, waits };
}

// met: the outcome closes, with its gates, and the blocks it holds on other tickets are released. ask: the question
// goes on the outcome. more: each ticket is made once per run (a retry reuses what it made), under the outcome, with
// its blockers ("#2" is the second new ticket). At the round cap the outcome asks its owner instead of writing more.
async function applyReview(db, run, ticket, outputs, adapters, rules, { rounds = REVIEW_ROUNDS } = {}) {
  const r = Object.values(outputs).find(v => v && typeof v === 'object' && v.verdict) ?? {};
  // The verdict on each Done-when line, in one transaction: met is refused, and no line written, while one is not met.
  db.tx(() => {
    const open = (r.lines?.length ? db.judgeLines(ticket.id, run, r.lines) : db.lines(ticket.id)).filter(l => l.state !== 'met').map(l => l.line);
    if (r.verdict === 'met' && open.length) throw new Error(`the review said met, but ${open.length > 1 ? 'lines' : 'line'} ${open.join(', ')} ${open.length > 1 ? 'are' : 'is'} not met`);
  });
  await tickMet(db, ticket, adapters);
  if (r.verdict === 'met') {
    const { gates, released } = await closeOutcome(db, ticket, adapters);
    return { verdict: 'met', closed: gates, released };
  }
  if (r.verdict === 'ask') {
    const q = r.question ?? {};
    await raise(db, ticket.id, { text: q.text ?? r.result, choices: q.choices ?? [], class: q.class, suggestion: q.suggestion ?? null, evidence: q.evidence ?? null }, adapters, rules);
    return { verdict: 'ask', keepOpen: true };
  }
  if (r.verdict !== 'more') throw new Error('the review gave no verdict: met, more or ask');
  if (!r.tickets?.length) throw new Error('the review wants more work but wrote no ticket');
  const made = db.entries(ticket.id, 'made').some(e => e.key.startsWith(`made:${run}:`));
  if (!made && capDecision(db, ticket.id) === 'Stop') return { verdict: 'stopped' }; // the owner refused more rounds: write no ticket, and end the run done so the outcome does not start the review again
  if (!made && reviewRounds(db, ticket.id, run) >= rounds) {
    const next = r.tickets.map(t => t.title).filter(Boolean).slice(0, 5).join('; ');
    await raise(db, ticket.id, { text: `This outcome has had ${rounds} review rounds and is not met yet. The review wants more work: ${next}. Go on with more rounds, or stop?`,
      choices: ['Go on', 'Stop'], suggestion: 'Go on', evidence: [`${rounds} review rounds`, `work it wants next: ${next}`], cap: true }, adapters, rules);
    return { verdict: 'ask', capped: rounds, keepOpen: true };
  }
  screenChildren(db, rules.screen, ticket.id, r.tickets);
  const ids = [];
  for (const [i, t] of r.tickets.entries()) {
    const blockers = (t.blockedBy ?? []).map(b => (/^#\d+$/.test(b) ? ids[Number(b.slice(1)) - 1] : b)).filter(Boolean);
    ids.push(await fileChild(db, adapters, ticket.id, { title: t.title, body: t.body ?? null, blockers, job: t.job ?? adapters.tracker?.defaultJob ?? 'build', ...(t.kind ? { kind: t.kind } : {}), key: `made:${run}:${i}` }));
  }
  return { verdict: 'more', made: ids, keepOpen: true };
}

// Once a pull request's checks finish, the run record adds the CI minutes and spend of its head, once per head.
// A failed read never fails the wait.
async function noteCi(db, run, ticket, hub, n) {
  if (!db || !run || !hub.ciUsage) return;
  try {
    const { head, minutes, cost } = await hub.ciUsage(n);
    if (db.addEntry({ ticket: ticket.id, kind: 'ci', key: `ci:${run}:${head}`, body: { run, pr: n, head, minutes, cost } }))
      db.noteRun(run, { ciMinutes: minutes, ciCost: cost });
  } catch {}
}

// The event types (webhook events on the ticket) that make a wait check worth running again.
const wakesOn = (wake, check) => Object.assign(check, { wake });

// A rate-limited wait check is simply not met yet. Any other short fault goes to the runner with its kind
// (transient), and the runner makes the step wait and try again with a backoff.
const patient = check => async ctx => {
  try { return await check(ctx); }
  catch (e) { if (e.rateLimited) return false; throw e; }
};

// With no branch named, the ticket's own branch: the agent adapter's prefix, as its worktrees and the stray sweep use.
function branchOf(ticket, outputs, step, prefix) {
  if (step.branch) return step.branch;
  if (typeof outputs.branch === 'string') return outputs.branch;
  for (const v of Object.values(outputs)) if (v && typeof v.branch === 'string') return v.branch;
  return branchFor(ticket.id, prefix);
}

// The pull request number comes only from an output that IS a pull request URL: a string that is exactly the URL
// (what github.pr.open returns), or an object whose url field is exactly one. Free text (an agent's result that
// mentions another pull request) is never scanned.
const PR_URL = /^\s*https?:\/\/[^\s]+\/pull\/(\d+)\/?\s*$/;
export function prNumber(outputs) {
  for (const v of Object.values(outputs)) {
    const s = typeof v === 'string' ? v : (v && typeof v.url === 'string' ? v.url : null);
    const m = s !== null && s.match(PR_URL);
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
