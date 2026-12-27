// What a job's environment gets so that its `gh` writes ask the engine's limiter (adapters/agent/gh-shim.mjs): a folder with a `gh`
// that runs the shim, first on PATH, and the limiter's address and its narrow token. The token opens only POST /api/limiter/turn and
// /settle (src/api.mjs), never the rest of the API.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { delimiter, join } from 'node:path';
import { SHIM_FILE } from './gh-shim.mjs';

export const jobToken = apiToken => createHmac('sha256', String(apiToken)).update('limiter').digest('hex');

// `folder`: a folder of the engine's own; `limiter`: { url, token } (token: the job token). Returns the variables to add to a job's env.
export function ghEnv({ folder, limiter, spillproof, env = process.env, node = process.execPath }) {
  if (!limiter?.url) return {};
  mkdirSync(folder, { recursive: true });
  const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
  writeFileSync(join(folder, 'gh'), `#!/bin/sh\nexec ${q(node)} --no-warnings ${q(SHIM_FILE)} "$@"\n`);
  chmodSync(join(folder, 'gh'), 0o755);
  return { OF_LIMITER_URL: limiter.url, OF_LIMITER_TOKEN: limiter.token, OF_GH_SHIM_DIR: folder, ...spillVars(spillproof), PATH: [folder, ...String(env.PATH ?? '').split(delimiter).filter(p => p && p !== folder)].join(delimiter) };
}

// The Spillproof setting of the config, as the variables the shim reads. On is the default: only `enabled: false` writes OF_SPILLPROOF=off.
export const spillVars = c => (c?.enabled === false ? { OF_SPILLPROOF: 'off' } : { ...(c?.command && { OF_SPILLPROOF_CMD: c.command }), ...(c?.privateList && { OF_SPILLPROOF_LIST: c.privateList }) });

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
