// A done report's impact measures, read again from their sources each time the report opens (ruling: read live on
// every open, no cache longer than the request). Each measure comes back with the value just read and `read`, the
// time it was read. A source that fails gives the report's saved value with `stale: true` and the `error`; it never
// fails the other measures or the report. A report command (kind command) that fails or prints no number leaves its measure out.
import { CLOSED_STAGE } from './stage.mjs';
import { exec } from '../adapters/exec.mjs';
import { processKernel, asksWho } from './github-process.mjs';

const MS = 15_000; // one source read; a slow source goes stale, the report still opens
const day = at => String(at).slice(0, 10);
const inRange = (t, { from, to }) => (!from || t >= Date.parse(from)) && (!to || t < Date.parse(to));
const need = (v, what) => { if (v === undefined || v === null || Number.isNaN(v)) throw new Error(`${what} missing from the answer`); return v; };

async function getJson(fetchFn, url, signal) {
  const r = await fetchFn(url, { signal, headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

// What each source kind can read again: its metrics, the first one the default when a measure names none. schemas/report.json
// allows exactly these (a test holds the two equal), so the engine never saves a measure it cannot read again.
export const READS = {
  npm: ['downloads', 'version', 'distTags'],
  github: ['stars', 'forks', 'releases', 'mergedPullRequests'],
  runlog: ['runs', 'done', 'failed', 'minutes'],
  engine: ['children', 'done', 'stopped', 'open'],
  command: [], // the metric is a label the command prints, so no fixed list
};

// npm: metric downloads (default; the from..to days, else the last week), version (the latest), or distTags (the count of
// dist-tags other than latest).
export const npmReader = (fetchFn = fetch) => async ({ ref, metric = 'downloads', from, to }, { signal } = {}) => {
  const pkg = ref.replace(/\//g, '%2f');
  if (metric === 'version') return need((await getJson(fetchFn, `https://registry.npmjs.org/${pkg}/latest`, signal)).version, 'version');
  if (metric === 'distTags') return Object.keys(need(await getJson(fetchFn, `https://registry.npmjs.org/-/package/${pkg}/dist-tags`, signal), 'dist-tags')).filter(t => t !== 'latest').length;
  if (metric !== 'downloads') throw new Error(`npm has no metric ${metric}`);
  const span = from ? `${day(from)}:${day(to ?? new Date().toISOString())}` : 'last-week';
  return need((await getJson(fetchFn, `https://api.npmjs.org/downloads/point/${span}/${ref}`, signal)).downloads, 'downloads');
};

// GitHub, through the engine's GitHub kernel (src/github-kernel.mjs): metric stars (default), forks, releases, or
// mergedPullRequests (in from..to when given). ref is owner/name.
export const githubReader = (kernel = processKernel()) => async ({ ref, metric = 'stars', from, to }) => {
  if (!/^[\w.-]+\/[\w.-]+$/.test(ref)) throw new Error(`${ref} is not owner/name`);
  const api = async path => (await kernel.get(path, { timeout: MS, own: asksWho(path) })).body;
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

// The engine's own tickets: the child tickets of ticket `ref`, counted from the database. metric children (default: all of
// them), done, stopped, or open (neither done nor stopped).
export const engineReader = db => async ({ ref, metric = 'children' }) => {
  if (!db.ticket(ref)) throw new Error(`the engine has no ticket ${ref}`);
  const kids = db.children(ref);
  if (metric === 'children') return kids.length;
  if (metric === 'done' || metric === 'stopped') return kids.filter(k => k.stage === metric).length;
  if (metric === 'open') return kids.filter(k => !CLOSED_STAGE.includes(k.stage)).length;
  throw new Error(`the engine has no metric ${metric}`);
};

// A report command of the engine Mac: `ref` names an entry of the config's adapters.reportCommands (name -> [program, ...args]),
// never a command line of the report, so a report cannot run what the owner did not list. The engine adds `--since <day>` and
// `--until <day>` for the measure's from and to, runs it without a shell, and reads the line `Label: number` (or `Label = number`,
// then any unit text) whose label is the measure's `metric`, case aside. No such line, or a failing command, is an error.
export const commandReader = (commands = {}, run = exec) => async ({ ref, metric, from, to }, { signal } = {}) => {
  const argv = commands?.[ref];
  if (!Array.isArray(argv) || !argv.length || !argv.every(a => typeof a === 'string')) throw new Error(`no report command ${ref} is set`);
  if (!metric) throw new Error('a command measure names the label of the number it reads');
  const args = [...argv.slice(1), ...(from ? ['--since', day(from)] : []), ...(to ? ['--until', day(to)] : [])];
  const out = String(await run(argv[0], args, { timeout: MS, signal }));
  const want = String(metric).trim().toLowerCase();
  for (const line of out.split('\n')) {
    const m = /^\s*(.+?)\s*[:=]\s*(-?\d+(?:\.\d+)?)(?:\s|$)/.exec(line);
    if (m && m[1].toLowerCase() === want) return Number(m[2]);
  }
  throw new Error(`${ref} printed no number labelled ${metric}`);
};

export const liveReaders = ({ db, fetchFn = fetch, run = exec, kernel = processKernel(), commands = {} } = {}) => ({ npm: npmReader(fetchFn), github: githubReader(kernel), runlog: runlogReader(db), engine: engineReader(db), command: commandReader(commands, run) });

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
      const { beforeFrom, beforeTo } = m.source;
      const before = m.source.kind === 'command' && (beforeFrom || beforeTo) ? await reader({ ...m.source, from: beforeFrom, to: beforeTo }, { signal }) : undefined;
      return { ...m, value, ...(before !== undefined && { before }), read: now(), stale: false };
    } catch (e) {
      // A command measure that cannot be read is left out of the open report: its saved number is no stand-in for a before and after.
      if (m.source.kind === 'command') return null;
      return { ...m, stale: true, error: String(e?.message ?? e).slice(0, 300) };
    }
  };
  return { ...report, impact: (await Promise.all(report.impact.map(one))).filter(Boolean) };
}
