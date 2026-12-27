// One owner for everything a running engine keeps alive: timers, the config watch and event listeners.
// close() stops them all at once; a callback that is already queued does nothing after it.
export function scheduler() {
  const undo = [];
  let closed = false;
  const live = fn => (...a) => (closed ? undefined : fn(...a));
  return {
    get closed() { return closed; },
    get pending() { return undo.length; },
    interval(fn, ms) { const t = setInterval(live(fn), ms); undo.push(() => clearInterval(t)); return t; },
    timeout(fn, ms) {
      const stop = () => clearTimeout(t);
      const t = setTimeout(() => { const i = undo.indexOf(stop); if (i >= 0) undo.splice(i, 1); live(fn)(); }, ms); // a fired timer keeps no undo entry
      undo.push(stop);
      return t;
    },
    listen(emitter, name, fn) { const h = live(fn); emitter.on(name, h); undo.push(() => emitter.off(name, h)); },
    own(handle) { undo.push(() => handle.close()); return handle; },
    close() {
      closed = true;
      while (undo.length) { try { undo.pop()(); } catch { /* one failing stop must not keep the rest running */ } }
    },
  };
}

// A flag that is not a positive number is an error, never a 1 ms timer. With neither a flag nor a config value, the
// tracker's own poll timing (its `pollSeconds`), else 30.
export function pullSeconds(flag, cfg, tracker) {
  if (flag == null) return cfg?.pullEverySeconds ?? tracker?.pollSeconds ?? 30;
  const n = Number(flag);
  if (!(String(flag).trim() !== '' && Number.isFinite(n) && n > 0 && n <= 2_000_000)) throw new Error(`--every must be a positive number of seconds, at most 2000000, not "${flag}"`);
  return n;
}
