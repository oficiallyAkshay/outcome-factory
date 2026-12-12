// A done report's impact measures, read again from their sources each time the report opens (ruling: read live on
// every open, no cache longer than the request). Each measure comes back with the value just read and `read`, the
// time it was read. A source that fails gives the report's saved value with `stale: true` and the `error`; it never
// fails the other measures or the report.
import { exec } from '../adapters/exec.mjs';

const MS = 15_000; // one source read; a slow source goes stale, the report still opens
const day = at => String(at).slice(0, 10);
const inRange = (t, { from, to }) => (!from || t >= Date.parse(from)) && (!to || t < Date.parse(to));
const need = (v, what) => { if (v === undefined || v === null || Number.isNaN(v)) throw new Error(`${what} missing from the answer`); return v; };

async function getJson(fetchFn, url, signal) {
  const r = await fetchFn(url, { signal, headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

// npm: metric downloads (default; the from..to days, else the last week) or version (the latest).
export const npmReader = (fetchFn = fetch) => async ({ ref, metric = 'downloads', from, to }, { signal } = {}) => {
  if (metric === 'version') return need((await getJson(fetchFn, `https://registry.npmjs.org/${ref.replace('/', '%2f')}/latest`, signal)).version, 'version');
  if (metric !== 'downloads') throw new Error(`npm has no metric ${metric}`);
  const span = from ? `${day(from)}:${day(to ?? new Date().toISOString())}` : 'last-week';
  return need((await getJson(fetchFn, `https://api.npmjs.org/downloads/point/${span}/${ref}`, signal)).downloads, 'downloads');
};

// GitHub, through the gh CLI the engine already signs in with: metric stars (default), forks, releases, or
// mergedPullRequests (in from..to when given). ref is owner/name.
export const githubReader = (run = exec) => async ({ ref, metric = 'stars', from, to }, { signal } = {}) => {
  if (!/^[\w.-]+\/[\w.-]+$/.test(ref)) throw new Error(`${ref} is not owner/name`);
  const api = async path => JSON.parse(await run('gh', ['api', path], { timeout: MS, signal }));
  if (metric === 'stars' || metric === 'forks') return need((await api(`repos/${ref}`))[metric === 'stars' ? 'stargazers_count' : 'forks_count'], metric);
  if (metric === 'releases') {
    let n = 0;
    for (let p = 1; p <= 10; p++) { const got = await api(`repos/${ref}/releases?per_page=100&page=${p}`); n += got.length; if (got.length < 100) break; }
    return n;
  }
  if (metric === 'mergedPullRequests') {
    const span = from || to ? `+merged:${from ? day(from) : '*'}..${to ? day(to) : '*'}` : '';
    return need((await api(`search/issues?q=repo:${ref}+is:pr+is:merged${span}&per_page=1`)).total_count, 'total_count');
  }
  throw new Error(`GitHub has no metric ${metric}`);
};

// The engine's run log: the runs of ticket `ref` and every ticket under it (`*`: all runs), started in from..to.
// metric runs (default), done, failed, or minutes (the time they ran, rounded to one place).
export const runlogReader = db => async ({ ref, metric = 'runs', from, to }) => {
  let runs;
  if (ref === '*') runs = db.runs();
  else {
    if (!db.ticket(ref)) throw new Error(`the engine has no ticket ${ref}`);
    const ids = [ref];
    for (let i = 0; i < ids.length; i++) for (const k of db.children(ids[i])) if (!ids.includes(k.id)) ids.push(k.id);
    runs = ids.flatMap(id => db.runsOf(id));
  }
  runs = runs.filter(r => inRange(r.started, { from, to }));
  if (metric === 'runs') return runs.length;
  if (metric === 'done' || metric === 'failed') return runs.filter(r => r.state === metric).length;
  if (metric === 'minutes') return Math.round(runs.filter(r => r.ended).reduce((a, r) => a + r.ended - r.started, 0) / 6000) / 10;
  throw new Error(`the run log has no metric ${metric}`);
};

export const liveReaders = ({ db, fetchFn = fetch, run = exec } = {}) => ({ npm: npmReader(fetchFn), github: githubReader(run), runlog: runlogReader(db) });

// The report with every impact measure read now, all sources at once. A measure whose source kind has no reader
// keeps its saved value and is marked stale, so the owner sees it was not read again.
export async function readImpact(report, { readers, now = () => new Date().toISOString(), signal, ms = MS } = {}) {
  if (!report?.impact?.length) return report;
  const one = async m => {
    const reader = readers[m.source.kind];
    try {
      if (!reader) throw new Error(`no live reader for ${m.source.kind}`);
      let timer;
      const value = await Promise.race([reader(m.source, { signal }),
        new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(timer));
      return { ...m, value, read: now(), stale: false };
    } catch (e) {
      return { ...m, stale: true, error: String(e?.message ?? e).slice(0, 300) };
    }
  };
  return { ...report, impact: await Promise.all(report.impact.map(one)) };
}
