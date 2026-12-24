// The last answer of a REST read that seldom changes, kept in a file with its ETag, so the next read can ask "changed since?". GitHub's
// "not modified" (304) costs no call of the hourly budget. A file and not memory: each look of a waiting step runs in a process of its own.
// GitHub still says each time whether the answer changed, so a kept answer is never older than the read. Only paths with a fixed name per
// repository are kept (KEPT), so the folder does not grow with commits or pull requests. The files are for this user only.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const KEPT = [/^repos\/[^/]+\/[^/]+$/, /\/rules\/branches\/[^/]+$/, /\/branches\/[^/]+\/protection\/required_status_checks$/,
  /\/actions\/workflows\/[^/]+\/runs\?/, /\/tags\?per_page=\d+$/, /\/contents\/\.github\/workflows(\?|$)/];
const BRANCH_RUNS = /\/commits\/([^/]+)\/check-runs\?per_page=\d+$/;
// A placeholder path ({owner}/{repo}) names no repository, and a commit's own checks are read a few times only.
export const isKept = path => !path.includes('{') && (KEPT.some(r => r.test(path)) || (BRANCH_RUNS.test(path) && !/^[0-9a-f]{40}$/.test(BRANCH_RUNS.exec(path)[1])));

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
export const notModified = e => e?.status === 304;

export function keptReads(dir) {
  const fileOf = path => join(dir, `${createHash('sha256').update(path).digest('hex').slice(0, 32)}.json`);
  return {
    // `call(args)` runs gh with the arguments and gives its text. A fault of the call is the caller's; a fault of the file is no fault.
    async read(path, call) {
      const file = fileOf(path);
      let was = null;
      try { const k = JSON.parse(readFileSync(file, 'utf8')); if (k.path === path && k.etag && typeof k.body === 'string') was = k; } catch { /* nothing kept */ }
      let got;
      try { got = readAnswer(await call(['api', '-i', path, ...(was ? ['-H', `If-None-Match: ${was.etag}`] : [])])); }
      catch (e) {
        if (was && notModified(e)) return was.body;
        throw e;
      }
      if (got.status === 304 && was) return was.body;
      if (got.etag) {
        const next = `${file}.${randomUUID()}`;
        try { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(next, JSON.stringify({ path, etag: got.etag, body: got.body }), { mode: 0o600 }); renameSync(next, file); }
        catch { try { rmSync(next, { force: true }); } catch { /* not written */ } }
      }
      return got.body;
    },
  };
}
