// The rule that a repository goes public only after Spillproof (a separate open-source tool from the same maker) audited its
// exact commit. A leaf: it imports only node built-ins, so the job's `gh` (adapters/agent/gh-shim.mjs) and the engine's own
// open-stream use the same rule. On by default; `spillproof.enabled: false` in the config turns it off, and off means off.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { resolve } from 'node:path';

export const SPILLPROOF_LINE = 'Spillproof is a separate open-source tool from the same maker: before a repository goes public it audits the exact commit for leaked secrets and private words. To turn it off, set "spillproof": { "enabled": false } in the config.';

// What the config says: on unless it says `enabled: false`. Absent or odd values keep it on.
export const spillproofOn = (cfg) => cfg?.enabled !== false;

const FIELD = new Set(['-f', '-F', '--field', '--raw-field']);
// The other `gh api` flags that take the next word as their value, so that word is never read as the path.
const VALUED = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '-p', '--preview', '--hostname', '--cache']);
// One side of repos/<owner>/<repo>: a name, or a placeholder `gh` fills from the current folder.
const PART = /^(?:[\w.-]+|\{(?:owner|repo)\}|:(?:owner|repo))$/;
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
  if (top === 'api') return apiSwitch(args.slice(1));
  return null;
}

// The same for `gh api`: its flags joined or apart, its path with or without a leading slash, the host or placeholders.
function apiSwitch(rest) {
  let method = null, input = false, raw = '';
  const fields = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    let m;
    if (a === '-X' || a === '--method') method = String(rest[++i] ?? '').toUpperCase();
    else if ((m = /^(?:-X=?|--method=)(.+)$/.exec(a))) method = m[1].toUpperCase();
    else if (FIELD.has(a)) fields.push(String(rest[++i] ?? ''));
    else if ((m = /^(?:-[fF]=?|--(?:raw-)?field=)(.+)$/s.exec(a))) fields.push(m[1]);
    else if (a === '--input') { input = true; i++; }
    else if (a.startsWith('--input=')) input = true;
    else if (VALUED.has(a)) i++;
    else if (!a.startsWith('-') && !raw) raw = a;
  }
  const path = raw.replace(/^https?:\/\/api\.github\.com/i, '').replace(/^\/+/, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const create = { slug: null, create: true, source: null };
  if (path === 'graphql') {
    const q = fields.find(f => /^query=/.test(f) && /\bmutation\b/.test(f) && /visibility\s*:\s*PUBLIC/i.test(f));
    return q ? (/\bcreateRepository\b/.test(q) ? create : { slug: null, create: false, source: null }) : null;
  }
  const verb = method ?? (fields.length || input ? 'POST' : 'GET');
  // A new repository through the API has no commit to audit, and it is public unless the call says it is not.
  if (verb === 'POST' && /^(user\/repos|orgs\/[^/]+\/repos|repos\/[^/]+\/[^/]+\/generate)$/.test(path)) {
    return !input && fields.some(f => /^(private=true|visibility=(private|internal))$/i.test(f)) ? null : create;
  }
  const [top, owner, name, ...more] = path.split('/');
  if (verb !== 'PATCH' || top !== 'repos' || more.length || !PART.test(owner ?? '') || !PART.test(name ?? '')) return null;
  // A body read from a file or the pipe cannot be read here: it counts as a possible switch.
  if (!input && !fields.some(f => /^visibility=public$/i.test(f) || /^private=false$/i.test(f))) return null;
  return { slug: slugOf(`${owner}/${name}`), create: false, source: null };
}

const sh = (run, cmd, args, o) => run(cmd, args, o).then(out => ({ ok: true, out: String(out?.stdout ?? out ?? '') }), e => ({ ok: false, code: e?.code, out: String(e?.stdout ?? ''), err: String(e?.stderr || e?.message || '') }));
const defaultRun = (cmd, args, o = {}) => new Promise((res, rej) => execFile(cmd, args, { timeout: 300_000, maxBuffer: 16 << 20, ...o }, (e, stdout, stderr) => (e ? rej(Object.assign(e, { stdout, stderr })) : res({ stdout, stderr }))));

// Why an audit could not run: the part Spillproof says it could not read, else its first error line that is not progress.
const why = r => r.out.split('\n').find(l => l.startsWith('not read\t'))?.replace(/\t/g, ' ') ?? r.err.split('\n').find(l => l && !l.startsWith('spillproof audit: ')) ?? '';
// Spillproof takes a private list from a command that prints it.
const listCommand = file => `cat -- '${resolve(file).replaceAll("'", "'\\''")}'`;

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
  // `--audit <folder>` reads the files and all history: exit 0 clean, 1 finds, 2 a part could not be read.
  const r = await sh(run, command, ['--audit', resolve(dir)], { cwd: dir, ...(privateList && { env: { ...process.env, SPILLPROOF_PRIVATE_LIST_COMMAND: listCommand(privateList) } }) });
  if (r.ok) return { ok: true, sha };
  if (r.code === 1) return { ok: false, sha, found: true, line: `Spillproof found a leak in commit ${sha.slice(0, 12)}: remove it from the commit and its history, then try again.` };
  return { ok: false, sha, line: `Spillproof could not run (${why(r).slice(0, 120) || `exit ${r.code}`}): install it or fix what it names, then try again; or turn it off with "spillproof": { "enabled": false }.` };
}
