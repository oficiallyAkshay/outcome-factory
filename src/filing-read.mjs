// What the ticket door (src/filing-door.mjs) asks of the new proofs of a plan a session files, so a proof that cannot work is known at
// filing and not days later. A review's plan, a build's plan and a stored proof are never judged here.
//   - proofRules: from the plan alone (a window measured in time, a list with no named rows).
//   - readProofs: each proof code can read is read once by the engine's own reader, all together, within one limit. Nothing is stored.
import { meets, valueOf } from './proof-typed.mjs';
import { SOURCE_PENDING } from './option-refused.mjs';
import { isShortFault } from './error-kind.mjs';
import { scrub } from './step-run.mjs';
import { sleep } from './time.mjs';

export const FILING_READ_MS = 60_000;

// The proofs of the plan that no line holds yet: all of a first send, none of a plan sent again after it was filed. p: the shaped plan.
export function newProofs(db, key, p) {
  if (!Array.isArray(p.proofs)) return [];
  const filed = db.kv(`filing:${key}:outcome`), held = filed ? db.lines(filed) : [], base = p.into ? p.base ?? 0 : 0;
  return p.proofs.filter(x => x?.proof?.source && !held.find(l => l.line === x.line + base)?.proof)
    .map(x => ({ line: x.line + base, title: String(p.lines[x.line - 1] ?? '').split('\n')[0], proof: x.proof }));
}
const at = x => `line ${x.line}${x.title ? ` ("${x.title.slice(0, 60)}")` : ''}`;

export function proofRules(proofs) {
  const faults = [], notes = [];
  for (const x of proofs) {
    const { window, watchOnly, target, source, items } = x.proof;
    if (window && watchOnly !== true) faults.push(`${at(x)}: its proof has a window measured in time, which holds the line after the work is done: use one number against a limit, or a number that climbs and falls to 0 at a fault, and give "window": null`);
    if (source.type === 'command' && target !== 'yes' && String(source.select ?? '').startsWith('field:') && !items)
      notes.push(`${at(x)}: its command prints JSON and its proof names no rows: give "items" so the panel shows which ones failed`);
  }
  return { faults, notes };
}

// A read that failed for a reason that is not the plan's: a time limit, the network, a rate limit or a server error, a machine that is
// not this one (or whose checkout is not current), or a source this engine has no reader for.
const MACHINE = new Set(['other-machine', 'checkout-dirty', 'checkout-behind']);
const NOT_PLAN = /timed out|TimeoutError|operation was aborted|the page answered (429|5\d\d)|this engine has no (board )?reader/i;
const notThePlans = (c, reason) => MACHINE.has(c.code) || NOT_PLAN.test(reason) || isShortFault({ message: reason });
// The reader's words with keys and tokens removed, on one line, without its own lead words.
const clean = reason => scrub(String(reason ?? '').replace(/^the source could not be read: /, ''), [], 0).replace(/\s+/g, ' ').trim().slice(0, 300);
const sentence = reason => clean(String(reason).split('\n').find(l => SOURCE_PENDING.test(l))?.replace(/^.*exited \d+: /, '') ?? reason);
const HOW = 'Correct the source, or, when a ticket still has to build it, make the command end with an error that says "only <n> of <m> <things> have <run> yet"';

// proofs: newProofs. read(p, { limit }): the engine's code read of one proof, { value } or { unread, reason, code? }.
export async function readProofs(proofs, read, { limit = FILING_READ_MS } = {}) {
  const faults = [], notes = [], coded = proofs.filter(x => x.proof.source.type !== 'judged-text');
  const timer = sleep(limit), late = timer.then(() => ({ unread: true, reason: `the read timed out after ${Math.round(limit / 1000)} s` }));
  const got = await Promise.all(coded.map(x => Promise.race([late,
    Promise.resolve().then(() => read({ source: x.proof.source, readOn: x.proof.readOn, target: x.proof.target, items: x.proof.items }, { limit }))
      .catch(e => ({ unread: true, reason: String(e?.message ?? e) }))])));
  timer.stop();
  got.forEach((c, i) => {
    const x = coded[i];
    if (!c.unread) {
      if (!x.proof.window && meets(x.proof.target, valueOf(x.proof.target, c.value))) notes.push(`${at(x)}: its proof reads ${c.value} and meets the target, so the line reads met on the day it is filed: check that it can fail`);
      return;
    }
    const reason = String(c.reason ?? c.unread);
    if (c.code === 'source-pending' || SOURCE_PENDING.test(reason)) notes.push(`${at(x)}: its proof is still waiting: ${sentence(reason)}`);
    else if (notThePlans(c, reason)) notes.push(`${at(x)}: not read at filing: ${clean(reason)}`);
    else faults.push(`${at(x)}: its proof could not be read at filing: ${clean(reason)}. ${HOW}`);
  });
  return { faults, notes, read: coded.length };
}
