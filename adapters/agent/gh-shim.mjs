// The `gh` a job finds first on its PATH (adapters/agent/job-gh.mjs makes the folder). A read goes straight to the real gh. A write asks
// the engine for its turn from the one limiter (POST /api/limiter/turn) and tells it how the write ended (POST /api/limiter/settle).
// With the engine out of reach the write waits, says so on stderr and goes out when the engine is back. A job with no limiter address
// is refused, and the error names the limiter. It imports only the leaf src/github-write.mjs, so the two files can be copied to any
// machine that runs jobs (the other Mac, a Railway cell).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants, openSync, readSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unreachable, writeKind } from '../../src/github-write.mjs';
import { publicSwitch, audit as spillAudit } from '../../src/spillproof.mjs';
import { sleep as realSleep } from '../../src/time.mjs';
import { backoff } from '../../src/until.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NAMES = { url: 'OF_LIMITER_URL', token: 'OF_LIMITER_TOKEN' };
const EVERY = 10_000; // how often a waiting write looks again: a pace the engine named is waited out; an engine out of reach is tried at first this often
const FAR = 300_000; // the longest wait between two tries of a limiter out of reach: the wait doubles up to this

// Whether a file is a wrapper of this shim (job-gh.mjs writes `exec node gh-shim.mjs`): the file is read, never run.
const isWrapper = file => {
  let fd;
  try { fd = openSync(file, 'r'); const buf = Buffer.alloc(2048); const n = readSync(fd, buf, 0, 2048, 0); return buf.subarray(0, n).toString('utf8').includes('gh-shim.mjs'); }
  catch { return false; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
};

// The real gh: OF_REAL_GH when the job's start knew it, else the first `gh` on PATH that is neither the folder of this shim nor a wrapper
// of it (a job whose environment lost both would otherwise start itself without end). Null when the machine has no real gh.
export function realGh(env = process.env) {
  if (env.OF_REAL_GH && !isWrapper(env.OF_REAL_GH)) return env.OF_REAL_GH;
  let own = null;
  try { own = env.OF_GH_SHIM_DIR ? realpathSync(env.OF_GH_SHIM_DIR) : null; } catch { /* folder gone */ }
  for (const d of String(env.PATH ?? '').split(delimiter).filter(Boolean)) {
    try { if (own && realpathSync(d) === own) continue; const f = join(d, 'gh'); accessSync(f, constants.X_OK); if (!isWrapper(f)) return f; } catch { /* not here */ }
  }
  return null;
}

const runReal = (bin, args, env) => new Promise(res => {
  let err = '';
  const c = spawn(bin, args, { env, stdio: ['inherit', 'inherit', 'pipe'] });
  c.stderr.on('data', d => { err += d; process.stderr.write(d); });
  c.on('error', e => res({ code: 127, err: e.message }));
  c.on('close', code => res({ code: code ?? 1, err }));
});

const ask = async (fetch, env, path, body) => {
  const r = await fetch(`${env[NAMES.url].replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${env[NAMES.token]}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (r.status === 401) throw Object.assign(new Error('the engine refused the limiter token'), { fatal: true });
  if (!r.ok) throw new Error(`the engine answered ${r.status}`);
  return r.json();
};

// The turn of one write: waits until the engine's limiter gives it. Returns false when the engine refused the token (said on `say`).
export async function takeTurn(kind, key, { env = process.env, fetch = globalThis.fetch, sleep = realSleep, say = t => process.stderr.write(`${t}\n`) } = {}) {
  let told = false, outOfReach = 0;
  for (;;) {
    let go;
    try { go = await ask(fetch, env, '/api/limiter/turn', { kind, key }); }
    catch (e) {
      if (e.fatal) { say(`GitHub write ${kind} refused: ${e.message} (limiter)`); return false; }
      if (!told) say(unreachable(kind, e).message);
      told = true; await sleep(backoff(++outOfReach, EVERY, FAR)); continue;
    }
    outOfReach = 0;
    if (go.go) return true;
    say(`GitHub write ${kind} waits for its turn from the limiter: ${go.error ?? 'the next try is later'}`);
    told = true; await sleep(Math.max(1000, Math.min(go.at ? go.at - Date.now() : EVERY, 60_000)));
  }
}

// How the write ended, told to the limiter. out: { code, err }.
export async function settleTurn(kind, key, out, { env = process.env, fetch = globalThis.fetch, sleep = realSleep } = {}) {
  for (let i = 0; i < 6; i++) { // the answer matters to the next turns: tried until the engine takes it
    try { await ask(fetch, env, '/api/limiter/settle', { kind, key, error: out.code === 0 ? null : String(out.err ?? '').slice(-2000) || `exit ${out.code}` }); break; }
    catch (e) { if (e.fatal) break; await sleep(EVERY); }
  }
}

// The limit of an agent session's guard (cell/receiver/outgoing.mjs): each write of `gh` and each push takes its turn from the engine's
// limiter. With no address or token in the environment the write is refused, and the words name the limiter.
export function agentLimit(env = process.env, { fetch = globalThis.fetch, sleep = realSleep, say = t => process.stderr.write(`${t}\n`) } = {}) {
  return {
    kind: (tool, args) => writeKind(tool, args),
    take: async (kind, key) => {
      if (!env[NAMES.url] || !env[NAMES.token]) return `GitHub write ${kind} did not take a turn from the limiter (no ${NAMES.url} or ${NAMES.token} in this session's environment), so it was not sent`;
      return (await takeTurn(kind, key, { env, fetch, sleep, say })) ? null : `GitHub write ${kind} did not take a turn from the limiter: the engine refused the limiter token`;
    },
    settle: (kind, key, out) => settleTurn(kind, key, out, { env, fetch, sleep }),
  };
}

// args: what the job typed after `gh`. Returns the exit code. Everything outside is a parameter, so a test runs it with fakes.
export async function main(args, { audit = spillAudit, cwd = process.cwd(), env = process.env, fetch = globalThis.fetch, sleep = realSleep, run = runReal, say = t => process.stderr.write(`${t}\n`), id = randomBytes(6).toString('hex') } = {}) {
  const real = realGh(env), kind = writeKind('gh', args);
  if (!real) { say('No real gh was found on this machine: every gh on the PATH is this wrapper, so it stops here.'); return 127; }
  if (!kind) return (await run(real, args, env)).code;
  if (!env[NAMES.url] || !env[NAMES.token]) {
    say(`GitHub write ${kind} (gh ${args.slice(0, 2).join(' ')}) is refused on this machine: it did not ask the engine's limiter for a turn (no ${NAMES.url} or ${NAMES.token} in this job's environment)`);
    return 1;
  }
  // A repository goes public only after Spillproof audited its exact commit (src/spillproof.mjs). On unless the config turned it off.
  const sw = env.OF_SPILLPROOF === 'off' ? null : publicSwitch('gh', args);
  const spill = d => ({ dir: d, command: env.OF_SPILLPROOF_CMD || 'spillproof', privateList: env.OF_SPILLPROOF_LIST || null });
  const where = sw && (sw.source ? join(cwd, sw.source) : cwd);
  if (sw) {
    if (sw.create && !sw.source) { say('Spillproof has no commit to audit for a new public repository: make it private, push the commit, then make it public.'); return 1; }
    const a = await audit({ ...spill(where), slug: sw.create ? null : sw.slug });
    if (!a.ok) { say(a.line); return 1; }
  }
  const key = `job:${env.OF_RUN ?? 'run'}:${id}`;
  if (!await takeTurn(kind, key, { env, fetch, sleep, say })) return 1;
  const out = await run(real, args, env);
  // Just after the switch, the repository is read once more. A sure find makes it private again and tells the owner.
  if (sw && out.code === 0) {
    const slug = sw.slug ?? args.find(a => /^[\w.-]+\/[\w.-]+$/.test(a));
    const b = await audit({ ...spill(where), again: true, ...(slug && { slug }) });
    if (b.found && slug) {
      await run(real, ['repo', 'edit', slug, '--visibility', 'private', '--accept-visibility-change-consequences'], env);
      say(`${b.line} ${slug} was made private again, and the owner is asked.`);
      try { await ask(fetch, env, '/api/spillproof/found', { slug, line: b.line }); } catch { /* the line above stands */ }
    }
  }
  await settleTurn(kind, key, out, { env, fetch, sleep });
  return out.code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main(process.argv.slice(2)));
export const SHIM_FILE = join(HERE, 'gh-shim.mjs');
