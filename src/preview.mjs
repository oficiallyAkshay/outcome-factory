// A preview of a site at one commit (a question's `preview`): a clean worktree at that commit, the repository's own setup, and the
// server its settings name (adapters.repos.<name>.preview), on a free port of this machine only. The command comes from the settings
// and from nowhere else: never from a question, a ticket or the page. The server runs with no engine token and no engine secret.
import { spawn as spawnProc, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { httpError } from './http-error.mjs';
import { sleep } from './time.mjs';

export const PREVIEW_IDLE_MS = 30 * 60_000;
export const PREVIEW_MAX = 3;
const TAIL_LINES = 20;
const COMMIT = /^[0-9a-f]{7,40}$/i;
// The only variables the server and its setup see: nothing of the engine's (no OF_* variable, no token, no secret).
const ENV_KEEP = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'SHELL', 'TERM'];

// What the check of a question says when its repository states no preview command; null when it does.
export const previewLack = (repos, name) => (repos?.[name]?.preview?.command ? null
  : `Your question asks for a preview, but ${name ? `the repository ${name}` : 'this repository'} has no preview command in the engine's repository settings, so none can start. Give a page instead: ask again with "page": {"path", "title"}.`);

const freePort = () => new Promise((ok, no) => {
  const s = createServer();
  s.once('error', no);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); });
});

// Does the page answer? Any answer below 500 counts: the server is up and serving.
const answers = port => new Promise(ok => {
  const r = request({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 2000 }, res => { res.resume(); ok(res.statusCode < 500); });
  r.on('error', () => ok(false)); r.on('timeout', () => { r.destroy(); ok(false); });
  r.end();
});

