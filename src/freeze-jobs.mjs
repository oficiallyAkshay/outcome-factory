// The jobs the engine's main thread is running, by name, so a recorded freeze (src/freeze-recorder.mjs) says which job was running
// when it began. A leaf: it imports nothing. A job counts from its start to the end of its promise; two jobs that overlap are both named.
const active = new Map(); // name -> how many runs of it are open
const listeners = new Set();
const tell = (name, on) => { for (const l of listeners) { try { l(name, on); } catch {} } };

export const runningJobs = () => [...active.keys()];
export const onJobChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };

// Runs `fn` as the job `name`. Returns its promise; a throw from `fn` goes on to the caller after the job is closed.
export function trackJob(name, fn) {
  active.set(name, (active.get(name) ?? 0) + 1); tell(name, true);
  const close = () => { const n = (active.get(name) ?? 1) - 1; if (n > 0) active.set(name, n); else active.delete(name); tell(name, false); };
  let r;
  try { r = fn(); } catch (e) { close(); throw e; }
  return Promise.resolve(r).finally(close);
}
