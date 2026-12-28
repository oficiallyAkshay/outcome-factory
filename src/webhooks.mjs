// `outcome-factory webhooks register`: makes the Linear and GitHub webhooks that feed /hooks/<source>, each with a
// secret. The secrets are kept beside the database (owner-only); serve reads them, and with webhooks registered the
// tracker pull and the GitHub reads are only a slow fallback. The public address is config (webhooks.publicUrl, or
// webhooks.githubUrl for one that reaches only the door of webhooks.port, src/hook-door.mjs); how it reaches this machine
// (a tunnel, a proxy) is install wiring, not the engine's.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { processKernel } from './github-process.mjs';
import { write, writeKind, refuseSkipped } from './github-write.mjs';
import { HOOK_EVENTS } from '../adapters/github.mjs';

const file = cfg => join(dirname(cfg.db), 'webhooks.json');
export function secrets(cfg) { try { return JSON.parse(readFileSync(file(cfg), 'utf8')); } catch { return null; } }

// A second register keeps the secrets it made before, so the webhooks already made still verify, and brings a webhook that is there
// up to date in place of a second one. GitHub's secret is saved first, so a stop in the middle leaves no webhook whose secret is lost; Linear's waits under a pending key until every team has its webhook, because its secret alone slows
// the tracker pull. A repository that refuses does not stop the others.
export async function register(cfg, { tracker, kernel = processKernel(), limiter = null, secret = () => randomBytes(32).toString('hex') } = {}) {
  const bare = u => u?.replace(/\/+$/, ''), base = bare(cfg.webhooks?.publicUrl), door = bare(cfg.webhooks?.githubUrl) ?? base;
  if (!door) throw new Error('set webhooks.publicUrl or webhooks.githubUrl in the config: the public address that reaches this engine');
  const s = { ...secrets(cfg) }, made = [];
  const toKernel = (_gh, args, opts) => kernel.gh(args, opts);
  const slugs = [...new Set(Object.values(cfg.adapters?.repos ?? {}).map(r => r.github).filter(Boolean))];
  const toLinear = !!(tracker?.webhook && base);
  if (slugs.length) s.github ??= secret();
  const save = () => { mkdirSync(dirname(cfg.db), { recursive: true }); writeFileSync(file(cfg), JSON.stringify(s), { mode: 0o600 }); };
  save();
  // The Linear secret waits under linearPending until every team has its webhook: a failure on one team still leaves the secret the made ones sign with, and the next run signs them all with it.
  if (toLinear) {
    const mine = s.linear ?? s.linearPending ?? secret();
    if (!s.linear) { s.linearPending = mine; save(); }
    await tracker.webhook(`${base}/hooks/linear`, mine);
    s.linear = mine; delete s.linearPending; save(); made.push('linear');
  }
  const url = `${door}/hooks/github`;
  const refused = [];
  for (const github of slugs) try {
    const path = `repos/${github}/hooks`, there = JSON.parse(String(await kernel.gh(['api', `${path}?per_page=100`]) || '[]'));
    const old = Array.isArray(there) ? there.find(h => h.config?.url === url) : null;
    const args = old ? ['api', `${path}/${old.id}`, '--method', 'PATCH', '--input', '-'] : ['api', path, '--method', 'POST', '--input', '-'];
    // The secret goes in on stdin: a command line shows in `ps`.
    // A write to GitHub takes its turn from the limiter through write() (src/github-write.mjs).
    await write(limiter, writeKind('gh', args), `hook:${github}`, () => refuseSkipped(toKernel)('gh', args, { input: JSON.stringify({ ...(!old && { name: 'web' }), active: true, config: { url, content_type: 'json', secret: s.github }, events: HOOK_EVENTS }) }));
    made.push(github);
  } catch (e) { refused.push(`${github}: ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`); }
  if (refused.length) throw Object.assign(new Error(`webhooks made for ${made.join(', ') || 'nothing'}; not made for ${refused.join('; ')}`), { made });
  return made;
}
