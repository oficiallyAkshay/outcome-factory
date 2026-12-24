// The rule that a repository goes public only after Spillproof (a separate open-source tool from the same maker) audited its
// exact commit. A leaf: it imports only node built-ins, so the job's `gh` (adapters/agent/gh-shim.mjs) and the engine's own
// open-stream use the same rule. On by default; `spillproof.enabled: false` in the config turns it off, and off means off.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';

export const SPILLPROOF_LINE = 'Spillproof is a separate open-source tool from the same maker: before a repository goes public it audits the exact commit for leaked secrets and private words. To turn it off, set "spillproof": { "enabled": false } in the config.';

// What the config says: on unless it says `enabled: false`. Absent or odd values keep it on.
export const spillproofOn = (cfg) => cfg?.enabled !== false;

const FIELD = new Set(['-f', '-F', '--field', '--raw-field']);
const slugOf = (s) => (/^[\w.-]+\/[\w.-]+$/.test(s ?? '') ? s : null);

// A command that makes a repository public: { slug, create, source } or null. A new one (`repo create --public`) names the folder
// it is made from with --source; a switch (`repo edit --visibility public`, a PATCH of the repository with visibility=public or
// private=false, a GraphQL mutation with PUBLIC) names the repository, or none (the current folder's).
export function publicSwitch(cmd, args = []) {
  if (cmd !== 'gh') return null;
  const [top, sub] = args;
  if (top === 'repo' && sub === 'create') {
    if (!args.includes('--public')) return null;
    const src = args.find(a => a.startsWith('--source='))?.slice(9) ?? (args.includes('--source') ? args[args.indexOf('--source') + 1] : null);
    return { slug: slugOf(args.slice(2).find(a => !a.startsWith('-'))), create: true, source: src ?? null };
  }
  if (top === 'repo' && sub === 'edit') {
    const i = args.findIndex(a => a === '--visibility' || a.startsWith('--visibility='));
    if (i < 0) return null;
    const v = args[i].includes('=') ? args[i].split('=')[1] : args[i + 1];
    if (String(v).toLowerCase() !== 'public') return null;
    return { slug: slugOf(args.slice(2).find(a => !a.startsWith('-') && a !== v)), create: false, source: null };
  }
  if (top === 'api') {
    const rest = args.slice(1), path = rest.find(a => !a.startsWith('-') && (a === 'graphql' || a.includes('/'))) ?? '';
    let method = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '-X' || rest[i] === '--method') { method = String(rest[i + 1]).toUpperCase(); break; }
      if (/^(-X|--method=)./.test(rest[i])) { method = rest[i].replace(/^(-X|--method=)/, '').toUpperCase(); break; }
    }
    const fields = []; let input = false;
    for (let i = 0; i < rest.length; i++) {
      if (FIELD.has(rest[i])) fields.push(String(rest[++i] ?? ''));
      else if (/^--(field|raw-field)=/.test(rest[i])) fields.push(rest[i].split('=').slice(1).join('='));
      else if (rest[i] === '--input' || rest[i].startsWith('--input=')) input = true;
    }
    if (path === 'graphql') return fields.some(f => /^query=/.test(f) && /\bmutation\b/.test(f) && /visibility\s*:\s*PUBLIC/i.test(f)) ? { slug: null, create: false, source: null } : null;
    const m = /^repos\/([\w.-]+\/[\w.-]+)$/.exec(path);
    if (!m || (method ?? (fields.length ? 'POST' : 'GET')) !== 'PATCH') return null;
    // A body read from a file or the pipe cannot be read here: it counts as a possible switch.
    if (input || fields.some(f => /^visibility=public$/i.test(f) || /^private=false$/i.test(f))) return { slug: m[1], create: false, source: null };
  }
  return null;
}

const sh = (run, cmd, args, o) => run(cmd, args, o).then(out => ({ ok: true, out: String(out?.stdout ?? out ?? '') }), e => ({ ok: false, code: e?.code, err: String(e?.stderr || e?.message || '') }));
const defaultRun = (cmd, args, o = {}) => new Promise((res, rej) => execFile(cmd, args, { timeout: 300_000, maxBuffer: 16 << 20, ...o }, (e, stdout, stderr) => (e ? rej(Object.assign(e, { stderr })) : res({ stdout, stderr }))));

// The full audit of the exact commit at HEAD of `dir` (origin's head after a fetch with `again`), with the private list when one is
// set. Returns { ok: true, sha } or { ok: false, line, found? }: `line` is the one sentence that says what to do. A find and an
// audit that cannot run both stop the switch; only `found` is a sure find.
export async function audit({ dir, command = 'spillproof', privateList = null, slug = null, run = defaultRun, again = false } = {}) {
  const git = (...a) => sh(run, 'git', ['-C', dir, ...a], {});
  if (slug) {
    const o = await git('remote', 'get-url', 'origin');
    const at = o.ok ? o.out.trim().replace(/^.*github\.com[:/]/, '').replace(/\.git$/, '').toLowerCase() : null;
    if (at !== slug.toLowerCase()) return { ok: false, line: `Spillproof cannot audit ${slug} from this folder: run the command in a checkout of ${slug}, then it runs the audit first.` };
  }
  if (again) await git('fetch', '-q', 'origin');
  const head = await git('rev-parse', again ? 'origin/HEAD' : 'HEAD');
  const sha = head.ok ? head.out.trim() : '';
  if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, line: 'Spillproof cannot find the commit to audit in this folder: make a commit, then try again.' };
  if (privateList) { try { statSync(privateList); } catch { return { ok: false, line: `The private list ${privateList} cannot be read: fix the path in the config, then try again.` }; } }
  const r = await sh(run, command, ['audit', '--commit', sha, ...(privateList ? ['--private-list', privateList] : [])], { cwd: dir });
  if (r.ok) return { ok: true, sha };
  if (r.code === 1) return { ok: false, sha, found: true, line: `Spillproof found a leak in commit ${sha.slice(0, 12)}: remove it from the commit and its history, then try again.` };
  return { ok: false, sha, line: `Spillproof could not run (${String(r.err).split('\n')[0].slice(0, 120) || `exit ${r.code}`}): install it with the engine's setup, then try again; or turn it off with "spillproof": { "enabled": false }.` };
}
