// How many browsers the jobs on one machine run at the same time. A slot limits jobs, not what a job starts: one job that opened a
// Chrome for each picture, 14 together, took a 12-core machine to a load of 160. So the CHROME a run gets is a small sh launcher:
// it takes one of a few places on this machine and then execs the real browser, which keeps the process id, the arguments, the open
// files (stdin, stdout, fd 3 and 4 for a debugging pipe), the signals and the exit code. sh, not node: a wait costs almost no memory.
// A place is a symbolic link <place>.<turn> whose text is "<process id> <its start time>". Making a link is atomic and never replaces
// one, so one start wins each turn. The newest turn of a place is its holder; when that process is gone (also after kill -9), the next
// start takes the turn after it. Nobody removes a holder's link, so no two starts can both clear a place and take it. Old turns are
// removed only when four newer ones exist.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpRoot } from './run-tmp.mjs';

export const BROWSER_PLACES = 3;
export const BROWSER_WAIT = 600; // seconds a start waits for a place; then the browser starts without one, so nothing waits for ever

const quoted = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

const launcher = ({ real, dir, places, wait }) => `#!/bin/sh
of_real=${quoted(real)}
of_dir=${quoted(dir)}
of_places=${places}
of_wait=${wait}

# The start time of process $1, "Z" for one that ended and was not collected, nothing when it cannot be read.
of_born() {
  if [ -r /proc/self/stat ]; then
    of_s=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
    set -- \${of_s##*)}
    case $1 in Z*) echo Z ;; *) echo "\${20}" ;; esac
  else
    set -- $(LC_ALL=C TZ=UTC0 ps -o state=,lstart= -p "$1" 2>/dev/null)
    [ $# -gt 1 ] || return 0
    case $1 in Z*) echo Z ;; *) shift; echo "$*" ;; esac
  fi
}

# The newest turn of place $1, in of_top (0: never taken).
of_newest() {
  of_top=0
  for of_f in "$of_dir/$1".*; do
    of_n=\${of_f##*.}
    case $of_n in ''|*[!0-9]*) continue ;; esac
    [ "$of_n" -gt "$of_top" ] && of_top=$of_n
  done
}

of_take() {
  of_i=0
  while [ "$of_i" -lt "$of_places" ]; do
    of_i=$((of_i + 1))
    of_newest "$of_i"
    if [ "$of_top" -gt 0 ]; then
      of_held=$(readlink "$of_dir/$of_i.$of_top")
      [ -n "$of_held" ] || continue
      # Held while the process lives and is the one that took the place, not a later one with the same id.
      if kill -0 "\${of_held%% *}" 2>/dev/null; then
        of_b=$(of_born "\${of_held%% *}")
        case $of_b in ''|"\${of_held#* }") continue ;; esac
      fi
    fi
    of_mine=$((of_top + 1))
    if ! ln -s "$$ $of_me" "$of_dir/$of_i.$of_mine" 2>/dev/null; then
      # Another start won this turn, or no link can be made here at all (a full disk, a folder that went away): then waiting is no use.
      of_newest "$of_i"
      [ "$of_top" -ge "$of_mine" ] && continue
      of_bad=1; return 1
    fi
    of_newest "$of_i"
    if [ "$of_top" -gt "$of_mine" ]; then rm -f "$of_dir/$of_i.$of_mine"; continue; fi
    for of_f in "$of_dir/$of_i".*; do
      of_n=\${of_f##*.}
      case $of_n in ''|*[!0-9]*) continue ;; esac
      [ "$of_n" -lt $((of_mine - 3)) ] && rm -f "$of_f"
    done
    return 0
  done
  return 1
}

of_bad=
of_me=$(of_born $$)
if [ -n "$of_me" ] && mkdir -p "$of_dir" 2>/dev/null && [ -w "$of_dir" ]; then
  of_end=$(($(date +%s) + of_wait))
  until of_take; do
    [ -z "$of_bad" ] || break
    if [ "$(date +%s)" -ge "$of_end" ]; then
      echo "browser: no free place in $of_wait seconds ($of_places browsers run on this machine), so this one starts without a place" >&2
      break
    fi
    sleep 1 </dev/null >/dev/null 2>&1 3>&- 4>&-
  done
else
  of_bad=1
fi
if [ -n "$of_bad" ]; then
  echo "browser: the places in $of_dir cannot be used, so this one starts without a place" >&2
fi
exec "$of_real" "$@"
`;

// The launcher file for the browser `real`, written into `folder` (the engine's own, beside the gh shim). One file for each text:
// two engines with other settings do not change each other's, and a run that uses the file never sees half of one.
export function browserTurn(real, { folder, dir = join(tmpRoot(), 'browsers'), places = BROWSER_PLACES, wait = BROWSER_WAIT }) {
  const text = launcher({ real, dir, places, wait });
  const file = join(folder, `chrome-${createHash('sha256').update(text).digest('hex').slice(0, 8)}`);
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return file;
  mkdirSync(folder, { recursive: true });
  const part = `${file}.${process.pid}.part`;
  writeFileSync(part, text); chmodSync(part, 0o755); renameSync(part, file);
  return file;
}

// The settings that name a browser: CHROME, and the one Puppeteer reads by itself.
const BROWSER_VARS = ['CHROME', 'PUPPETEER_EXECUTABLE_PATH'];

// The settings' variables with each browser named through the launcher. No browser in the settings: nothing changes. A launcher that cannot
// be written leaves the browser itself: a run without a limit is better than a run without a browser.
export function browserVars(vars, folder) {
  const out = { ...vars };
  for (const name of BROWSER_VARS) {
    if (!vars[name]) continue;
    try { out[name] = browserTurn(vars[name], { folder }); }
    catch (e) { console.error(`browser launcher not written, so ${name} stays the browser itself: ${e.message}`); }
  }
  return out;
}
