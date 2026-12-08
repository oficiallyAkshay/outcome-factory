// The account pool. Agent runs draw from a pool of accounts or API keys, each with its own soft usage limit.
// An account: { name, kind: 'subscription' | 'api-key', configDir or keyEnv or env, limit, unit?, windowHours? }.
//   subscription: configDir selects it (CLAUDE_CONFIG_DIR). api-key: keyEnv names the variable that holds the key
//   (passed on as ANTHROPIC_API_KEY); the key itself never sits in the config. env: any other variables to set.
//   unit: what limit counts, 'runs' (default) or a field of the proof entry's usage (tokens, cost_usd ...).
// The pool picks the account with the most headroom, records usage per run, marks an account exhausted on a
// limit error and retries on another, and adds a `capacity` event when every account is exhausted.
const KINDS = ['subscription', 'api-key'];
const LIMIT = /rate.?limit|usage limit|limit reached|quota|too many requests|\b429\b|credit balance|overloaded_error/i;

export const isLimitError = e => LIMIT.test(String(e?.message ?? e) + ' ' + String(e?.err ?? ''));

const DDL = `CREATE TABLE IF NOT EXISTS account_usage (key TEXT PRIMARY KEY, account TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS account_state (account TEXT PRIMARY KEY, exhausted_until INTEGER);`;

function check(a) {
  if (!a?.name) throw new Error('account needs a name');
  if (!KINDS.includes(a.kind)) throw new Error(`account ${a.name}: kind must be ${KINDS.join(' or ')}`);
  if (!(a.limit > 0)) throw new Error(`account ${a.name}: limit must be a number above 0`);
  return a;
}

export function accountPool({ accounts = [], db, now = db?.now ?? Date.now, environ = process.env, resetMs = 60 * 60_000 } = {}) {
  const list = accounts.map(check);
  const byName = Object.fromEntries(list.map(a => [a.name, a]));
  const raw = db?.raw;
  if (raw) raw.exec(DDL);
  // Without a work database the pool keeps its state in memory.
  const mem = { usage: new Map(), until: {} };
  let seq = 0;
  let lastCapacity = null;

  const windowMs = a => (a.windowHours ?? 24) * 3600_000;
  const used = a => {
    if (a.usedNow !== undefined) return a.usedNow; // measured by the tool that holds the login (cswap)
    const since = now() - windowMs(a);
    if (raw) return raw.prepare('SELECT COALESCE(SUM(amount),0) s FROM account_usage WHERE account=? AND at>?').get(a.name, since).s;
    let s = 0;
    for (const u of mem.usage.values()) if (u.account === a.name && u.at > since) s += u.amount;
    return s;
  };
  const until = a => (raw ? raw.prepare('SELECT exhausted_until u FROM account_state WHERE account=?').get(a.name)?.u : mem.until[a.name]) ?? 0;
  const setUntil = (a, t) => (raw
    ? raw.prepare('INSERT INTO account_state (account,exhausted_until) VALUES (?,?) ON CONFLICT(account) DO UPDATE SET exhausted_until=excluded.exhausted_until').run(a.name, t)
    : (mem.until[a.name] = t));
  const headroom = a => (a.limit - used(a)) / a.limit;
  const live = a => until(a) <= now() && headroom(a) > 0;

  function capacity(state, extra = {}) {
    if (lastCapacity === state) return;
    lastCapacity = state;
    db?.addEvent?.({ key: `capacity:${state}:${now()}:${++seq}`, source: 'accounts', type: 'capacity', payload: { state, ...extra } });
  }

  const pool = {
    accounts: list,
    status: () => list.map(a => ({ name: a.name, kind: a.kind, used: used(a), limit: a.limit, headroom: headroom(a), exhausted: !live(a) })),
    // The account with the most headroom (as a share of its limit), or null when every account is exhausted.
    pick() {
      const best = list.filter(live).sort((x, y) => headroom(y) - headroom(x) || x.name.localeCompare(y.name))[0] ?? null;
      if (!best) pool.reportExhausted();
      else if (lastCapacity === 'exhausted') capacity('ok');
      return best;
    },
    reportExhausted() {
      const next = Math.min(...list.map(a => Math.max(until(a), now() + 1)));
      capacity('exhausted', { until: Number.isFinite(next) ? next : null });
    },
    envFor(name) {
      const a = byName[name];
      const env = { ...(a.env ?? {}) };
      if (a.configDir) env.CLAUDE_CONFIG_DIR = a.configDir;
      if (a.keyEnv) env.ANTHROPIC_API_KEY = environ[a.keyEnv] ?? '';
      return env;
    },
    record(name, amount, { key } = {}) {
      const k = key ?? `${name}:${now()}:${++seq}`;
      if (raw) raw.prepare('INSERT OR IGNORE INTO account_usage (key,account,amount,at) VALUES (?,?,?,?)').run(k, name, amount, now());
      else if (!mem.usage.has(k)) mem.usage.set(k, { account: name, amount, at: now() });
    },
    exhaust(name, ms = resetMs) { setUntil(byName[name], now() + ms); },
    // How much a run used: the field of the proof entry's usage that the account counts, else one run.
    amount(a, out) {
      if ((a.unit ?? 'runs') === 'runs') return 1;
      const usage = out?.proof?.usage ?? out?.usage ?? {};
      return Number(usage[a.unit]) || 0;
    },
    // The env hook for the agent adapter: go(env) runs the agent with the account's variables.
    async env(go, { key } = {}) {
      for (;;) {
        const a = pool.pick();
        if (!a) throw new Error('capacity: every account is exhausted');
        try {
          const out = await go(pool.envFor(a.name), a);
          pool.record(a.name, pool.amount(a, out), { key: key && `${key}:${a.name}` });
          return out;
        } catch (e) {
          if (!isLimitError(e)) throw e;
          pool.exhaust(a.name);
        }
      }
    },
  };
  return pool;
}
