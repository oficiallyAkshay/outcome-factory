// The Chrome the factory's scripts drive: CHROME, else Chrome for Testing, else a Chrome or Chromium on the PATH.
// Never the Google Chrome app in /Applications: macOS takes a running copy of it for the owner's own, so opening Chrome lands in it.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

const APP = 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';

export function chromePath(env = process.env, { home = homedir(), exists = existsSync } = {}) {
  if (env.CHROME) return env.CHROME;
  const mac = [join(home, '.outcome-factory', 'browser', APP), join('/Applications', APP)].find(p => exists(p));
  if (mac) return mac;
  for (const dir of String(env.PATH ?? '').split(delimiter)) for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'])
    if (dir && exists(join(dir, name))) return join(dir, name);
  return null;
}
