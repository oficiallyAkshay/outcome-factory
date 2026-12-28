// Every write to GitHub takes a turn from the kernel limiter (src/limiter.mjs) through ONE function, `write`. A leaf: it imports no
// engine file. `writeKind` names the kind of a gh or git command that writes (null for a read). `refuseSkipped` wraps a command
// runner so that a write which did not go through `write` is refused, and its error names the limiter.
//
// The limiter it is given is { hold(kind, key, { paced }) -> Error|null, settle(kind, key, error|null) -> Error|null } (src/pr-limit.mjs
// builds it from the engine database). With none (a tool that has no database) the write still goes through `write`, which marks it.
import { AsyncLocalStorage } from 'node:async_hooks';

const inWrite = new AsyncLocalStorage();

const FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const METHOD_FLAGS = new Set(['-X', '--method']);
const WRITE_SUBS = {
  pr: ['create', 'edit', 'close', 'merge', 'ready', 'comment', 'reopen', 'review', 'lock', 'unlock', 'update-branch'],
  issue: ['create', 'edit', 'close', 'comment', 'reopen', 'delete', 'transfer', 'pin', 'unpin', 'lock', 'unlock', 'develop'],
  release: ['create', 'edit', 'delete', 'upload', 'delete-asset'],
  workflow: ['run', 'enable', 'disable'],
  run: ['rerun', 'cancel', 'delete'],
  repo: ['create', 'edit', 'delete', 'rename', 'archive', 'unarchive', 'fork', 'sync', 'set-default'],
  label: ['create', 'edit', 'delete', 'clone'],
  secret: ['set', 'delete'], variable: ['set', 'delete'], gist: ['create', 'edit', 'delete', 'rename'], cache: ['delete'],
  ruleset: [], project: ['create', 'edit', 'delete', 'close', 'copy', 'item-add', 'item-create', 'item-edit', 'item-delete', 'item-archive'],
};

// The kind of write an `api` call is, from its method and path: the kinds that have a pace of their own are named, the rest are api.<method>.
function apiKind(args) {
  const rest = args.slice(1);
  let method = null, fields = false, mutation = false, path = '';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (METHOD_FLAGS.has(a)) method = String(rest[++i] ?? '').toUpperCase();
    else if (FIELD_FLAGS.has(a)) { fields = true; const v = String(rest[++i] ?? ''); if (/^query=/.test(v) && /\bmutation\b/.test(v)) mutation = true; }
    else if (/^--(method|field|raw-field|input)=/.test(a) || /^-[XfF]./.test(a)) { fields = true; if (/^(-[fF]=?|--(raw-)?field=)query=[^]*\bmutation\b/.test(a)) mutation = true; if (/^(--method=|-X)/.test(a)) { method = a.replace(/^(--method=|-X)/, '').toUpperCase(); fields = false; } }
    else if (!a.startsWith('-') && !path) path = a;
  }
  if (path === 'graphql') return mutation ? 'graphql.mutation' : null;
  const m = method ?? (fields ? 'POST' : 'GET');
  if (m === 'GET' || m === 'HEAD') return null;
  if (/\/pulls\/\d+\/merge$/.test(path)) return 'pr.merge';
  if (/\/pulls\/\d+\/update-branch$/.test(path)) return 'pr.update';
  if (/\/statuses\/[^/]+$/.test(path)) return 'status';
  if (m === 'DELETE' && /\/git\/refs\//.test(path)) return 'branch.delete';
  if (/\/(issues|pulls)\/\d+\/comments/.test(path)) return 'comment';
  return `api.${m.toLowerCase()}`;
}

// The kind of write a command is: 'pr.new', 'pr.merge', 'status', 'git.push' and the like; null for a read.
export function writeKind(cmd, args = []) {
  if (cmd === 'git') { let i = 0; while (args[i] === '-C' || args[i] === '-c') i += 2; return args[i] === 'push' ? 'git.push' : null; } // git -C <dir> push
  if (cmd !== 'gh') return null;
  const [top, sub] = args;
  if (top === 'api') return apiKind(args);
  if (top === 'pr' && sub === 'create') return 'pr.new';
  const subs = WRITE_SUBS[top];
  if (!subs || !subs.includes(sub)) return null;
  if (top === 'pr' && sub === 'merge') return 'pr.merge';
  return `${top}.${sub}`;
}

// The error of a write that skipped the limiter: it names the limiter and the one function that takes a turn.
export const skipped = (kind, cmd, args) => Object.assign(new Error(`GitHub write ${kind} (${cmd} ${args.slice(0, 2).join(' ')}) did not take a turn from the limiter (src/limiter.mjs): send it through write() of src/github-write.mjs`), { kind: 'fatal', skippedLimiter: true });

// A command runner that refuses a GitHub write made outside `write`, or inside the write of another kind.
export const refuseSkipped = run => (cmd, args, ...rest) => {
  const kind = writeKind(cmd, args);
  if (kind && inWrite.getStore() !== kind) return Promise.reject(skipped(kind, cmd, args));
  return run(cmd, args, ...rest);
};

// The one function: take this write's turn, run it, settle with its result. `key` names the write, so a held step that tries again
// finds the turn it was given. paced: false is a write that takes no turn of its own (an update of what is there); a shared wait still
// holds it. taken: the caller took the turn already (the pull request step holds a new one before its note work, src/steps.mjs).
export async function write(limiter, kind, key, fn, { paced = true, taken = false } = {}) {
  const own = limiter && !taken;
  if (own) {
    let held;
    try { held = limiter.hold(kind, key, { paced }); }
    catch (e) { throw unreachable(kind, e); } // the limiter or its database cannot be reached: no write is made, the step waits and says why
    if (held) throw held;
  }
  let out;
  try { out = await inWrite.run(kind, fn); }
  catch (e) {
    if (!own) throw e;
    let held = null;
    try { held = limiter.settle(kind, key, e); } catch { /* the turn stays open until it is given back */ }
    throw held ?? e;
  }
  if (own) { try { limiter.settle(kind, key, null); } catch { /* the write went out: it is never made again for want of the answer */ } }
  return out;
}

// The error of a write whose limiter cannot be reached: it names the limiter and the cause, and is a passing fault (the runner waits
// with a growing back-off and charges the step no try).
export const unreachable = (kind, e) => Object.assign(new Error(`GitHub write ${kind} waits for the limiter: it cannot be reached (${String(e?.message ?? e).split('\n')[0].slice(0, 200)}); it goes out when the limiter is back`), { kind: 'transient', limiterDown: true, github: true });
