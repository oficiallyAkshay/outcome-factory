// The code readers of the typed proof sources (src/proof-select.mjs holds the selector grammar): the text each source type gives, then
// the number its selector takes from it. No agent session is started for a typed source.
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, basename, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTree } from '../adapters/exec.mjs';
import { http } from '../adapters/outbound.mjs';
import { processKernel, asksWho } from './github-process.mjs';
import { OPTION_REFUSED, SOURCE_PENDING } from './option-refused.mjs';
import { selectFault, selectValue, selectItems } from './proof-select.mjs';
import { meets, valueOf, NOT_LANDED } from './proof-typed.mjs';

// The text of each source type, as the selector reads it. `ctx`: run (gh), fetch, read, shell, slug (a repository name to owner/name),
// adapters.boardQuery and adapters.metric (the providers the engine has). A reader throws with the reason it cannot read the source.
const gh = (ctx, path) => ctx.gh(path);
// GitHub names a workflow by its file name (or number), never by the name inside the file: a bare name is the file name without its extension.
export const workflowFile = w => (/\.ya?ml$/i.test(w) || /^\d+$/.test(w) ? w : `${w}.yml`);
function repoOf(ctx, s) {
  const slug = s.repo.includes('/') ? s.repo : ctx.slug?.(s.repo);
  if (!slug) throw new Error(`the repository "${s.repo}" is not one this engine can name as owner/name`);
  return slug;
}
export const READERS = {
  'pull-request': (s, ctx) => gh(ctx, `repos/${repoOf(ctx, s)}/pulls/${s.number}`),
  'ci-check': (s, ctx) => gh(ctx, `repos/${repoOf(ctx, s)}/actions/workflows/${encodeURIComponent(workflowFile(s.workflow))}/runs?branch=${encodeURIComponent(s.branch)}&status=completed&per_page=1`),
  'github-query': (s, ctx) => gh(ctx, s.repo ? `repos/${repoOf(ctx, s)}/${s.query.replace(/^\//, '')}` : `users/${s.owner}/${s.query.replace(/^\//, '')}`),
  'web-page': async (s, ctx) => {
    const r = await ctx.fetch(s.url);
    if (!r.ok) throw new Error(`the page answered ${r.status}`);
    return r.text();
  },
  file: (s, ctx) => ctx.read(s.path),
  command: (s, ctx) => ctx.shell(s.command, ctx.sink),
  'board-query': async (s, ctx) => {
    if (!ctx.boardQuery) throw new Error('this engine has no board reader for a board-query');
    return ctx.boardQuery(s.query);
  },
  metric: async (s, ctx) => {
    if (!ctx.metric) throw new Error(`this engine has no reader for the metric provider "${s.provider}"`);
    return ctx.metric(s.provider, s.name);
  },
};

export const CODE_TIMEOUT = 60_000;
// A command source may walk many pull requests or branches with one call each, and passed 60 s on the engine Mac: it reads for five minutes.
export const COMMAND_TIMEOUT = 5 * 60_000;
// A command source that names `outcome-factory` (or `of`) runs this engine's own copy, not the first one on the shell's PATH: an older
// copy there does not know a newer option and ends with a parse error. The shims sit first on the PATH of the command.
const OWN_BIN = fileURLToPath(new URL('../bin/of.mjs', import.meta.url));
// The folder can outlive its files (the system sweeps old temporary files): a missing shim means the older copy on the PATH answers.
const NAMES = ['outcome-factory', 'of'];
const TAR_SHIM = `#!/bin/sh
me=$(dirname "$0")
real=$(PATH=$(printf %s "$PATH" | tr ':' '\\n' | grep -vxF "$me" | paste -sd: -) command -v tar)
if "$real" --version 2>/dev/null | grep -q bsdtar; then
  for a in "$@"; do shift; case "$a" in --wildcards|--no-wildcards) ;; *) set -- "$@" "$a" ;; esac; done
fi
exec "$real" "$@"
`;
// A command runs from the home folder, which is no repository: a bare git command there ends "not a git repository". The shim runs git in a
// checkout of this engine then, and only then: in any other folder the real git answers unchanged (a folder that is no repository fails), and a
// command that changes into another repository first reads that one. The engine installed from its package holds no .git, so the first of
// these that is a repository answers: its own folder, then the managed checkout. With none, git fails and the proof stays unread: an unread
// proof is right, a number from another repository is not.
const ENGINE_ROOT = fileURLToPath(new URL('..', import.meta.url));
export const engineCheckouts = (home = homedir()) => [ENGINE_ROOT, join(home, '.outcome-factory', 'repos', 'outcome-factory')];
// The configured repository folder that is the engine's own: the one named like the engine's managed checkout.
export const engineConfigured = (checkouts = []) => checkouts.filter(c => basename(c) === 'outcome-factory');
const shq = s => `'${s.replace(/'/g, `'\\''`)}'`;
const homeOf = home => { try { return realpathSync(home); } catch { return home; } };
export const GIT_SHIM = (roots, home = homedir()) => `#!/bin/sh
me=$(dirname "$0")
real=$(PATH=$(printf %s "$PATH" | tr ':' '\\n' | grep -vxF "$me" | paste -sd: -) command -v git)
[ "$(pwd -P)" = ${shq(homeOf(home))} ] || exec "$real" "$@"
if "$real" rev-parse --git-dir >/dev/null 2>&1; then exec "$real" "$@"; fi
for d in ${roots.map(shq).join(' ')}; do
  if "$real" -C "$d" rev-parse --git-dir >/dev/null 2>&1; then exec "$real" -C "$d" "$@"; fi
