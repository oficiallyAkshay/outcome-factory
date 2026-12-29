// The turn of a GitHub write made outside the engine's own process. The session's guard (cell/receiver/outgoing.mjs) asks the engine for
// its turn from the one limiter (POST /api/limiter/turn) before a write of `gh` or a push, and tells it how the write ended
// (POST /api/limiter/settle). With the engine out of reach the write waits, says so on stderr and goes out when the engine is back.
// A session with no limiter address has its write refused, and the error names the limiter. Also here: the token those two routes take,
// and the address another machine reaches them at.
// The serving engine keeps its address and that token in a file beside its database (keepLimiter). A job runs in a process of its own,
// which outlives a restart of the engine, and a restart makes a new token: so the job process and the guard read the file at each use.
import { createHmac } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { unreachable, writeKind } from '../../src/github-write.mjs';
import { sleep as realSleep } from '../../src/time.mjs';
import { backoff } from '../../src/until.mjs';

const NAMES = { url: 'OF_LIMITER_URL', token: 'OF_LIMITER_TOKEN' };
const EVERY = 10_000; // how often a waiting write looks again: a pace the engine named is waited out; an engine out of reach is tried at first this often
const FAR = 300_000; // the longest wait between two tries of a limiter out of reach: the wait doubles up to this

// The token of a job: it opens only the limiter's two routes and POST /api/spillproof/found (src/api.mjs), never the rest of the API.
export const jobToken = apiToken => createHmac('sha256', String(apiToken)).update('limiter').digest('hex');

export const limiterFile = db => join(dirname(resolve(db)), 'limiter.json');

// Written by the serving engine once its API listens: { url, token, farUrl }. Readable by its owner only; one rename, so a reader never
// sees half of it. `token` is the job token, never the engine's own.
export function keepLimiter(file, { url, token, farUrl = null }) {
  const part = `${file}.${process.pid}.part`;
  rmSync(part, { force: true });
  writeFileSync(part, `${JSON.stringify({ url, token, farUrl })}\n`, { mode: 0o600 });
  renameSync(part, file);
}

export function readLimiter(file) {
  if (!file) return null;
  try { const l = JSON.parse(readFileSync(file, 'utf8')); return l?.url && l?.token ? l : null; } catch { return null; }
}

// Where a session's limiter is now: what its engine's file says, else what its environment was given at its start.
const limiterNow = env => readLimiter(env.OF_LIMITER_FILE) ?? { url: env[NAMES.url], token: env[NAMES.token] };

// The address the other machine's jobs reach the limiter at: its own setting `limiter.farUrl` (a private-network address, served on a
// port that has no Funnel), never webhooks.publicUrl. A port Funnel can open to the public internet (443, 8443, 10000) is refused.
export function farLimiterUrl(cfg) {
  const raw = cfg?.limiter?.farUrl;
  if (!raw) return null;
  let u; try { u = new URL(raw); } catch { return null; }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if ([443, 8443, 10000].includes(port)) return null;
  return String(raw).replace(/\/+$/, '');
}

// One call of the engine with the job's token.
export async function askEngine(path, body, { env = process.env, fetch = globalThis.fetch } = {}) {
  const at = limiterNow(env);
  const r = await fetch(`${at.url.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${at.token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (r.status === 401) throw Object.assign(new Error('the engine refused the limiter token'), { fatal: true });
  if (!r.ok) throw new Error(`the engine answered ${r.status}`);
  return r.json();
}

// The turn of one write: waits until the engine's limiter gives it. Returns false when the engine refused the token (said on `say`).
// enabled false (the config's `limiter.enabled`): the engine is still asked, so that a wait GitHub asked for holds, but a write goes
// on when the engine cannot be asked.
export async function takeTurn(kind, key, { env = process.env, fetch = globalThis.fetch, sleep = realSleep, say = t => process.stderr.write(`${t}\n`), enabled = true } = {}) {
  let told = false, outOfReach = 0, refused = 0;
  for (;;) {
    let go;
    try { go = await askEngine('/api/limiter/turn', { kind, key }, { env, fetch }); }
    catch (e) {
      if (!enabled) return true;
      // An engine that just restarted may answer before its file holds the new token: looked at again a few times.
      if (e.fatal && env.OF_LIMITER_FILE && ++refused <= 3) { await sleep(EVERY); continue; }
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
export async function settleTurn(kind, key, out, { env = process.env, fetch = globalThis.fetch, sleep = realSleep, enabled = true } = {}) {
  for (let i = 0; i < 6; i++) { // the answer matters to the next turns: tried until the engine takes it
    try { await askEngine('/api/limiter/settle', { kind, key, error: out.code === 0 ? null : String(out.err ?? '').slice(-2000) || `exit ${out.code}` }, { env, fetch }); break; }
    catch (e) { if (e.fatal || !enabled) break; await sleep(EVERY); }
  }
}

// The limit of an agent session's guard (cell/receiver/outgoing.mjs): each write of `gh` and each push takes its turn from the engine's
// limiter. With no address or token in the environment the write is refused, and the words name the limiter and its setting.
// enabled: the guard's settings file (adapters/agent/push-guard.mjs, limiterOn), never a variable of the session.
export function agentLimit(env = process.env, { fetch = globalThis.fetch, sleep = realSleep, say = t => process.stderr.write(`${t}\n`), enabled = true } = {}) {
  const known = () => { const at = limiterNow(env); return !!(at.url && at.token); };
  return {
    kind: (tool, args) => writeKind(tool, args),
    take: async (kind, key) => {
      if (!known()) return enabled ? `GitHub write ${kind} did not take a turn from the limiter (no ${NAMES.url} or ${NAMES.token} in this session's environment, and the setting limiter.enabled is on), so it was not sent` : null;
      return (await takeTurn(kind, key, { env, fetch, sleep, say, enabled })) ? null : `GitHub write ${kind} did not take a turn from the limiter: the engine refused the limiter token`;
    },
    settle: async (kind, key, out) => { if (known()) await settleTurn(kind, key, out, { env, fetch, sleep, enabled }); },
  };
}
