// `outcome-factory webhooks register`: makes the Linear and GitHub webhooks that feed /hooks/<source>, each with a
// secret. The secrets are kept beside the database (owner-only); serve reads them, and with webhooks registered the
// tracker pull is only a slow fallback. The public address is config (webhooks.publicUrl); how it reaches this
// machine (a tunnel, a proxy) is install wiring, not the engine's.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { processKernel } from './github-process.mjs';
import { write, refuseSkipped } from './github-write.mjs';

const file = cfg => join(dirname(cfg.db), 'webhooks.json');
export function secrets(cfg) { try { return JSON.parse(readFileSync(file(cfg), 'utf8')); } catch { return null; } }

// A second register keeps the secrets it made before, so the webhooks already made still verify.
export async function register(cfg, { tracker, kernel = processKernel(), limiter = null, secret = () => randomBytes(32).toString('hex') } = {}) {
  const base = cfg.webhooks?.publicUrl?.replace(/\/+$/, '');
  if (!base) throw new Error('set webhooks.publicUrl in the config: the public address that reaches this engine');
  const s = { ...secrets(cfg) }, made = [];
  const toKernel = (_gh, args, opts) => kernel.gh(args, opts);
  if (tracker?.webhook) { s.linear ??= secret(); await tracker.webhook(`${base}/hooks/linear`, s.linear); made.push('linear'); }
  for (const { github } of Object.values(cfg.adapters?.repos ?? {})) {
    if (!github) continue;
    s.github ??= secret();
    // The secret goes in on stdin: a command line shows in `ps`.
    // A write to GitHub takes its turn from the limiter through write() (src/github-write.mjs).
    await write(limiter, 'api.post', `hook:${github}`, () => refuseSkipped(toKernel)('gh', ['api', `repos/${github}/hooks`, '--method', 'POST', '--input', '-'], { input: JSON.stringify({ name: 'web', config: { url: `${base}/hooks/github`, content_type: 'json', secret: s.github }, events: ['pull_request', 'workflow_run', 'release'] }) }));
    made.push(github);
  }
  mkdirSync(dirname(cfg.db), { recursive: true });
  writeFileSync(file(cfg), JSON.stringify(s), { mode: 0o600 });
  return made;
}
