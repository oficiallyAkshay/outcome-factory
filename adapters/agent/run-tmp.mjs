// A temp folder for each agent run. Every agent child used to get the engine's own TMPDIR, so what a run or its tests left behind
// belonged to no one (a test's exit handler does not run when it is killed). Now the run makes one folder, TMPDIR and Claude Code's
// own scratch point inside it, and the folder goes when the run ends (finish), after its process group is gone. A run that waits or
// is resumed keeps it (the path comes from the run id alone). At an engine start the folders of runs that are no longer open go.
// The path is short: a socket path holds at most 104 characters on macOS.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { delimiter, join } from 'node:path';

const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
export const tmpRoot = (env = process.env) => env.OF_RUN_TMP_ROOT || join('/tmp', `of-${uid}`);
const nameOf = runId => createHash('sha256').update(String(runId)).digest('hex').slice(0, 8);
export const runTmpPath = (runId, root = tmpRoot()) => join(root, nameOf(runId));

export function makeRunTmp(runId, root = tmpRoot()) {
  const dir = runTmpPath(runId, root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
// Sets owner rwx on a folder and everything under it (a tool can leave a mode-000 subfolder that rmSync cannot enter).
function unlock(path) {
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (st.isSymbolicLink()) return;
  try { chmodSync(path, st.isDirectory() ? 0o700 : st.mode | 0o600); } catch { return; }
  if (!st.isDirectory()) return;
  try { for (const name of readdirSync(path)) unlock(join(path, name)); } catch { /* left for the remove to report */ }
}

// Removes one folder. A permission or not-empty failure sets owner rwx down the tree and removes again. Never throws:
// returns null when the folder is gone, else the error.
function removeTree(path) {
  const rm = () => rmSync(path, { recursive: true, force: true });
  try { rm(); return null; } catch (e) {
    if (!['EACCES', 'EPERM', 'ENOTEMPTY'].includes(e?.code)) return e;
  }
  unlock(path);
  try { rm(); return null; } catch (e) { return e; }
}

// Returns true when the run's folder is gone; a failure is logged and never thrown to the run-end path.
export function removeRunTmp(runId, root = tmpRoot(), log = console.error) {
  const path = runTmpPath(runId, root);
  const err = removeTree(path);
  if (err) log(`run temp folder ${path} not removed: ${err.message ?? err}`);
  return !err;
}

// Removes the folders of runs that are not open. `openIds`: the ids of the open runs. Returns how many went.
// A folder that cannot be removed is logged and skipped, and the sweep goes on.
export function sweepRunTmp(openIds, root = tmpRoot(), log = console.error) {
  if (!existsSync(root)) return 0;
  const keep = new Set([...openIds].map(nameOf));
  let n = 0;
  for (const name of readdirSync(root)) {
    if (!/^[0-9a-f]{8}$/.test(name) || keep.has(name)) continue;
    const path = join(root, name);
    const err = removeTree(path);
    if (err) log(`run temp folder ${path} not removed: ${err.message ?? err}`); else n++;
  }
  return n;
}

// `mktemp -d` on macOS does not read TMPDIR. This one does: with no template, or with -t, it makes the template inside $TMPDIR.
const MKTEMP = `#!/bin/sh
self=$(cd "$(dirname "$0")" && pwd)
real=
oldifs=$IFS; IFS=:
for d in $PATH; do
  [ -z "$d" ] && continue
  [ "$(cd "$d" 2>/dev/null && pwd)" = "$self" ] && continue
  if [ -x "$d/mktemp" ]; then real="$d/mktemp"; break; fi
done
IFS=$oldifs
[ -n "$real" ] || { echo "mktemp: none found" >&2; exit 127; }
base=\${TMPDIR:-/tmp}; base=\${base%/}
flags=; tpl=; skip=0; prefix=; pdir=
for a in "$@"; do
  if [ "$skip" = 1 ]; then prefix=$a; skip=0; continue; fi
  if [ "$skip" = 2 ]; then pdir=$a; skip=0; continue; fi
  case "$a" in
    -t) skip=1 ;;
    -p) skip=2 ;;
    --tmpdir|-p*|--tmpdir=*) flags="$flags $a" ;;
    -*) flags="$flags $a" ;;
    *) tpl=$a ;;
  esac
done
if [ -n "$pdir" ]; then [ -n "$tpl" ] || tpl=tmp.XXXXXXXX; case "$tpl" in /*) ;; *) tpl="\${pdir%/}/$tpl" ;; esac
elif [ -n "$prefix" ]; then tpl="$base/$prefix.XXXXXXXX"
elif [ -z "$tpl" ]; then tpl="$base/tmp.XXXXXXXX"
fi
exec "$real" $flags "$tpl"
`;

// The variables a run's child gets: its folder as TMPDIR (and Claude Code's CLAUDE_CODE_TMPDIR, checked in Claude Code 2.1.337),
// and a folder with the `mktemp` above first on PATH. `folder`: the engine's own folder of job tools.
export function runTmpVars({ dir, folder, env = process.env }) {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'mktemp');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== MKTEMP) { // other runs use the file: it is replaced whole
    const part = `${file}.${process.pid}.part`;
    writeFileSync(part, MKTEMP); chmodSync(part, 0o755); renameSync(part, file);
  }
  const path = String(env.PATH ?? '').split(delimiter).filter(Boolean);
  return { TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir, OF_MKTEMP_DIR: folder, PATH: [folder, ...path.filter(p => p !== folder)].join(delimiter) };
}
