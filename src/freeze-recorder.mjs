// The freeze recorder: always on, in a thread that does not freeze with the engine (src/freeze-worker.mjs). For each block of the main
// thread over `thresholdMs` it stores the start, the true length, the stack and the jobs that were running (src/freeze-jobs.mjs) as one
// line of <database folder>/freeze-log.jsonl, and `byMinute` groups the blocks by the minute of the hour, so a job that runs once an hour
// shows as one minute. Found by hand with a profiler on 2026-12-30: an hourly look froze the engine for 8 to 15 seconds each hour.
import { Worker } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { onJobChange, runningJobs } from './freeze-jobs.mjs';

export const THRESHOLD_MS = 1000, BEAT_MS = 100, POLL_MS = 100, KEEP_BYTES = 1_000_000;
export const freezeFile = db => join(dirname(db), 'freeze-log.jsonl');

export function readFreezes(file) {
  try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; }
}

// The blocks grouped by the minute of the hour: how many, the longest, the total, the jobs named and the top frame of the stacks.
export function byMinute(list) {
  const m = new Map();
  for (const r of list) {
    const g = m.get(r.minute) ?? m.set(r.minute, { minute: r.minute, count: 0, totalMs: 0, maxMs: 0, jobs: {}, frames: {} }).get(r.minute);
    g.count++; g.totalMs += r.length; g.maxMs = Math.max(g.maxMs, r.length);
    for (const j of r.jobs ?? []) g.jobs[j] = (g.jobs[j] ?? 0) + 1;
    const top = r.stack?.[0]; if (top) g.frames[top] = (g.frames[top] ?? 0) + 1;
  }
  return [...m.values()].sort((a, b) => a.minute - b.minute);
}

// Starts the recorder. `onFreeze` is told of each block once the main thread is back. Returns { stop }.
export function startFreezeRecorder({ file, thresholdMs = THRESHOLD_MS, beatMs = BEAT_MS, pollMs = POLL_MS, onFreeze = () => {} } = {}) {
  const shared = new SharedArrayBuffer(8), beat = new Float64Array(shared);
  beat[0] = Date.now();
  const worker = new Worker(new URL('./freeze-worker.mjs', import.meta.url), { workerData: { shared, file, thresholdMs, beatMs, pollMs, keepBytes: KEEP_BYTES } });
  worker.unref();
  worker.on('message', m => { if (m?.freeze) onFreeze(m.freeze); });
  worker.on('error', () => {}); // the recorder never stops the engine
  for (const j of runningJobs()) worker.postMessage({ job: j, on: true });
  const off = onJobChange((job, on) => worker.postMessage({ job, on }));
  const timer = setInterval(() => { beat[0] = Date.now(); }, beatMs); timer.unref();
  return { stop: () => { clearInterval(timer); off(); return worker.terminate(); } };
}
