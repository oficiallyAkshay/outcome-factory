import { kvJson } from './kv-json.mjs';
// `outcome-factory releases check --culprits` (docs/reference/releases.md): one number, the failed gate runs of main that the culprit
// workflow has not answered right. The goal is 0. It reads GitHub through the hub's pooled read (`rest`), at most once in READ_GAP_MS:
// a call inside that time prints the stored number. It changes nothing on GitHub.
//   - No culprit workflow on the repository: 1.
//   - Judged: each failed gate run of a push to main, and each culprit run, that started after the workflow's first answer (its oldest successful run), in the last
//     7 days, and more than 90 minutes ago (the answer is due by then); at most 30 failed commits.
//   - None judged (the workflow exists and no failed gate run is due): 0, because no red main is left unanswered. Each judged commit counts 1 when it has no successful culprit run, no job named culprit, no annotation titled
//     broken-by, an answer for another commit, or a culprit that is not among the commits between the last gate pass before the failure and
//     the failed commit; 0 when the answer says "did not repeat" or "repaired" (a newer commit of main passed the gate) or names such a commit; 0 also when the commit's own gate run was run again and is no longer failed. The count is the sum.
export const READ_GAP_MS = 30 * 60_000, DUE_MS = 90 * 60_000, WEEK_MS = 7 * 86_400_000, MAX_JUDGED = 30;
export const KEY = 'culprits:count';

const GATE = 'actions/workflows/gate.yml/runs?branch=main&event=push&';
const CULPRIT = 'actions/workflows/culprit.yml/runs?per_page=100&status=';
const failedOf = r => String(r.display_title ?? '').split(' ').pop();

// `read(path)` gives the parsed JSON of one REST path of the repository. Returns the number; a failed read throws.
// `note(text)` gets the reason of each exclusion (failed commits from before the workflow first answered).
export async function countCulprits(read, now = Date.now(), note = () => {}) {
  if (!((await read('contents/.github/workflows')) ?? []).some(f => f.name === 'culprit.yml')) return 1;
  const born = Date.parse((await read('commits?path=.github/workflows/culprit.yml&per_page=100')).at(-1).commit.committer.date);
  const [red, ok, ko] = (await Promise.all([read(`${GATE}status=failure&per_page=30`), read(`${CULPRIT}success`), read(`${CULPRIT}failure`)])).map(p => p.workflow_runs);
  // The window opens at the first answer the workflow gave (the gate run of its oldest successful run), not at its first commit.
  const first = ok.reduce((a, r) => (!a || Date.parse(r.created_at) < Date.parse(a.created_at) ? r : a), null);
  let opened = born;
  if (first) opened = Math.max(born, Date.parse(((await read(`${GATE}head_sha=${failedOf(first)}`)).workflow_runs[0] ?? first).created_at));
  const from = Math.max(opened, now - WEEK_MS), due = r => Date.parse(r.created_at) >= from && Date.parse(r.created_at) < now - DUE_MS;
  const early = red.filter(r => Date.parse(r.created_at) < opened && Date.parse(r.created_at) > now - WEEK_MS && Date.parse(r.created_at) < now - DUE_MS).length;
  if (early) note(`not counted: ${early} failed main gate run(s) from before the culprit workflow first answered (${new Date(opened).toISOString()})`);
  const judged = [...new Set([...red.filter(due).map(r => r.head_sha), ...[...ok, ...ko].filter(due).map(failedOf)])].slice(0, MAX_JUDGED);
  if (!judged.length) return 0;
  const misses = await Promise.all(judged.map(f => missed(read, ok, f)));
  return misses.reduce((s, m) => s + m, 0);
}

// 1 when the failed commit `f` has no right answer, else 0.
async function missed(read, ok, f) {
  const own = (await read(`${GATE}head_sha=${f}`)).workflow_runs[0];
  if (own?.conclusion && own.conclusion !== 'failure') return 0; // its own gate run was run again and is no longer red: nothing to answer
  const run = ok.find(r => r.display_title === `culprit of ${f}`);
  if (!run) return 1;
  const job = ((await read(`actions/runs/${run.id}/jobs?per_page=100&filter=latest`)).jobs ?? []).find(j => j.name === 'culprit');
  if (!job) return 1;
  const note = ((await read(`check-runs/${job.id}/annotations`)) ?? []).find(a => a.title === 'broken-by');
  let a = {};
  try { a = JSON.parse(note.message); } catch { /* no answer */ }
  if (a.failed !== f) return 1;
  if (a.culprit === 'did not repeat' || a.culprit === 'repaired') return 0;
  const bad = own;
  if (!bad) return 1;
  const pass = (await read(`${GATE}status=success&per_page=1&created=${encodeURIComponent(`<${bad.created_at}`)}`)).workflow_runs[0];
  if (!pass) return 1;
  return ((await read(`compare/${pass.head_sha}...${f}`)).commits ?? []).some(k => k.sha === a.culprit) ? 0 : 1;
}

// The stored number, or a fresh read when the stored one is older than READ_GAP_MS. A failed read with no number in the gap throws.
export async function culpritCount(db, read, now = Date.now(), note = () => {}) {
  const kept = kvJson(db, KEY, null);
  if (kept && now - kept.at < READ_GAP_MS) return kept.n;
  const n = await countCulprits(read, now, note);
  db.kv(KEY, JSON.stringify({ at: now, n }));
  return n;
}
