// `outcome-factory releases check --shipped`: one number, 0 when every engine change that passed the gate on main is in a release.
// It counts three kinds of fault and adds one when nothing could be judged:
//   - a release of the last 24 hours that is not a passed commit, is not on main, or is not ahead of the release before it;
//   - a passed gate run on main, finished between 24 hours and 45 minutes ago, whose commit is ahead of the newest release that
//     existed 20 minutes after it ended and differs from that release in an engine file (src, bin, adapters, template, schemas, package.json);
//   - a release workflow run of the last 24 hours that ended in failure (one each);
//   - 1 when no gate run was old enough to judge;
//   - 1 when .github/workflows/release.yml on main does not run scripts/release-scope.mjs.
// It reads GitHub through the engine's pooled read (adapters/github.mjs read) and keeps the number 30 minutes, so a later call prints it.
export const KEY = 'releases:shipped';
export const KEEP_MS = 30 * 60_000;
export const REPO = 'oficiallyAkshay/outcome-factory';
import { DAY } from './time.mjs';
const SETTLE = 27e5, LAG = 12e5;
export const ENGINE = /^(src|bin|adapters|template|schemas)\/|^package\.json$/;
const SEMVER = /^v\d+\.\d+\.\d+$/;
const ver = r => r.tag_name.slice(1).split('.').map(Number);
const pages = async (n, get) => { const out = []; for (let i = 1; i <= n; i++) out.push(...await get(i)); return out; };

// read(path): the parsed JSON of a GitHub API path; text(path): the raw file text. Both throw on a failed read.
export async function shippedCount({ repo = REPO, read, text, now = Date.now() }) {
  const R = `repos/${repo}/`;
  const rels = (await pages(2, n => read(`${R}releases?per_page=100&page=${n}`)))
    .filter(r => !r.draft && SEMVER.test(r.tag_name))
    .sort((a, b) => ver(b)[0] - ver(a)[0] || ver(b)[1] - ver(a)[1] || ver(b)[2] - ver(a)[2]);
  if (!rels.length || !/^[0-9a-f]{40}$/.test(rels[0].target_commitish)) throw new Error('no release with a commit could be read');
  const main = (await pages(3, n => read(`${R}commits?sha=main&per_page=100&page=${n}`))).map(c => c.sha);
  const runs = (await pages(3, n => read(`${R}actions/workflows/gate.yml/runs?branch=main&event=push&status=success&per_page=100&page=${n}`).then(r => r.workflow_runs ?? [])));
  const ok = new Set(runs.map(r => r.head_sha)), at = s => main.indexOf(s), day = now - DAY;
  let bad = 0, judged = 0;
  rels.forEach((r, i) => {
    if (Date.parse(r.published_at) < day) return;
    const c = at(r.target_commitish), p = rels[i + 1], before = p ? at(p.target_commitish) : -1;
    if (!ok.has(r.target_commitish) || c < 0 || (before >= 0 && !(c < before))) bad++;
  });
  for (const g of runs) {
    const end = Date.parse(g.updated_at);
    if (end < day || end > now - SETTLE) continue;
    judged++;
    const rel = rels.find(r => Date.parse(r.published_at) < end + LAG), h = at(g.head_sha);
    if (!rel || h < 0 || (at(rel.target_commitish) >= 0 && at(rel.target_commitish) <= h)) continue;
    if ((await read(`${R}compare/${rel.target_commitish}...${g.head_sha}`)).files.some(f => ENGINE.test(f.filename))) bad++;
  }
  const failed = (await read(`${R}actions/workflows/release.yml/runs?status=failure&per_page=100`)).workflow_runs ?? [];
  bad += failed.filter(r => Date.parse(r.updated_at) >= day).length;
  const wf = await text(`${R}contents/.github/workflows/release.yml`);
  return bad + (judged ? 0 : 1) + (wf.includes('scripts/release-scope.mjs') ? 0 : 1);
}

// The kept number, or a fresh read that is kept. db: { kvJson }. A failed read throws and keeps nothing.
export async function shipped({ db, now = Date.now(), ...rest }) {
  const kept = db.kvJson(KEY);
  if (kept && Number.isFinite(kept.at) && now - kept.at >= 0 && now - kept.at < KEEP_MS) return kept.count;
  const count = await shippedCount({ ...rest, now });
  db.kvJson(KEY, { at: now, count });
  return count;
}
