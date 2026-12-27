// The real browser of an open of Home (src/home-opens.mjs): a headless Chrome of the factory's own (scripts/chrome.mjs), driven over the
// debugging port with the WebSocket of Node. It closes with the page.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, MINUTE } from './time.mjs';
import { chromeDrive } from './home-opens.mjs';

async function connect({ chrome, dir }) {
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${dir}`, '--remote-debugging-port=0', 'about:blank'], { stdio: 'ignore' });
  let ws;
  const stop = async () => {
    try { ws?.close(); } catch { /* closed */ }
    child.kill('SIGKILL');
    await new Promise(r => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
  };
  try {
    let port;
    for (let i = 0; i < 100 && !port; i++) { await sleep(100); try { port = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { /* not yet */ } }
    if (!port) throw new Error('Chrome did not start');
    const target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no debugging connection')); });
    let n = 0; const waits = new Map(), listen = {};
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.method) listen[m.method]?.(m.params); };
    const send = (method, params = {}) => new Promise((ok, no) => { const id = ++n, t = setTimeout(() => no(new Error(`${method} timed out`)), 15_000); waits.set(id, m => { clearTimeout(t); m.error ? no(new Error(m.error.message)) : ok(m.result); }); ws.send(JSON.stringify({ id, method, params })); });
    await send('Network.enable'); await send('Page.enable'); await send('Performance.enable');
    return {
      onRequest: f => { listen['Network.requestWillBeSent'] = f; },
      onBytes: f => { listen['Network.loadingFinished'] = p => f(p.encodedDataLength ?? 0); },
      open: url => send('Page.navigate', { url }),
      eval: async expression => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value,
      cpuMs: async () => { const m = (await send('Performance.getMetrics')).metrics.find(x => x.name === 'TaskDuration'); return (m?.value ?? 0) * 1000; },
      close: stop,
    };
  } catch (e) { await stop(); throw e; }
}

// The drive of one open: `figures` and `current` are the selectors of the figures Home draws and of the current change's.
export const homeDrive = ({ chrome, url, figures, current = figures, profile, engineCpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; }, minuteAt, minuteMs = MINUTE }) =>
  chromeDrive({ chrome, url, figures, current, profile, engineCpu, minuteAt, minuteMs, sleep, connect, mkdtemp: () => mkdtempSync(join(tmpdir(), 'of-home-')), rm: d => { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left for the system's temp clean-up */ } } });
