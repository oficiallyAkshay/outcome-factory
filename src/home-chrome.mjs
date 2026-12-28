// The real browser of an open of Home (src/home-opens.mjs): a headless Chrome of the factory's own (scripts/chrome.mjs), driven over the
// debugging port with the WebSocket of Node. It closes with the page.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchChrome, chromePort, pageLink } from './cdp-link.mjs';
import { sleep, MINUTE } from './time.mjs';
import { chromeDrive } from './home-opens.mjs';

async function connect({ chrome, dir }) {
  const child = launchChrome(chrome, ['--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${dir}`, 'about:blank']);
  let ws;
  const stop = async () => {
    try { ws?.close(); } catch { /* closed */ }
    child.kill('SIGKILL');
    await new Promise(r => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
  };
  try {
    const port = await chromePort(dir);
    if (!port) throw new Error('Chrome did not start');
    ws = await pageLink(port);
    const send = (method, params) => ws.send(method, params);
    const listen = (method, f) => ws.on(method, f);
    await send('Network.enable'); await send('Page.enable'); await send('Performance.enable');
    return {
      onRequest: f => listen('Network.requestWillBeSent', f),
      onBytes: f => listen('Network.loadingFinished', p => f(p.encodedDataLength ?? 0)),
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
