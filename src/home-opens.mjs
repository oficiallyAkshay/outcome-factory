// How each open of Home did. Once an hour the engine opens Home in a headless Chrome on the live board and adds one row to
// state/home-opens.jsonl (the newest 500 are kept). The row says how long every figure took to show, what the second minute
// cost in bytes, requests and processor time, and how many GitHub calls the open caused. An open that fails, or never shows its
// figures, is a row with the time limit as its times: it is never left out. The browser is handed in (`drive`), so a test never starts one.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SECOND, MINUTE } from './time.mjs';

export const KEEP = 500;
export const LIMIT_MS = 30 * SECOND; // the time limit: the times of an open that failed or never drew
export const SHOWN_MS = 300, CURRENT_MS = 1000; // the asks: every figure from the kept answer within 0.3 seconds; the current figures within 1 second
export const FIELDS = ['at', 'version', 'fresh', 'hot', 'shownMs', 'currentMs', 'minuteKb', 'minuteRequests', 'minuteEngineMs', 'minutePageMs', 'loadKb', 'loadEngineMs', 'githubCalls', 'jobs', 'listed', 'compared', 'wrong'];

const num = (v, d = 0) => (Number.isFinite(v) && v >= 0 ? v : d);
const int = v => Math.round(num(v));

// One row from what a drive measured. `got` may be null or partial (a failed open): the times are then the limit, the rest 0.
export function rowOf({ at, version, fresh = false, hot = false, got = null, jobs = 0, githubCalls = 0, limitMs = LIMIT_MS, why = '' }) {
  const g = got ?? {};
  const row = {
    at, version: String(version ?? ''), fresh: !!fresh, hot: !!hot,
    shownMs: g.shownMs == null ? limitMs : Math.min(limitMs, int(g.shownMs)),
    currentMs: g.currentMs == null ? limitMs : Math.min(limitMs, int(g.currentMs)),
    minuteKb: Math.round(num(g.minuteKb) * 10) / 10, minuteRequests: int(g.minuteRequests), minuteEngineMs: int(g.minuteEngineMs), minutePageMs: int(g.minutePageMs),
    loadKb: Math.round(num(g.loadKb) * 10) / 10, loadEngineMs: int(g.loadEngineMs),
    githubCalls: int(githubCalls), jobs: int(jobs),
    listed: int(g.listed), compared: int(g.compared), wrong: int(g.wrong), // 0 until the comparison fills them: reads as not met
  };
  if (why) row.why = String(why).split('\n')[0].slice(0, 200);
  return row;
}

// The times of a row against the asks: [] when met, else one line for each ask it misses. A fresh open has no kept answer, so it is not asked for 0.3 seconds.
// The comparison counts (`compared` 0) read as not met until that comparison fills them.
export function missed(r) {
  const out = [];
  if (!r.fresh && !(r.shownMs <= SHOWN_MS)) out.push(`the figures of the kept answer took ${r.shownMs} ms, over ${SHOWN_MS}`);
  if (!(r.currentMs <= CURRENT_MS)) out.push(`the current figures took ${r.currentMs} ms, over ${CURRENT_MS}`);
  if (!(r.compared > 0)) out.push('no figure was compared');
  else if (r.wrong > 0) out.push(`${r.wrong} figures were wrong`);
  return out;
}

export const load = file => {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) { try { const r = JSON.parse(line); if (r && typeof r === 'object' && Number.isFinite(r.at)) rows.push(r); } catch { /* a torn line is left out */ } }
  return rows;
};

// Adds the row and keeps the newest KEEP.
export function record(file, row, { keep = KEEP } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const rows = load(file);
  if (rows.length < keep) { appendFileSync(file, `${JSON.stringify(row)}\n`); return; }
  const kept = [...rows, row].slice(-keep);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, kept.map(r => JSON.stringify(r)).join('\n') + '\n');
  renameSync(tmp, file);
}

// One open: `drive({ fresh, limitMs })` answers what it measured or throws; the row is written either way.
// Calls to GitHub and running jobs are read through `github()` and `jobs()` (the count of calls so far; the jobs now).
export async function openHome({ file, version, drive, github = () => 0, jobs = () => 0, hot = async () => false, fresh = false, now = Date.now, limitMs = LIMIT_MS, keep = KEEP, log = m => console.error(`home open: ${m}`) }) {
  const safe = (f, d = 0) => { try { return num(f(), d); } catch { return d; } }; // a count that cannot be read is 0, never a missing row
  const at = now(), before = safe(github);
  let got = null, why = '';
  const isHot = !!(await Promise.resolve(hot()).catch(() => false));
  try { got = await drive({ fresh, limitMs }); } catch (e) { why = `the open failed: ${String(e?.message ?? e)}`; }
  if (got && (got.shownMs == null || got.shownMs >= limitMs)) why ||= 'the figures never all showed';
  const row = rowOf({ at, version, fresh, hot: isHot, got, jobs: safe(jobs), githubCalls: Math.max(0, safe(github) - before), limitMs, why });
  if (why) { try { log(why); } catch { /* logging never stops the row */ } }
  record(file, row, { keep });
  return row;
}

// The browser half: a headless Chrome opens `url`, waits for every figure to show a value, then watches the second minute.
// `figures` and `current` are CSS selectors: every element of `figures` (and of `current`) must hold a value, and an empty place is no value.
// `engineCpu()` is the engine's processor time in ms. A fresh open uses a profile folder that is new; a kept open reuses `profile`.
export function chromeDrive({ chrome, url, figures, current, profile, engineCpu = () => 0, minuteAt = MINUTE, minuteMs = MINUTE, spawn: start, sleep, mkdtemp, rm, connect }) {
  return async ({ fresh, limitMs }) => {
    const dir = fresh ? mkdtemp() : profile;
    const page = await connect({ chrome, dir, start });
    try {
      const t0 = Date.now();
      const bytes = { load: 0, minute: 0 }, reqs = { minute: 0 };
      const inMinute = () => { const t = Date.now() - t0; return t >= minuteAt && t < minuteAt + minuteMs; };
      page.onRequest(() => { if (inMinute()) reqs.minute++; });
      page.onBytes(n => { if (inMinute()) bytes.minute += n; else if (Date.now() - t0 < minuteAt) bytes.load += n; });
      const cpu0 = engineCpu();
      await page.open(url);
      const ready = sel => page.eval(`(() => { const a = [...document.querySelectorAll(${JSON.stringify(sel)})]; return a.length > 0 && a.every(e => (e.textContent || '').trim() !== ''); })()`).catch(() => false);
      let shownMs = null, currentMs = null;
      while (Date.now() - t0 < limitMs && (shownMs == null || currentMs == null)) {
        const t = Date.now() - t0;
        if (currentMs == null && await ready(current)) currentMs = t;
        if (shownMs == null && await ready(figures)) shownMs = t;
        if (shownMs == null || currentMs == null) await sleep(25);
      }
      const loadCpu = engineCpu() - cpu0;
      await sleep(Math.max(0, minuteAt - (Date.now() - t0)));
      const e1 = engineCpu(), p1 = await page.cpuMs();
      await sleep(minuteMs);
      const minuteEngineMs = engineCpu() - e1, minutePageMs = (await page.cpuMs()) - p1;
      return { shownMs, currentMs, minuteKb: bytes.minute / 1024, minuteRequests: reqs.minute, minuteEngineMs, minutePageMs, loadKb: bytes.load / 1024, loadEngineMs: loadCpu };
    } finally { await page.close(); if (fresh) rm(dir); }
  };
}
