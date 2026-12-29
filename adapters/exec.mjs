// The one place the engine starts a command. runTree runs it in its own process group, so a timeout kills the whole
// tree: SIGTERM to the group, then SIGKILL after a grace period. A timeout or an abort always settles, even if an
// orphan holds a pipe. silent (ms, 0 = off): a process alive with no output on stdout or stderr for that long is
// stopped the same way, and its error is of kind 'silent' (a hung run, not a slow one). The child gets the engine's
// environment plus `env`; with bare it gets `env` alone.
// Each stream keeps at most its last KEEP characters, so a command that prints for ever cannot exhaust the job's memory.
// whole: a command whose output passes KEEP rejects instead of returning the cut tail (a caller that must read it all).
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { trackGroup } from './group-track.mjs';
import { DEFAULT_POLICY } from '../src/policy.mjs';

const MAX_TIMER = 2 ** 31 - 1; // a larger setTimeout delay fires after 1 ms
const KEEP = DEFAULT_POLICY.outputCap * 256; // 16 MiB of text: far above any real command output, far below the string limit

const stderrTail = (cmd, code, out, err) => `${cmd} exited ${code}: ${err.trim().slice(-500)}`;

// An error keeps the tail of both streams: a hook often prints its reason to stdout and only "failed" to stderr.
// A long run of passing lines can push the reason out of the tail, so the failure lines come first.
function digest(cmd, code, out, err) {
  const all = `${out}\n${err}`.replace(/\x1b\[[0-9;]*m/g, '').trim();
  const fails = all.split('\n').filter(l => /\bnot ok\b|\bfail(ed|ure|s)?\b|\berror\b|\b(aborted|rejected|refused)\b|[✗✖]/i.test(l) && !/^\s*ok\b/.test(l));
  const head = fails.length ? `${fails.slice(0, 40).join('\n').slice(0, 2000)}\n...\n` : '';
  return `${cmd} exited ${code}: ${head}${all.slice(-2000)}`;
}

// The git settings one session or call gets through its environment: its hooks folder, and no cleanup of git's own (src/git-cleanup.mjs).
export const gitEnv = hooks => ({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks, GIT_CONFIG_KEY_1: 'maintenance.auto', GIT_CONFIG_VALUE_1: 'false' });

function runOnce(cmd, args, { cwd, env, bare = false, input, timeout = 30 * 60_000, silent = 0, grace = 5000, onStdout, signal, whole = false, explain = stderrTail } = {}) {
  timeout = Math.min(timeout, MAX_TIMER); silent = Math.min(silent, MAX_TIMER); grace = Math.min(grace, MAX_TIMER);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error(`${cmd} aborted`), { aborted: true }));
    // A git call of the engine never runs hooks: the agent writes the repository's hooks dir, and a hook would see the engine's environment.
    const noHooks = cmd === 'git' && gitEnv('/dev/null');
    // The job's tag goes to every command, a bare one too, so the job's end finds what the command left running.
    const tag = process.env.OF_JOB_TAG && { OF_JOB_TAG: process.env.OF_JOB_TAG };
    const p = spawn(cmd, args, { cwd, env: { ...(bare ? {} : process.env), ...tag, ...noHooks, ...env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    trackGroup(p); // a kill of the job group, or the job's death, must reach this group too
    const dec = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') }; // one decoder for each stream keeps a split multi-byte character whole
    let out = '', err = '', settled = false, cut = false, fault, quiet, hard;
    const group = sig => { try { process.kill(-p.pid, sig); } catch {} };
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(hard); clearTimeout(quiet); signal?.removeEventListener('abort', onAbort); fn(v); };
    const fail = e => settle(reject, Object.assign(e, { out: out.slice(-KEEP), err: err.slice(-KEEP) }));
    const stop = e => {
      if (fault) return;
      fault = e; clearTimeout(quiet);
      group('SIGTERM');
      hard = setTimeout(() => { group('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); fail(fault); }, grace);
    };
    const timer = setTimeout(() => stop(Object.assign(new Error(`${cmd} timed out after ${timeout} ms`), { timedOut: true })), timeout);
    const heard = () => { if (!silent || fault) return; clearTimeout(quiet); quiet = setTimeout(() => stop(Object.assign(new Error(`${cmd} silent for ${silent} ms`), { silent: true, kind: 'silent' })), silent); };
    const onAbort = () => { group('SIGKILL'); p.stdout.destroy(); p.stderr.destroy(); fail(Object.assign(new Error(`${cmd} aborted`), { aborted: true })); };
    signal?.addEventListener('abort', onAbort, { once: true });
    heard();
    // The text is cut to its tail only when it passes twice the limit, so the cut copies rarely.
    p.stdout.on('data', d => { out += dec.out.write(d); if (out.length > 2 * KEEP) { out = out.slice(-KEEP); cut = true; } heard(); onStdout?.(d); });
    p.stderr.on('data', d => { err += dec.err.write(d); if (err.length > 2 * KEEP) err = err.slice(-KEEP); heard(); });
    p.on('error', e => settle(reject, e));
    p.on('close', (code, sig) => {
      out += dec.out.end(); err += dec.err.end();
      if (fault) { group('SIGKILL'); return fail(fault); }
      if (out.length > KEEP) cut = true;
      out = out.slice(-KEEP); err = err.slice(-KEEP);
      if (whole && cut) return settle(reject, Object.assign(new Error(`${cmd} printed more than ${KEEP} characters`), { code, out, err }));
      code === 0 ? settle(resolve, out) : settle(reject, Object.assign(new Error(explain(cmd, code, out, err)), { code, out, err }, code === null && sig ? { signal: sig, faultCause: 'agent-killed' } : {}, cmd === 'git' && code === 128 && /this operation must be run in a work tree/.test(err) ? { faultCause: 'not-a-work-tree' } : {}, cmd === 'git' && code === 128 && /ambiguous argument|unknown revision or path not in the working tree/.test(err) ? { faultCause: 'unknown-revision' } : {}, cmd === 'git' && code === 128 && /Unable to read current working directory: Interrupted system call/.test(err) ? { faultCause: 'cwd-interrupted' } : {}, cmd === 'git' && /spillproof pre-push: no settings file/.test(err) ? { faultCause: 'push-screen-unset' } : {}, cmd === 'git' && /spillproof pre-push: refused:/.test(err) ? { faultCause: 'push-screen-refused', sendBack: screenBack(err) } : {}, cmd === 'git' && /(?:^|\n)push guard: refused: \d+ keys? found/.test(err) ? { faultCause: 'push-key-refused', sendBack: keyBack(err) } : {}));
    });
    p.stdin.on('error', () => {}); // a command may exit before it reads its input (EPIPE); its exit code decides
    p.stdin.end(input ?? '');
  });
}

// A git call that met EINTR while it read its working directory did nothing yet: it runs again, up to three times in all, before the fault is raised.
export async function runTree(cmd, args, opts = {}) {
  for (let n = 1; ; n++) {
    try { return await runOnce(cmd, args, opts); }
    catch (e) { if (e.faultCause !== 'cwd-interrupted' || n >= 3 || opts.signal?.aborted) throw e; }
  }
}

// A push the screen refused goes back to the agent once with the screen's own lines: it takes the finding out and commits again. The
// screen reads every commit of the branch, so the text must be gone from the branch's history too (one commit of the same tree).
const screenBack = err => `The push screen refused the branch: it found text the owner marked private. ${String(err).split('\n').filter(l => /^spillproof pre-push: (refused|the file)/.test(l)).join(' ')} Find the text with git log -p against the base, write it another way in the files, and make the branch one commit of the same tree so no earlier commit holds it. Commit it and push again.`;

// A push the guard refused for a key goes back to the agent once: a key is never pushed, so it comes out of every new commit.
const keyBack = err => `The push guard refused the branch: its new commits hold a key. ${String(err).split('\n').filter(l => /^push guard: refused/.test(l)).join(' ')} Find it with git log -p against the base, take it out of the files, and make the branch one commit of the same tree so no earlier commit holds it. A test builds a key-shaped sample from joined pieces. Commit it and push again.`;

export const exec = (cmd, args, opts) => runTree(cmd, args, { explain: digest, ...opts });
