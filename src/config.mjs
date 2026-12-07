// Load an install's config: settings, lanes, and the runbook slots (runbooks/*.json from the config repository).
// The engine ships no runbooks of its own.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { assertValid } from './schema.mjs';

export function loadConfig(file) {
  const path = resolve(file);
  const base = dirname(path);
  const cfg = JSON.parse(readFileSync(path, 'utf8'));
  for (const l of cfg.lanes ?? []) assertValid('lane', l);
  const runbooks = {};
  const dir = join(base, cfg.runbooks ?? 'runbooks');
  if (existsSync(dir)) for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const rb = assertValid('runbook', JSON.parse(readFileSync(join(dir, f), 'utf8')));
    runbooks[rb.id] = rb;
  }
  const workflows = {};
  const wdir = join(base, cfg.workflows ?? 'workflows');
  if (existsSync(wdir)) for (const f of readdirSync(wdir).filter(f => f.endsWith('.json'))) {
    const wf = assertValid('workflow', JSON.parse(readFileSync(join(wdir, f), 'utf8')));
    workflows[wf.id] = wf;
    // A workflow is a runbook made of other runbooks, so the runner treats it as one.
    runbooks[wf.id] ??= { id: wf.id, steps: wf.runbooks.map((r, i) => ({ id: `${i + 1}-${r}`, kind: 'workflow', workflow: r })) };
  }
  return { base, db: join(base, cfg.db ?? 'state/work.db'), slots: cfg.slots ?? 2, lanes: cfg.lanes ?? [], port: cfg.port ?? 7420, web: cfg.web ? resolve(base, cfg.web) : null, paused: cfg.paused === true, adapters: cfg.adapters ?? {}, runbooks, workflows, raw: cfg };
}