export function createPreviews({ repos, ticketRepo, answered = () => false, hot = async () => false, now = Date.now, idleMs = PREVIEW_IDLE_MS, max = PREVIEW_MAX, dir = null, log = () => {}, pollMs = 150 } = {}) {
  const live = new Map(); // `${ticket}:${round}` -> preview
  let root = null;
  const git = (repo, ...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', timeout: 120_000 }).toString();
  const keyOf = (ticket, round) => `${ticket}:${round}`;

  function view(p) {
    return { state: p.state, commit: p.commit, ...(p.state === 'ready' && { url: `http://127.0.0.1:${p.port}/` }), ...(p.state === 'failed' && { output: p.tail.slice(-TAIL_LINES) }), ...(p.error && { error: p.error }) };
  }

  function end(p) { // stops the server and removes the worktree; safe to run twice
    p.stopped = true;
    try { if (p.child?.pid && p.child.exitCode === null) process.kill(-p.child.pid, 'SIGKILL'); } catch { try { p.child.kill('SIGKILL'); } catch {} }
    if (p.path && existsSync(p.path)) {
      try { git(p.repo, 'worktree', 'remove', '--force', '--force', p.path); } catch { /* removed below */ }
      try { rmSync(p.path, { recursive: true, force: true }); } catch {}
      try { git(p.repo, 'worktree', 'prune'); } catch {}
    }
    live.delete(p.key);
  }

  const noteOut = (p, buf) => { for (const l of String(buf).split('\n')) if (l.trim()) { p.tail.push(l.slice(0, 300)); if (p.tail.length > 200) p.tail.shift(); } };
  const fail = (p, error, tail) => { if (p.stopped) return; p.state = 'failed'; p.error = error; if (tail) noteOut(p, tail); if (p.child?.exitCode === null) try { process.kill(-p.child.pid, 'SIGKILL'); } catch {} };

  // The setup command and the server run from the settings, in the worktree, through the shell, with the clean environment.
  function envOf(p) {
    const env = {};
    for (const k of ENV_KEEP) if (process.env[k] !== undefined) env[k] = process.env[k];
    return { ...env, CI: '1', HOST: '127.0.0.1', ...(p.port && { PORT: String(p.port) }) };
  }
  const runSetup = (p, command, cwd) => new Promise(ok => {
    const c = spawnProc('sh', ['-c', command], { cwd, env: envOf(p), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    p.child = c;
    c.stdout.on('data', d => noteOut(p, d)); c.stderr.on('data', d => noteOut(p, d));
    c.on('error', e => { noteOut(p, e.message); ok(1); });
    c.on('close', code => ok(code ?? 1));
  });

  async function boot(p, setup) {
    try {
      root ??= dir ? (mkdirSync(dir, { recursive: true }), dir) : mkdtempSync(join(tmpdir(), 'of-previews-'));
      try { git(p.repo, 'cat-file', '-e', `${p.commit}^{commit}`); } catch { try { git(p.repo, 'fetch', '--quiet', 'origin'); } catch {} git(p.repo, 'cat-file', '-e', `${p.commit}^{commit}`); }
      p.path = mkdtempSync(join(root, 'wt-'));
      rmSync(p.path, { recursive: true });
      try { git(p.repo, 'worktree', 'prune'); } catch {}
      git(p.repo, 'worktree', 'add', '--detach', '--force', p.path, p.commit);
      const cwd = resolve(p.path, setup.dir ?? '.');
      const real = existsSync(cwd) ? realpathSync(cwd) : null;
      if (!real || (real !== realpathSync(p.path) && !real.startsWith(realpathSync(p.path) + sep))) return fail(p, `the preview folder ${setup.dir} is not a folder of the commit`);
      if (setup.install && !p.stopped) {
        const code = await runSetup(p, setup.install, cwd);
        if (p.stopped) return;
        if (code !== 0) return fail(p, `the setup command ended with code ${code}`);
      }
      p.port = await freePort();
      const c = spawnProc('sh', ['-c', setup.command], { cwd, env: envOf(p), detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      p.child = c;
      c.stdout.on('data', d => noteOut(p, d)); c.stderr.on('data', d => noteOut(p, d));
      c.on('error', e => fail(p, `the server did not start: ${e.message}`));
      c.on('close', code => { if (p.state === 'starting') fail(p, `the server ended with code ${code} before the page answered`); });
      const until = now() + (setup.startSeconds ?? 120) * 1000;
      while (!p.stopped && p.state === 'starting') {
        if (await answers(p.port)) { if (p.state === 'starting' && !p.stopped) p.state = 'ready'; break; }
        if (now() > until) return fail(p, `the page did not answer within ${setup.startSeconds ?? 120} seconds`);
        await sleep(pollMs);
      }
    } catch (e) { fail(p, `the preview could not start: ${String(e.stderr || e.message || e).slice(0, 300)}`); }
  }

  // Stops each preview whose question is answered or that nothing asked about for idleMs.
  function sweep() {
    for (const p of [...live.values()]) if (answered(p.ticket, p.round) || now() - p.last > idleMs) end(p);
  }
  const timer = setInterval(sweep, Math.max(50, Math.min(30_000, idleMs / 4)));
  timer.unref?.();

  const touch = (ticket, round) => { sweep(); const p = live.get(keyOf(ticket, round)); if (p) p.last = now(); return p; };

  return {
    sweep,
    count: () => live.size,
    // The view of each running preview, by `${ticket}:${round}`, with no touch: what the engine writes to its record.
    views() { sweep(); return Object.fromEntries([...live].map(([k, p]) => [k, view(p)])); },
    keep(ticket, round) { touch(ticket, round); },
    read(ticket, round) { const p = touch(ticket, round); if (!p) throw httpError(404, 'no preview is running for this question'); return view(p); },
    async start(ticket, round, commit) {
      sweep();
      const have = touch(ticket, round);
      if (have && have.state !== 'failed') return view(have);
      if (have) end(have);
      if (!COMMIT.test(String(commit ?? ''))) throw httpError(400, 'the question names no commit to preview');
      const name = ticketRepo(ticket), repo = repos?.[name];
      const setup = repo?.preview;
      if (!repo?.path || !setup?.command) throw httpError(409, previewLack(repos, name));
      if (await hot()) throw httpError(503, 'this machine is hot: a preview does not start now. Try again when it is cool.');
      while (live.size >= max) end([...live.values()].sort((a, b) => a.last - b.last)[0]); // the oldest unused one makes room
      const p = { key: keyOf(ticket, round), ticket, round, repo: repo.path, commit: String(commit), state: 'starting', tail: [], last: now(), port: null, path: null, child: null, stopped: false };
      live.set(p.key, p);
      boot(p, setup).catch(e => log('preview', e));
      return view(p);
    },
    stop(ticket, round) { const p = live.get(keyOf(ticket, round)); if (!p) throw httpError(404, 'no preview is running for this question'); end(p); return { stopped: true }; },
    stopAll() { for (const p of [...live.values()]) end(p); clearInterval(timer); if (root && !dir) try { rmSync(root, { recursive: true, force: true }); } catch {} root = null; },
  };
}
