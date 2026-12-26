// Opens a work stream for a new repository in one step (`outcome-factory open-stream <name>`, docs/filing.md): seeds the repository
// from seed/, sets auto-merge and branch protection on the gate, clones it where the engine keeps repositories, makes the repo: and
// stream: labels in the tracker team, and adds the repository, its lane and its remote-cell entry to the config. Each step reads
// what is there first and adds only what is missing, so a second run changes nothing and no step removes anything. What a person
// or another repository must still do comes back as `todo`.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './schema.mjs';
import { exec } from '../adapters/exec.mjs';
import { processKernel } from './github-process.mjs';
import { write, writeKind, refuseSkipped } from './github-write.mjs';
import { audit, spillproofOn } from './spillproof.mjs';
import { takesAddress, cellCmd } from './burst.mjs';

export const SEED = join(dirname(fileURLToPath(import.meta.url)), '..', 'seed');
export const GATE = 'gate';
const GITHUB_ACTIONS_APP = 15368;
const NAME = /^[A-Za-z0-9_.-]+$/;
const who = { GIT_AUTHOR_NAME: 'Outcome Factory', GIT_AUTHOR_EMAIL: 'noreply@outcome-factory.invalid', GIT_COMMITTER_NAME: 'Outcome Factory', GIT_COMMITTER_EMAIL: 'noreply@outcome-factory.invalid' };

const filesOf = (dir, at = '') => readdirSync(join(dir, at)).flatMap(f => (statSync(join(dir, at, f)).isDirectory() ? filesOf(dir, join(at, f)) : [join(at, f)]));

// The lane entry of a stream: a lane of the repository when the install routes by repository (or has no keyed lane), else a lane by label.
export function laneFor(lanes, id, name, slots) {
  const key = lanes.find(l => !l.catchAll && l.key)?.key;
  return key && key !== 'repo' ? { id, slots } : { id, key: 'repo', values: [name], slots, mode: 'live' };
}

// What the config gains for the stream, as a changed copy: { raw, notes } (notes: one line for each addition, none when all is there).
export function addToConfig(raw, { name, id, slug, path, slots, isPublic }) {
  const out = structuredClone(raw), notes = [], a = (out.adapters ??= {});
  const at = (a.repos ??= {})[name];
  if (!at) { a.repos[name] = { path, github: slug }; notes.push(`adapters.repos.${name}`); }
  else if (at.github !== slug) throw new Error(`adapters.repos already has ${name}, for ${at.github}: nothing is changed`);
  const lanes = (out.lanes ??= [{ id: 'main', catchAll: true, slots: 2 }]), lane = lanes.find(l => l.id === id);
  if (!lane) { const at = lanes.findIndex(l => l.catchAll); lanes.splice(at < 0 ? lanes.length : at, 0, laneFor(lanes, id, name, slots)); notes.push(`lane ${id}`); }
  else if (lane.key === 'repo' && !(lane.values ?? []).includes(name)) { lane.values = [...(lane.values ?? []), name]; notes.push(`lane ${id} takes ${name}`); }
  const far = a.agent?.remoteSlots; // a command that takes an address reads no list (src/burst.mjs takesAddress)
  if (far && !takesAddress(far.cmd) && !isPublic && !(far.repos ?? []).includes(name)) { far.repos = [...(far.repos ?? []), name]; notes.push('adapters.agent.remoteSlots.repos'); }
  return { raw: out, notes };
}

