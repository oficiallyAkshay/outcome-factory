// Gives every failed main gate run a culprit answer (docs/reference/releases.md, `--culprits`). Run each hour by culprit-heal.yml.
//   - A failed gate run of main, in the last 7 days and older than 90 minutes, with no culprit run: dispatch one (culprit.yml, input sha and run_id).
//   - A culprit run that failed on its first attempt, with no success for that commit: run its failed jobs again, once.
//   - A culprit run that failed again: nothing more is started, and the reason (the failed jobs) is logged as a warning.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

export const DUE_MS = 90 * 60_000, WEEK_MS = 7 * 86_400_000, MAX_DISPATCH = 10;
const shaOf = (r) => String(r.display_title ?? '').split(' ').pop();

// gate: failed gate runs of main {id, head_sha, created_at}; culprit: culprit runs {id, display_title, status, conclusion, run_attempt, created_at}.
export function healPlan({ gate, culprit, now = Date.now() }) {
  const due = (r) => Date.parse(r.created_at) > now - WEEK_MS && Date.parse(r.created_at) < now - DUE_MS;
  const runsOf = (sha) => culprit.filter((r) => shaOf(r) === sha);
  const plan = { dispatch: [], rerun: [], failed: [] };
  for (const g of gate.filter(due)) {
    const runs = runsOf(g.head_sha);
    if (runs.some((r) => r.conclusion === 'success' || r.status !== 'completed')) continue; // answered, or still running
    if (!runs.length) { if (plan.dispatch.length < MAX_DISPATCH) plan.dispatch.push({ sha: g.head_sha, run_id: g.id }); continue; }
    const last = runs.reduce((a, b) => (b.run_attempt > a.run_attempt || (b.run_attempt === a.run_attempt && b.id > a.id) ? b : a));
    if (last.run_attempt < 2) plan.rerun.push({ id: last.id, sha: g.head_sha });
    else plan.failed.push({ id: last.id, sha: g.head_sha });
  }
  return plan;
}

const run = promisify(execFile);
const gh = async (...a) => (await run('gh', a, { maxBuffer: 64 << 20 })).stdout.trim();
const api = async (path, jq) => JSON.parse(await gh('api', `repos/${process.env.GITHUB_REPOSITORY}/${path}`, '--jq', jq));

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const gate = await api('actions/workflows/gate.yml/runs?branch=main&event=push&status=failure&per_page=100', '[.workflow_runs[] | {id, head_sha, created_at}]');
  const culprit = [];
  for (const status of ['success', 'failure', 'in_progress', 'queued']) {
    culprit.push(...await api(`actions/workflows/culprit.yml/runs?per_page=100&status=${status}`, '[.workflow_runs[] | {id, display_title, status, conclusion, run_attempt, created_at}]'));
  }
  const plan = healPlan({ gate, culprit });
  for (const d of plan.dispatch) {
    await gh('workflow', 'run', 'culprit.yml', '--repo', repo, '--ref', 'main', '-f', `sha=${d.sha}`, '-f', `run_id=${d.run_id}`);
    console.log(`dispatched a culprit run for ${d.sha}: its failed gate run had none`);
  }
  for (const r of plan.rerun) {
    await gh('run', 'rerun', String(r.id), '--failed', '--repo', repo);
    console.log(`ran the failed culprit run ${r.id} of ${r.sha} again`);
  }
  for (const f of plan.failed) {
    const jobs = await api(`actions/runs/${f.id}/jobs?per_page=100&filter=latest`, '[.jobs[] | select(.conclusion != "success" and .conclusion != "skipped") | .name + " " + (.conclusion // "?")]');
    console.log(`::warning title=culprit-failed::the culprit run ${f.id} of ${f.sha} failed again: ${jobs.join(', ') || 'no failed job'}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`::error title=culprit-heal::${String(e.message).replace(/[\r\n%]/g, ' ')}`); process.exit(1); });
}
