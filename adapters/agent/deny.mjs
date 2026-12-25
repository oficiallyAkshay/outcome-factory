// The "jobs" change: the arguments that leave tool servers out of a job, by name. Denied by name only (never the strict mode, which
// drops every other server and login connector). This file and src/trial-jobs.mjs are all the trial guard hashes for `jobs`, so a
// change to the rest of the agent adapter never makes the passed trial record stale.
export function denyArgs(spec, denyServers) {
  const names = (Array.isArray(denyServers) ? denyServers : []).filter(n => typeof n === 'string' && n.trim());
  return names.length && spec.settings ? [spec.settings, JSON.stringify({ deniedMcpServers: names.map(serverName => ({ serverName })) })] : [];
}
