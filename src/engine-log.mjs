// Where the engine's output may be written, and which of those files to read.
import { existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';

// The places, in order: beside the database, the service log, the desktop app's log.
export function engineLogPlaces(dbPath, serviceLog, home = homedir()) {
  return [join(dirname(dbPath), 'engine.log'), serviceLog, join(home, 'Library', 'Logs', 'Outcome Factory', 'engine.log')].filter(Boolean);
}

// The newest of those files that exists; null when none does.
export function newestEngineLog(places) {
  let best = null, bestTime = -1;
  for (const f of places) {
    if (!existsSync(f)) continue;
    let t = 0;
    try { t = statSync(f).mtimeMs; } catch { continue; }
    if (t > bestTime) { best = f; bestTime = t; }
  }
  return best;
}