done
exec "$real" "$@"
`;
// The command runs from the home folder, so `node tests/x.mjs` or `node bin/of.mjs` cannot find its script there and node ends with a module-not-found
// error. The shim looks for a relative script that is missing in the current folder in the engine's folders, and runs the first it finds.
export const NODE_SHIM = (node, roots, home = homedir()) => `#!/bin/sh
seen=0; skip=0; test=0
find_in_roots() {
  [ -e "$1" ] && return 0
  [ "$(pwd -P)" = ${shq(homeOf(home))} ] || return 1
  for d in ${roots.map(r => `'${r.replace(/'/g, `'\\''`)}'`).join(' ')}; do
    if [ -e "$d/$1" ]; then found="$d/$1"; return 0; fi
  done
  return 1
}
for a in "$@"; do shift
  found="$a"
  if [ $seen = 0 ]; then
    if [ $skip = 1 ]; then skip=0
    else case "$a" in
      -e|-p|--eval|--print|-i|--interactive) seen=1 ;;
      --test) test=1 ;;
      -r|--require|--import|--loader|--experimental-loader|--test-name-pattern|--test-skip-pattern|--test-reporter|--test-reporter-destination|--test-concurrency|--test-timeout) skip=1 ;;
      -*) ;;
      /*|~*) seen=1 ;;
      *) [ $test = 0 ] && seen=1
         find_in_roots "$a" ;;
    esac; fi
  fi
  set -- "$@" "$found"
done
exec '${node.replace(/'/g, `'\\''`)}' "$@"
`;
// `checkouts`: the configured repository folders (adapters.repos.<name>.path): only the one that is the engine's is tried after the engine's own folders.
// The folder is named by a hash of its files, so every process with the same shims reuses one folder: none is made per process, and a killed
// process leaves nothing new. Each file is written beside its place and renamed into it, so a process that reads while another writes sees a whole file.
export function ownCommandDir(checkouts = []) {
  const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
  const files = {};
  for (const name of NAMES) files[name] = `#!/bin/sh\nexec ${q(process.execPath)} ${q(OWN_BIN)} "$@"\n`;
  // The Mac's tar is bsdtar, which refuses the GNU option --wildcards (it matches patterns as wildcards already): the shim drops it there.
  files.tar = TAR_SHIM;
  files.node = NODE_SHIM(process.execPath, [...engineCheckouts(), ...engineConfigured(checkouts)]);
  files.git = GIT_SHIM([...engineCheckouts(), ...engineConfigured(checkouts)]);
  const dir = join(tmpdir(), `of-own-${createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 16)}`);
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const at = join(dir, name);
    if (existsSync(at) && readFileSync(at, 'utf8') === text) continue;
    const part = `${at}.${process.pid}.part`;
    writeFileSync(part, text, { mode: 0o755 });
    renameSync(part, at);
  }
  return dir;
}

// The shim only sees a `tar` found on the PATH: a command that calls /usr/bin/tar, bsdtar or tar through env or xargs by another route still hits
// bsdtar's refusal. On a Mac the option is dropped from the command text itself too (bsdtar matches patterns as wildcards already).
// Only the option and the blanks before it go: every other run of blanks stays, as the indent of a script piped into an interpreter is code.
export const dropGnuTarOptions = (command, platform = process.platform) => platform === 'darwin' ? command.replace(/(?<=\S)[ \t]+--(?:no-)?wildcards(?=\s|$)|(?<=^[ \t]*)--(?:no-)?wildcards(?=\s|$)/gm, '') : command;

// A command kept in a tracker body can come back with markdown escapes on its brackets (`k\[1\]`). Only a script that then fails with a
// Python syntax error is run again without them, so a command that really holds `\[` (a grep pattern) is read as written.
export const unescapeMarkdown = command => command.replace(/\\([[\]])/g, '$1');
// A number command that runs a search or a test (grep, test, [ ]) and exits 1 with nothing printed found nothing: that is a zero, not a fault.
const ENDS_IN_SEARCH = /(?:^|[|;&(]\s*|\s)(?:e?grep|rg|test|\[)\s/;
const SCRIPT_SYNTAX = /(?:SyntaxError|IndentationError)/;
// A script piped in by heredoc can come back with its block bodies flush with their header (the tracker drops indents). Python names the header's
// line (line 1 is the first line after the heredoc opener) and the body line that failed: that one body line gets four spaces, once per failure.
export function indentLostBody(command, err) {
  const m = /expected an indented block after [^\n]*? on line (\d+)/.exec(String(err));
  const lines = command.split('\n'), open = lines.findIndex(l => /<<-?\s*['"]?\w+['"]?/.test(l));
  const at = m && open >= 0 ? open + Number(m[1]) + 1 : -1;
  if (at < 0 || at >= lines.length) return null;
  lines[at] = `    ${lines[at]}`;
  return lines.join('\n');
}

let detailN = 0;
const DETAIL_MAX = 100;
function keepDetail(file, sink) {
  if (!file) return;
  try { const d = JSON.parse(readFileSync(file, 'utf8')); if (Array.isArray(d)) sink.detail = d.slice(0, DETAIL_MAX); } catch {}
  try { unlinkSync(file); } catch {}
}

export const defaultContext = (extra = {}) => ({
  gh: path => processKernel().gh(['api', path], { timeout: CODE_TIMEOUT, own: asksWho(path) }),
  fetch: url => http({ call: 'proof-read', target: new URL(url).host, timeout: CODE_TIMEOUT }, url),
  read: path => readFile(path.startsWith('~/') ? homedir() + path.slice(1) : path, 'utf8'),
  // `grep -c` and `test` print their answer and exit 1 for "none": exit 1 with output and no error text is that answer, not a fault.
  // sink: where a command may leave the detail behind its number. It reads the file named by OF_CHECKIN_DETAIL and writes JSON there;
  // the check-in keeps it as `detail` (stdout stays the one number). `slots check --here-only` writes the counted runs so.
  shell: (command, sink) => {
    const file = sink ? join(tmpdir(), `of-detail-${process.pid}-${++detailN}-${Date.now()}.json`) : null;
    const run = c => runTree('/bin/sh', ['-c', dropGnuTarOptions(c)], { cwd: homedir(), timeout: extra.commandTimeout ?? COMMAND_TIMEOUT, env: { ...(file ? { OF_CHECKIN_DETAIL: file } : {}), PATH: `${ownCommandDir(extra.checkouts)}${delimiter}${process.env.PATH ?? ''}` } });
    // A script that fails with a syntax error is run again after each repair that applies, up to five times: the brackets first, then one lost indent.
    const again = (c, e, n = 0) => {
      const next = SCRIPT_SYNTAX.test(String(e?.err ?? '')) && n < 5 ? (unescapeMarkdown(c) !== c ? unescapeMarkdown(c) : indentLostBody(c, e.err)) : null;
      return next ? run(next).catch(e2 => again(next, e2, n + 1)) : Promise.reject(e);
    };
    return run(command).catch(e => again(command, e)).then(out => { keepDetail(file, sink); return out; }, e => { keepDetail(file, sink); throw e; })
    .catch(e => { if (e?.code === 1 && String(e.out ?? '').trim() && !String(e.err ?? '').trim()) return e.out; throw e.code === 1 && !String(e.out ?? '').trim() && !String(e.err ?? '').trim() ? Object.assign(new Error('/bin/sh exited 1 with no output and no error text: the command found nothing, or failed without saying why'), { silentExit1: true }) : e; });
  },
  ...extra,
});

// The error text keeps only the last 500 characters of stderr, which drop the line that names a missing module: it leads the reason.
const moduleLine = e => { const m = /Cannot find module '[^'\n]*'/.exec(String(e?.err ?? '')); return m ? `${m[0]}; ` : ''; };

// Whether a source's text holds nothing at its selector: no text at all, a field or list that is not there (or empty), or no line the
// pattern matches. A command that exits 1 with nothing printed (a search that found nothing) is the same; readSource says so.
export function foundNothing(select, text) {
  const body = String(text ?? '');
  if (!body.trim()) return true;
  const [, kind, arg = ''] = /^(number|field|count|match)(?::([\s\S]*))?$/.exec(select ?? '') ?? [];
  if (kind === 'match') { try { const re = new RegExp(arg); return !body.split('\n').some(l => re.test(l)); } catch { return false; } }
  if (kind !== 'field' && kind !== 'count') return false;
  let json;
  try { json = JSON.parse(body); } catch { return false; }
  const v = (kind === 'field' ? arg.split('=')[0] : arg).trim().split('.').filter(Boolean).reduce((x, k) => (x == null ? undefined : x[k]), json);
  return v == null || v === '' || (Array.isArray(v) && !v.length);
}

// The check-in of one due proof by code: { value } when its source gave the number, else { unread: reason }. Never starts an agent.
// A proof with `items` also carries the named items of the same text (selectItems): one read of the source gives both.
// A wake read (`p.wake`: the first read after a ticket under the line merged, src/proof-schedule.mjs wakeDue) that finds nothing at
// its selector, or a source that says it is still measuring (SOURCE_PENDING), reads "not landed yet": an unread check-in with the
// pending cause (`source-pending`) and `notLanded`. The live case: a ticket's pull request merged, the field it adds had not landed
// in the source yet, and the read at once gave an unread or a 0 that filed a fix or reset an "N in a row" streak. A pending read
// counts for nothing: never a pass, never a miss, never a fix by itself, and it resets no streak (src/proof-typed.mjs countedOf);
// the proof's own clock reads the data afterwards. A nothing that meets the target (0 errors, when 0 is the goal) stays a value.
// Outside a wake read, nothing changes: a missing field is unread and an empty match is 0, as before.
export async function readByCode(p, ctx) {
  const { checkIn: c, nothing } = await readSource(p, ctx);
  if (!p.wake || !(c.code === 'source-pending' || (nothing && (c.unread === true || !meets(p.target, valueOf(p.target, c.value)))))) return c;
  const found = c.unread === true ? c.reason : `nothing at ${p.source.select ?? 'its selector'} (it read ${c.value})`;
  return { unread: true, code: 'source-pending', notLanded: true, reason: `${NOT_LANDED}the first read after a merge found ${found}; the proof's own clock reads it again` };
}

// One read of the source: its check-in, and whether the source held nothing at the selector (foundNothing).
async function readSource(p, ctx) {
  const s = p.source, reader = READERS[s?.type], no = checkIn => ({ checkIn, nothing: false });
  if (!reader) return no({ unread: true, code: 'no-reader', reason: `no code reader for a ${s?.type} source` });
  const select = s.select ?? (s.type === 'command' ? 'number' : null);
  const why = selectFault(s.type, select);
  if (why) return no({ unread: true, code: 'no-selector', reason: `the proof has no selector code can run: ${why}` });
  if (['file', 'command'].includes(s.type) && p.readOn !== ctx.machine) return no({ unread: true, code: 'other-machine', reason: `the source is read on ${p.readOn}, not on this machine (${ctx.machine})` });
  let text, silent = false;
  const sink = {};
  try { text = await reader(s, { ...ctx, sink }); } catch (e) { if (e?.silentExit1 && (/^(match|count)\b/.test(select) || (select === 'number' && ENDS_IN_SEARCH.test(s.command ?? '')))) { text = select === 'number' ? '0' : ''; silent = true; } else return no({ unread: true, ...(OPTION_REFUSED.test(`${e?.err ?? ''}${e?.message ?? ''}`) ? { code: 'option-unreleased' } : SOURCE_PENDING.test(String(e?.err ?? e?.message ?? '')) ? { code: 'source-pending' } : e?.code === 127 || /: not found|No such file or directory/.test(String(e?.err ?? '')) ? { code: 'script-missing' } : {}), reason: `the source could not be read: ${moduleLine(e)}${String(e?.message ?? e).slice(0, 300)}` }); }
  const nothing = silent || foundNothing(select, text);
  try { return { checkIn: { value: selectValue(select, text), method: s.type === 'command' ? s.command : `${s.type} ${select}`, ...(p.items ? selectItems(p.items, text) : {}), ...(sink.detail ? { detail: sink.detail } : {}) }, nothing }; } catch (e) { return { checkIn: { unread: true, reason: e.message }, nothing }; }
}
