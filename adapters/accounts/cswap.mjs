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