export async function openStream({ name, stream, github, dir, config, tracker = null, run = exec, kernel = processKernel(), slots = 1, isPublic = false, limiter = null, spillproof = {}, audited = audit } = {}) {
  const guardPublic = isPublic && spillproofOn(spillproof); // a new public repository is made private, audited with its first commit, then switched
  if (!NAME.test(name ?? '')) throw new Error('give the repository name, for example: outcome-factory open-stream my-app');
  const id = stream ?? name, file = resolve(config), base = dirname(file), raw = JSON.parse(readFileSync(file, 'utf8')), repos = raw.adapters?.repos ?? {};
  const first = Object.values(repos)[0];
  const owner = github?.split('/')[0] ?? (raw.adapters?.github?.repo ?? first?.github)?.split('/')[0];
  if (!owner) throw new Error('the config names no GitHub owner: pass --github <owner>');
  const slug = github?.includes('/') ? github : `${owner}/${name}`;
  const clones = resolve(dir ?? (first?.path ? dirname(resolve(base, first.path)) : join(base, 'repos')));
  const path = repos[name]?.path ? resolve(base, repos[name].path) : join(clones, name), rows = [], todo = [];
  const row = (step, status, text) => rows.push({ step, status, text });
  // Every write to GitHub takes its turn from the limiter through write() (src/github-write.mjs); a write that goes round it is refused.
  // gh goes through the GitHub kernel with the login (setting up a repository is the owner's right); run makes the git calls.
  const guarded = refuseSkipped((cmd, args, o) => (cmd === 'gh' ? kernel.gh(args, { ...o, own: true }) : run(cmd, args, o)));
  const gh = (args, o = {}) => { const kind = writeKind('gh', args); const go = () => guarded('gh', args, { timeout: 120_000, ...o }); return kind ? write(limiter, kind, `open-stream:${slug}:${args.join(' ')}`, go) : go(); };
  const git = (...args) => { const kind = writeKind('git', args); const go = () => guarded('git', ['-C', path, ...args], { timeout: 120_000, env: who }); return kind ? write(limiter, kind, `open-stream:${slug}:${args.join(' ')}`, go) : go(); };
  const step = async (label, fn) => { try { await fn(); } catch (e) { row(label, 'not done', String(e.message ?? e).split('\n')[0].slice(0, 200)); } };

  let branch = 'main';
  await step('repository', async () => {
    let seen;
    try { seen = (await gh(['repo', 'view', slug, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'])).trim(); }
    catch (e) { if (!/could not resolve|not found|404/i.test(String(e.message))) throw e; seen = null; }
    if (seen === null) { await gh(['repo', 'create', slug, isPublic && !guardPublic ? '--public' : '--private']); row('repository', 'done', `${slug} made${isPublic && !guardPublic ? '' : ', private'}`); }
    else row('repository', 'already', `${slug} exists`);
    if (seen) branch = seen;
  });
  if (rows.some(r => r.status === 'not done')) return { rows, todo, slug, path, ok: false };

  await step('clone', async () => {
    if (existsSync(join(path, '.git'))) return row('clone', 'already', path);
    mkdirSync(dirname(path), { recursive: true });
    await gh(['repo', 'clone', slug, path]);
    row('clone', 'done', path);
  });

  // The seed adds each file the repository lacks and never replaces one.
  await step('seed', async () => {
    const add = filesOf(SEED).filter(f => !existsSync(join(path, f)));
    if (!add.length) return row('seed', 'already', 'rules file, ignore list and gate check are there');
    for (const f of add) { mkdirSync(dirname(join(path, f)), { recursive: true }); copyFileSync(join(SEED, f), join(path, f)); }
    let born = true;
    try { await git('rev-parse', '--verify', 'HEAD'); } catch { born = false; }
    if (!born) await git('checkout', '-B', branch);
    await git('add', '--', ...add);
    await git('commit', '-q', '-m', 'Seed the rules file, ignore list and gate check');
    await git('push', 'origin', `HEAD:refs/heads/${branch}`);
    row('seed', 'done', `${add.join(', ')} pushed to ${branch}`);
  });

  await step('auto-merge', async () => {
    if ((await gh(['api', `repos/${slug}`, '--jq', '.allow_auto_merge'])).trim() === 'true') return row('auto-merge', 'already', 'on');
    await gh(['api', '-X', 'PATCH', `repos/${slug}`, '-F', 'allow_auto_merge=true']);
    row('auto-merge', 'done', 'on');
  });
  // Protection is made only when the branch has none; a branch with its own rules gets the gate added and loses nothing.
  await step('protection', async () => {
    const api = `repos/${slug}/branches/${branch}/protection`;
    let have = null;
    try { have = JSON.parse(await gh(['api', `${api}/required_status_checks`])); }
    catch (e) { if (!/not protected/i.test(String(e.message))) throw new Error(/not enabled/i.test(String(e.message)) ? `${branch} is protected with no required check: add ${GATE} by hand` : e.message); }
    const names = have ? [...(have.contexts ?? []), ...(have.checks ?? []).map(c => c.context)] : [];
    if (names.includes(GATE)) return row('protection', 'already', `${branch} requires ${GATE}`);
    const checks = [...(have?.checks ?? []), { context: GATE, app_id: GITHUB_ACTIONS_APP }];
    if (have) await gh(['api', '-X', 'PATCH', `${api}/required_status_checks`, '--input', '-'], { input: JSON.stringify({ strict: have.strict ?? false, checks }) });
    else await gh(['api', '-X', 'PUT', api, '--input', '-'], { input: JSON.stringify({ required_status_checks: { strict: false, checks }, enforce_admins: false, required_pull_request_reviews: null, restrictions: null }) });
    row('protection', 'done', `${branch} requires ${GATE}`);
  });

  // The switch to public: Spillproof audits the exact commit first; a find, or an audit that cannot run, stops it with one line.
  await step('public', async () => {
    if (!guardPublic) return;
    const a = await audited({ dir: path, slug, command: spillproof.command || 'spillproof', privateList: spillproof.privateList || null });
    if (!a.ok) { todo.push(a.line); return row('public', 'not done', a.line); }
    await gh(['repo', 'edit', slug, '--visibility', 'public', '--accept-visibility-change-consequences']);
    row('public', 'done', `${slug} is public after Spillproof audited ${a.sha.slice(0, 12)}`);
  });

  await step('labels', async () => {
    if (!tracker?.makeLabel || !tracker.labels) { todo.push(`Make the labels repo:${name} and stream:${id} in the tracker team: this tracker has no label call.`); return row('labels', 'skipped', 'the tracker keeps no labels the engine can make'); }
    const { team, labels } = await tracker.labels(), have = new Set(labels.map(l => l.toLowerCase())), made = [];
    for (const n of [`repo:${name}`, `stream:${id}`].filter(n => !have.has(n.toLowerCase()))) { await tracker.makeLabel(n); made.push(n); }
    row('labels', made.length ? 'done' : 'already', made.length ? `${made.join(', ')} made in team ${team}` : `repo:${name} and stream:${id} are in team ${team}`);
  });

  await step('config', async () => {
    const { raw: next, notes } = addToConfig(raw, { name, id, slug, path, slots, isPublic });
    if (!notes.length) return row('config', 'already', takesAddress(raw.adapters?.agent?.remoteSlots?.cmd) ? 'the repository and its lane are there' : 'the repository, its lane and its remote-cell entry are there');
    const faults = validate('config', next);
    if (faults.length) throw new Error(`the changed config would not load: ${faults[0].path} ${faults[0].message}`);
    writeFileSync(`${file}.before-${name}`, readFileSync(file)); // the config as it was
    writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    row('config', 'done', `added ${notes.join(', ')}; the old file is ${file}.before-${name}`);
  });

  // A command that takes an address needs no list, for the other machine (far) and for the cells each on its own.
  const { remoteSlots: far, burst } = raw.adapters?.agent ?? {}, listed = far && !takesAddress(far.cmd), cells = burst && takesAddress(cellCmd(burst, far?.cmd));
  if (listed && !isPublic) todo.push(`Add ${name} to the job service's repository list, in the job service's own repository. Until then every remote job of this stream is refused${cells ? ' on the other machine; a Railway cell needs no list' : ', on the other machine and on Railway'}.`);
  if (listed && isPublic) todo.push(`${name} is public, so it is not in remoteSlots.repos: its runs ${cells ? 'never go to the other machine' : 'stay on this machine'}.`);
  return { rows, todo, slug, path, ok: !rows.some(r => r.status === 'not done') };
}

export function openStreamText({ rows, todo, ok }) {
  return [...rows.map(r => `${r.status.padEnd(8)} ${r.step}  ${r.text}`), ...todo.map(t => `todo     ${t}`), ok ? 'the stream is open' : 'not finished: fix each "not done" row and run the same command again'].join('\n');
}
