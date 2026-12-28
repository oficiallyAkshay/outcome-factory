// The browser half of the planted press: a headless Chrome opens the app at one of its three places and clicks Open page on the planted
// card, then waits for the app's end call. Chrome is the factory's own (scripts/chrome.mjs), never the owner's Chrome app. It is driven
// over the DevTools protocol with Node's own WebSocket.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep } from './time.mjs';
import { launchChrome, chromePort, pageLink } from './cdp-link.mjs';
import { chromePath } from '../scripts/chrome.mjs';

// Where each place is in the app (the app's own addresses), overridable in the config as `pagePress.places`.
export const PLACE_PATHS = { needs: '/#/needs', graph: '/#/graph', sheet: '/#/ticket/{ticket}' };

export async function driveBrowser({ place, ticket }, { appUrl, token, places = PLACE_PATHS, timeoutMs = 30_000, chrome = chromePath() } = {}) {
  if (!chrome) throw new Error('no Chrome for Testing on this machine');
  const dir = mkdtempSync(join(tmpdir(), 'of-press-chrome-'));
  const child = launchChrome(chrome, ['--no-sandbox', '--no-first-run', `--user-data-dir=${dir}`, 'about:blank']);
  try {
    const port = await chromePort(dir);
    if (!port) throw new Error('Chrome did not start');
    const link = await pageLink(port);
    const send = (method, params) => link.send(method, params);
    const url = `${appUrl}${String(places[place] ?? PLACE_PATHS[place]).replace('{ticket}', ticket)}`;
    await send('Page.navigate', { url });
    // The page's token meta is set by the engine, so the app is signed in; click the Open page control inside the planted card.
    const script = `(() => { const t = ${JSON.stringify(ticket)}; const b = [...document.querySelectorAll('[data-open-page]')].find(x => { for (let e = x; e; e = e.parentElement) if (e.textContent.includes(t) || e.getAttribute('data-ticket') === t) return true; return false; }); if (!b) return false; b.click(); return true; })()`;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
      const r = await send('Runtime.evaluate', { expression: script, returnByValue: true });
      if (r.result?.value === true) { link.close(); return; }
    }
    throw new Error(`no Open page control on the planted card at ${place}`);
  } finally { child.kill(); rmSync(dir, { recursive: true, force: true }); void token; }
}
