// The trials an engine start owes (jobs, watcher, changes, sleep) ran all at once in its first seconds, beside the first pass: about half a
// core for the first minute. They now run one after another, the first after a pause, each after a short rest, so no two of them and
// the first pass share the same seconds. A task that throws leaves the rest running; `close` stops the queue before its next task.
import { setTimeout as sleep } from 'node:timers/promises';

export const FIRST_MS = 20_000; // the pause before the first trial: the first pass and the page start in this time
export const GAP_MS = 5_000; // the rest after each trial

export function startQueue(tasks, { firstMs = FIRST_MS, gapMs = GAP_MS, wait = sleep } = {}) {
  let closed = false;
  const done = (async () => {
    await wait(firstMs);
    for (const task of tasks) {
      if (closed) return;
      try { await task(); } catch (e) { console.error(`start queue: ${e?.message ?? e}`); }
      if (closed) return;
      await wait(gapMs);
    }
  })();
  return { done, close: () => { closed = true; } };
}
