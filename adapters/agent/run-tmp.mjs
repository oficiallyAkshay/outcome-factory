// A temp folder for each agent run. Every agent child used to get the engine's own TMPDIR, so what a run or its tests left behind
// belonged to no one (a test's exit handler does not run when it is killed). Now the run makes one folder, TMPDIR and Claude Code's
// own scratch point inside it, and the folder goes when the run ends (finish), after its process group is gone. A run that waits or
// is resumed keeps it (the path comes from the run id alone). At an engine start the folders of runs that are no longer open go.
// The path is short: a socket path holds at most 104 characters on macOS.
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
export const removeRunTmp = (runId, root = tmpRoot()) => rmSync(runTmpPath(runId, root), { recursive: true, force: true });

// Removes the folders of runs that are not open. `openIds`: the ids of the open runs. Returns how many went.
export function sweepRunTmp(openIds, root = tmpRoot()) {
  if (!existsSync(root)) return 0;
  const keep = new Set([...openIds].map(nameOf));
  let n = 0;
  for (const name of readdirSync(root)) if (/^[0-9a-f]{8}$/.test(name) && !keep.has(name)) { rmSync(join(root, name), { recursive: true, force: true }); n++; }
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
// and a folder with the `mktemp` above first on PATH. `shims`: the engine's folder beside the gh shim.
export function runTmpVars({ dir, shims, env = process.env }) {
  mkdirSync(shims, { recursive: true });
  const file = join(shims, 'mktemp');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== MKTEMP) { // other runs use the file: it is replaced whole
    const part = `${file}.${process.pid}.part`;
    writeFileSync(part, MKTEMP); chmodSync(part, 0o755); renameSync(part, file);
  }
  const path = String(env.PATH ?? '').split(delimiter).filter(Boolean);
  return { TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir, OF_MKTEMP_DIR: shims, PATH: [shims, ...path.filter(p => p !== shims)].join(delimiter) };
}
