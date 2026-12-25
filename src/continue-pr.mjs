// A run that finishes work on a pull request that is already open updates that one: it takes no turn for a new one (src/steps.mjs,
// github.pr.open). The open pull request it continues is the one on the run's branch, or the one the ticket's text says to continue.
// It may also be on another branch: the one the ticket says to continue, or an open one whose head is the commit of the run's work.
// The run's new commits then go to that branch (src/steps.mjs). A pull request that is only mentioned is never taken over, and with
// two candidates or a fork the engine may not push to the run keeps the path of a new pull request, with the reason for the card.
const SAYS = /\bcontinu\w*\b[^.\n]{0,80}?\b(?:pull request|PR|pull)\s*(?:#|number\s*)?(\d+)/gi;

export const continuedNumbers = text => [...new Set([...String(text ?? '').matchAll(SAYS)].map(m => Number(m[1])))];

// -> { pr: { number, url }, to?: its branch when it is not the run's } | { merged: number } | { why } | {}
export async function continuedPr(hub, ticket, branch, cwd) {
  const open = new Map();
  let merged = null;
  const own = await hub.findPr?.(branch);
  if (own) open.set(own.number, { number: own.number, url: own.url, branch });
  for (const n of continuedNumbers(ticket?.body)) {
    if (open.has(n)) continue;
    const p = await hub.pullHead?.(n);
    if (!p) continue;
    if (p.state === 'open') open.set(n, p);
    else if (p.state === 'merged') merged = n;
  }
  const sha = await hub.localHead?.({ branch, cwd });
  if (sha) for (const p of (await hub.pullsAtCommit?.(sha)) ?? []) if (!open.has(p.number)) open.set(p.number, p);
  const list = [...open.values()];
  if (list.length > 1) return { why: `pull requests ${list.map(p => p.number).join(' and ')} are open and both could be the one to continue, so a new one is opened` };
  const [p] = list;
  if (!p) return merged ? { merged } : {};
  if (p.fork) return { why: `pull request ${p.number} is from a fork the engine may not push to, so a new one is opened` };
  return { pr: { number: p.number, url: p.url }, ...(p.branch !== branch && { to: p.branch }) };
}
