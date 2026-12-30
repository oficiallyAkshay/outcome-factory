// A real Chrome for Testing and two local sites on two hosts (127.0.0.1 and localhost are two sites, so a move between them changes the page's process).
// For tests that must not run on a stand-in driver. chromeFor() is null where no Chrome is installed: the test then skips.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';

export function chromeFor() {
  const c = chromePath();
  if (c) return c;
  try {
    const root = join(homedir(), '.cache', 'puppeteer', 'chrome');
    for (const v of readdirSync(root)) for (const d of readdirSync(join(root, v))) {
      const p = join(root, v, d, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      if (existsSync(p)) return p;
    }
  } catch { /* none */ }
  return null;
}

export async function startChrome(chrome, port, extra = []) {
  const dir = mkdtempSync(join(tmpdir(), 'of-real-chrome-'));
  const child = spawn(chrome, ['--headless=new', '--no-startup-window', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--no-first-run', '--disable-gpu', ...extra], { stdio: 'ignore' });
  // A loaded runner can take longer than 10 seconds to start Chrome: wait up to 60, and fail here with the reason, never later with "fetch failed".
  let ready = false;
  for (let i = 0; i < 600 && !ready; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).ok; } catch { /* not yet */ }
    if (!ready) await new Promise(r => setTimeout(r, 100));
  }
  if (!ready) { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); throw new Error(`Chrome gave no debugging answer on port ${port} within 60 seconds`); }
  return { pid: child.pid, dir, http: `http://127.0.0.1:${port}`, stop: async () => { child.kill('SIGKILL'); await new Promise(r => setTimeout(r, 200)); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); } };
}

// Two sites: `app` (127.0.0.1) and `idp` (localhost). The app's page has a button to the idp; the idp's page has a button back with a cookie set.
export async function startSites() {
  let appPort, idpPort;
  const mk = html => createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'cross-origin-opener-policy': 'same-origin' }); res.end(html(req)); });
  const app = mk(req => req.url.startsWith('/home') ? '<body>hello APP-IN</body>' : `<body>Sign in <button onclick="location.href='http://localhost:${idpPort}/choose'">Sign in with Google</button></body>`);
  const idp = mk(() => `<body>Choose an account <button onclick="location.href='http://127.0.0.1:${appPort}/home'">Continue</button></body>`);
  await new Promise(ok => app.listen(0, '127.0.0.1', ok)); await new Promise(ok => idp.listen(0, '127.0.0.1', ok));
  appPort = app.address().port; idpPort = idp.address().port;
  return { appPort, idpPort, address: `http://127.0.0.1:${appPort}/`, close: () => { app.closeAllConnections?.(); idp.closeAllConnections?.(); app.close(); idp.close(); } };
}
