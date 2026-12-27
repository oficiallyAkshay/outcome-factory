// The browser half of the planted press: a headless Chrome opens the app at one of its three places and clicks Open page on the planted
// card, then waits for the app's end call. Chrome is the factory's own (scripts/chrome.mjs), never the owner's Chrome app. It is driven
// over the DevTools protocol with Node's own WebSocket.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
// Where each place is in the app (the app's own addresses), overridable in the config as `pagePress.places`.
export const PLACE_PATHS = { needs: '/#/needs', graph: '/#/graph', sheet: '/#/ticket/{ticket}' };

export async function driveBrowser({ place, ticket }, { appUrl, token, places = PLACE_PATHS, timeoutMs = 30_000, chrome = chromePath() } = {}) {
  if (!chrome) throw new Error('no Chrome for Testing on this machine');
  const dir = mkdtempSync(join(tmpdir(), 'of-press-chrome-'));
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--no-first-run', `--user-data-dir=${dir}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* not yet */ } }
    if (!port) throw new Error('Chrome did not start');
    const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no DevTools connection')); });
    let id = 0; const waits = new Map();
    ws.onmessage = m => { const d = JSON.parse(m.data); waits.get(d.id)?.(d); };
    const send = (method, params = {}) => new Promise(ok => { const n = ++id; waits.set(n, ok); ws.send(JSON.stringify({ id: n, method, params })); });
    const url = `${appUrl}${String(places[place] ?? PLACE_PATHS[place]).replace('{ticket}', ticket)}`;
    await send('Page.navigate', { url });
    // The page's token meta is set by the engine, so the app is signed in; click the Open page control inside the planted card.
    const script = `(() => { const t = ${JSON.stringify(ticket)}; const b = [...document.querySelectorAll('[data-open-page]')].find(x => { for (let e = x; e; e = e.parentElement) if (e.textContent.includes(t) || e.getAttribute('data-ticket') === t) return true; return false; }); if (!b) return false; b.click(); return true; })()`;
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(500)) {
      const r = await send('Runtime.evaluate', { expression: script, returnByValue: true });
      if (r.result?.result?.value === true) { ws.close(); return; }
    }
    throw new Error(`no Open page control on the planted card at ${place}`);
  } finally { child.kill(); rmSync(dir, { recursive: true, force: true }); void token; }
}
