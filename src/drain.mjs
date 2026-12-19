// The periodic chains (update check, learning pass, stray sweep) run outside the tick. Track each call, so a stop or a restart
// can wait for them (bounded) before the database closes under them.
export function tracker() {
  const open = new Map(); // promise -> name
  return {
    track: (name, fn) => async (...a) => { const p = Promise.resolve().then(() => fn(...a)); open.set(p, name); try { return await p; } finally { open.delete(p); } },
    // Wait until the tracked work ends, or `ms` passes (OF_DRAIN_MS sets the bound, for tests); `except` names work that must not be waited for (the caller runs inside it).
    async drain({ ms = Number(process.env.OF_DRAIN_MS) || 10_000, except = [] } = {}) {
      const wait = [...open].filter(([, n]) => !except.includes(n)).map(([p]) => p.catch(() => {}));
      if (!wait.length) return true;
      let t; const cut = new Promise(ok => { t = setTimeout(() => ok(false), ms); });
      try { return await Promise.race([Promise.all(wait).then(() => true), cut]); } finally { clearTimeout(t); }
    },
  };
}
