// What a REST read needs to be asked again cheaply. GitHub's "not modified" (304) answer to a request with the ETag of the last answer
// costs no call of the hourly budget, and GitHub still says each time whether the answer changed, so a kept answer is never older than
// the read. A file and not memory, where the process has a folder for them. The files are for this user only.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The answer of `gh api -i`: { status, etag, body }.
export function readAnswer(text) {
  const m = /\r?\n\r?\n/.exec(String(text)), head = m ? text.slice(0, m.index) : String(text);
  return { status: Number(/^HTTP\/\S+ (\d{3})/.exec(head)?.[1]) || null, etag: /^etag:\s*(\S.*?)\s*$/im.exec(head)?.[1] ?? null, body: m ? text.slice(m.index + m[0].length) : '' };
}

// The error of `gh api -i` without the headers: gh prints them also when it fails, and their names (X-RateLimit-…, Retry-After) read
// as a spent limit on any answer, a 304 and a 404 too. The status, gh's own words and the body stay. Any other error is left as it is.
export function plainFault(e) {
  if (!e || typeof e !== 'object' || !/^HTTP\/\S+ \d{3}/.test(String(e.out ?? ''))) return e;
  const { status, body } = readAnswer(e.out);
  return Object.assign(e, { status, out: body, message: `gh exited 1: ${String(e.err ?? '').trim() || `HTTP ${status}`}\n${body.trim().slice(0, 2000)}`.trim() });
}
// The store (src/github-kernel.mjs): for each read, the last answer of each sign-in with its ETag, because GitHub takes an
// ETag only from the sign-in that got it. A fact named by full commit ids never changes: it is kept once and not asked again.
export const isFixed = path => /^repos\/[^/{}]+\/[^/{}]+\/(commits\/[0-9a-f]{40}|compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40})(\?[^#]*)?$/.test(path);
// A file or folder of a repository (contents) has an ETag made from what it holds and not from who asks: the engine's kept answers held
// 593 pairs of two sign-ins with the same one, of 603 (2026-12-25), and in every other list a different one for the same body. So only
// here is the ETag of another sign-in sent. GitHub still answers in full when it differs, and refuses a sign-in with no access.
export const isShared = path => /^repos\/[^/{}]+\/[^/{}]+\/contents\//.test(path);
// A pull request that was merged never changes its state, head or merge again, so its kept answer is not asked for again.
export const isPull = path => /^repos\/[^/{}]+\/[^/{}]+\/pulls\/\d+$/.test(path);
export function mergedAnswer(entry) {
  for (const v of Object.values(entry?.by ?? {}).sort((a, b) => b.at - a.at)) {
    try { const p = JSON.parse(v.body); if (p && p.merged_at && p.state === 'closed') return v; } catch { /* not JSON */ }
  }
  return null;
}
// An answer about finished work: a merged pull request, or a list of checks that all ended. Its body never changes again.
export function isFinished(body) {
  try {
    const p = JSON.parse(body);
    if (p?.merged_at && p.state === 'closed') return true;
    return Array.isArray(p?.check_runs) && p.check_runs.length > 0 && p.check_runs.every(c => c.status === 'completed');
  } catch { return false; }
}
const SIGNS = 4; // the newest sign-ins kept for one read: a lent token changes every hour or so

// dir: none keeps the answers in memory only. The folder holds at most `count` answers, none unused for longer than `age` ms.
export function answerStore(dir, { age = 7 * 86_400_000, count = 2000, now = Date.now } = {}) {
  const memory = new Map();
  let writes = 0;
  const fileOf = key => join(dir, `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`);
  const prune = () => {
    try {
      const all = [];
      for (const n of readdirSync(dir)) {
        if (!n.includes('.json')) continue;
        try { all.push({ file: join(dir, n), at: statSync(join(dir, n)).mtimeMs }); } catch { /* gone */ }
      }
      all.sort((a, b) => b.at - a.at);
      for (const [i, f] of all.entries()) if (i >= count || now() - f.at > age) rmSync(f.file, { force: true });
    } catch { /* no folder yet */ }
  };
  if (dir) prune();
  const get = key => {
    if (!dir) return memory.get(key) ?? null;
    try { const k = JSON.parse(readFileSync(fileOf(key), 'utf8')); return k.key === key && k.by ? k : null; } catch { return null; }
  };
  return {
    get,
    // A read that was answered "not changed" counts as used.
    used(key) { if (dir) try { const t = new Date(now()); utimesSync(fileOf(key), t, t); } catch { /* not there */ } },
    put(key, sign, etag, body) {
      const by = { ...get(key)?.by, [sign]: { etag, body, at: now() } };
      const entry = { key, by: Object.fromEntries(Object.entries(by).sort((a, b) => b[1].at - a[1].at).slice(0, SIGNS)) };
      if (!dir) {
        memory.delete(key); memory.set(key, entry);
        if (memory.size > count) memory.delete(memory.keys().next().value);
        return;
      }
      const file = fileOf(key), next = `${file}.${randomUUID()}`;
      try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(next, JSON.stringify(entry), { mode: 0o600 }); renameSync(next, file); }
      catch { try { rmSync(next, { force: true }); } catch { /* not written */ } }
      if (++writes % 100 === 0) prune();
    },
  };
}
