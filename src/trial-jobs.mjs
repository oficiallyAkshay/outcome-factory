// The trial of the "jobs" change: lighter jobs start without the tool servers the board names. One real job of each kind runs with
// those servers left out. Each run's memory is recorded before and after. The trial record names each job kind that ran and each tool
// server that answered; it passes only when every job did its work, none started a left-out server, and some server answered. Then
// the guard may switch the change on. `run(kind, { denyServers })` starts one real job and returns { ok, servers: [{ name, status }],
// missingTool }; `memory()` reads the bytes the engine's processes hold now ({ total, agents }).
import { READERS } from './trial.mjs';

export async function runJobsTrial({ guard, kinds, denyServers = [], run, memory, now = Date.now, switchOn = true }) {
  const list = [...new Set(kinds ?? [])];
  const jobs = [], answered = new Set();
  let mismatches = 0, leftOutServers = 0, missingToolFailures = 0;
  for (const kind of list) {
    const before = memory();
    let r;
    try { r = await run(kind, { denyServers }); } catch (e) { r = { ok: false, error: String(e?.message ?? e), servers: [] }; }
    const after = memory();
    const servers = (r.servers ?? []).filter(s => s?.status === 'connected').map(s => s.name);
    const leaked = servers.filter(n => denyServers.includes(n));
    servers.filter(n => !denyServers.includes(n)).forEach(n => answered.add(n));
    if (!r.ok) mismatches++;
    if (leaked.length) { mismatches++; leftOutServers++; }
    if (r.missingTool) { mismatches++; missingToolFailures++; }
    jobs.push({ kind, ok: !!r.ok, answered: servers, memory: { before, after }, at: now() });
  }
  if (list.length && !answered.size) mismatches++; // no tool server answered: the lighter job is not shown to keep its tools
  const record = guard.record('jobs', { checks: list.length, mismatches, kinds: list, denyServers, servers: [...answered].sort(), jobs });
  guard.reading('jobs', READERS.jobs({ leftOutServers, missingToolFailures }));
  let on = false;
  if (switchOn && record.result === 'passed') { guard.turnOn('jobs'); on = true; }
  return { record, on };
}
