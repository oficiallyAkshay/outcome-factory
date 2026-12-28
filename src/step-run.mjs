// The one step runner: a list of steps run in order, each one kept, the run stopped at the first that fails, and a later run that goes
// on from that step. The commands of a question (src/command-run.mjs) and the npm setup (src/npm-run.mjs) both use it, so there is one
// way to start a run, to refuse a second one, to stop it, to hold a failure and to clean what a step prints.
//
// What a run holds is the caller's: each caller keeps its own records and gives these functions the way to write them.
import { mask } from './secrets.mjs';
import { cleanText } from '../cell/receiver/command.mjs';

// A step failed: `step` is its id and the message is the reason the owner reads.
export class Fail extends Error { constructor(step, reason) { super(reason); this.step = step; } }

// ---- one run for a key at a time (a question, a package). This process holds the runs that go on now.
const active = new Map(); // key -> { abort, signal }
export const isActive = key => active.has(key);
// The run is started: { signal } to give its steps, or null when one runs for the key already.
export function begin(key) {
  if (active.has(key)) return null;
  const ctl = new AbortController();
  active.set(key, { abort: reason => ctl.abort(reason), signal: ctl.signal });
  return { signal: ctl.signal };
}
export const end = key => { active.delete(key); };
// Stop: the signal reaches the step now running. false when none runs for the key.
export function stop(key) { const a = active.get(key); if (!a) return false; a.abort(); return true; }
export const activeKeys = () => [...active.keys()];

// ---- no secret in any text. The engine's own check: every value it read from the vault (mask), then the shapes of a credential, then a
// word such as token or password with its value. `extra`: values this run knows (a path of its sign-in file). `max`: cut to that many characters.
export function scrub(text, extra = [], max = 500) {
  const s = cleanText(mask(String(text ?? '')), extra);
  return max ? s.slice(0, max) : s;
}

// ---- the list
// steps: [{ id, run(): Promise<{ failed?: reason, ...kept } | void> }]. isDone(id): the step is done and is skipped.
// hooks: before(step) throws a Fail to stop the run at that step (the card changed); begin(step); finish(step, kept); fail(step, reason).
// Gives { ok: true } or { failed: { step, reason } }. A step that throws is a failure with its message; a Fail names its own step.
export async function runSteps({ steps, isDone = () => false, before = async () => {}, begin: started = () => {}, finish = () => {}, fail = () => {}, signal, stopText = 'the owner stopped the run' }) {
  for (const step of steps) {
    if (isDone(step.id)) continue;
    try {
      if (signal?.aborted) throw new Fail('stopped', stopText);
      await before(step);
      started(step);
      const kept = (await step.run()) ?? {};
      if (kept.failed) throw new Fail(step.id, kept.failed);
      finish(step, kept);
    } catch (e) {
      const failed = { step: e instanceof Fail ? e.step : step.id, reason: e instanceof Fail ? e.message : scrub(e?.message ?? e) };
      fail(step, failed.reason, e);
      return { failed };
    }
  }
  return { ok: true };
}
