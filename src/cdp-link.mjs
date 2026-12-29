import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sleep } from './time.mjs';
// One DevTools connection kept open for as long as the worker's browser runs (Node's own WebSocket, no dependency).
// `cdpCommand` of src/signed-in-browser.mjs sends one command and closes; this one stays, keeps the answers by id, and follows new
// targets with Target.setDiscoverTargets, whose events carry each target's `openerId`. (A browser-level Target.setAutoAttach held open
// by the keeper stalls window.open in the opener's page on the Chrome tried, so the keeper follows by discovery and leaves auto-attach to the runs.)
export function openLink(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 10_000, commandMs = 15_000 } = {}) {
  return new Promise((ok, fail) => {
    const ws = new WebSocketImpl(wsUrl);
    const waiting = new Map(), listeners = new Map();
    let next = 0, up = false, onEnd;
    const closed = new Promise(r => { onEnd = r; });
    const timer = setTimeout(() => { fail(new Error('the browser did not answer')); try { ws.close(); } catch {} }, timeoutMs);
    const link = {
      closed,
      on(event, fn) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(fn); },
      send(method, params = {}, sessionId) {
        return new Promise((res, rej) => {
          const id = ++next;
          const t = setTimeout(() => { waiting.delete(id); rej(new Error(`${method} timed out`)); }, commandMs);
          waiting.set(id, { res: v => { clearTimeout(t); res(v); }, rej: e => { clearTimeout(t); rej(e); } });
          if (up === 'closed') { waiting.get(id).rej(new Error('connection closed')); waiting.delete(id); return; }
          try { ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); } catch (e) { waiting.delete(id); clearTimeout(t); rej(e); }
        });
      },
      follow: () => link.send('Target.setDiscoverTargets', { discover: true }),
      close() { try { ws.close(); } catch {} },
    };
    ws.onopen = () => { up = true; clearTimeout(timer); ok(link); };
    ws.onmessage = ev => {
      let m; try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id != null && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message || 'refused')) : w.res(m.result ?? {}); return; }
      for (const fn of listeners.get(m.method) ?? []) { try { fn(m.params ?? {}, m.sessionId); } catch {} }
    };
    const end = () => { clearTimeout(timer); for (const w of waiting.values()) w.rej(new Error('connection closed')); waiting.clear(); if (!up) fail(new Error('connection failed')); up = 'closed'; onEnd(); };
    ws.onclose = end; ws.onerror = () => {};
  });
}

// --- Launch and find a headless Chrome (the one place that passes the debugging-port flag) ----------------------------------

export const debugPortFlag = port => `--remote-debugging-port=${port}`;

// Starts `chrome` headless with `args` and the debugging port (0: the browser picks one). `opts` go to spawn.
export const launchChrome = (chrome, args, port = 0, opts = { stdio: 'ignore' }) => spawn(chrome, ['--headless=new', debugPortFlag(port), ...args], opts);

// The port a Chrome picked, read from its profile folder; 0 when it has none after `tries` looks.
export async function chromePort(dir, { tries = 100, waitMs = 100, stop = () => false } = {}) {
  for (let i = 0; i < tries; i++) {
    if (stop()) return 0;
    try { const n = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); if (n) return n; } catch { /* not yet */ }
    await sleep(waitMs);
  }
  return 0;
}

// A link to the first page of the Chrome on `port`.
export async function pageLink(port, opts = {}) {
  const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === 'page');
  if (!page) throw new Error('the browser has no page');
  return openLink(page.webSocketDebuggerUrl, opts);
}
