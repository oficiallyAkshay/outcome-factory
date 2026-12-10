// claude-swap (cswap), when this machine already has it with two or more logins: the pool reads each login's real
// usage from `cswap list --json` and runs the agent as that login with `cswap run <n> --`. Without it: null.
import { exec } from '../exec.mjs';

export async function cswapAccounts({ run = exec } = {}) {
  let list;
  try { list = JSON.parse(await run('cswap', ['list', '--json'], { timeout: 30_000 })).accounts; }
  catch { return null; } // not installed, or it could not read its logins: the CLI's own login is used
  const accounts = (Array.isArray(list) ? list : []).filter(a => a.usageStatus === 'ok').map(a => ({
    name: `cswap-${a.number}`, kind: 'subscription', limit: 100, unit: 'pct',
    usedNow: Math.max(0, ...[a.usage?.fiveHour?.pct, a.usage?.sevenDay?.pct].filter(Number.isFinite)),
    wrap: ['cswap', 'run', String(a.number), '--'],
  }));
  return accounts.length > 1 ? accounts : null;
}

// The weekly units left over the logins of `cswap list --json`, for the machine meters: one login is 100 units, one unit is
// 1% of its 7-day limit. A login that needs a new sign-in or is switched off leaves the total; one whose usage was not read
// stays in the total as "unread"; a window whose reset time has passed counts as unused. Only numbers leave here: a login is
// named by its cswap number, never by its address or organisation.
export function cswapUnits(list, now = Date.now()) {
  const out = { total: 0, left: 0, used: 0, unread: 0, accounts: [], out: [] };
  for (const [i, a] of list.accounts.entries()) {
    const label = String(Number.isInteger(a?.number) ? a.number : i + 1);
    const status = String(a?.usageStatus ?? '');
    if (a?.enabled === false) { out.out.push({ label, why: 'switched off' }); continue; }
    if (/login/i.test(status)) { out.out.push({ label, why: 'needs a login' }); continue; }
    out.total += 100;
    const week = a?.usage?.sevenDay;
    if (status !== 'ok' || !Number.isFinite(week?.pct)) { out.unread += 100; out.accounts.push({ label, left: null, resetsAt: null }); continue; }
    const at = Date.parse(week.resetsAt ?? '');
    const used = at <= now ? 0 : Math.min(100, Math.max(0, week.pct));
    out.used += used;
    out.left += 100 - used;
    out.accounts.push({ label, left: 100 - used, resetsAt: at > now ? at : null });
  }
  return out;
}
