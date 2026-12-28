// The real browser of a page load (src/page-loads.mjs): a headless Chrome, started for one page and closed after it, driven over its
// debugging port with the WebSocket of Node. No package is needed. One load is given LOAD_MS in all.
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';
import { LOAD_MS } from './page-loads.mjs';
import { sleep } from './time.mjs';

export const findChrome = (configured, env = process.env) => configured || chromePath(env);

// A Chrome for `address`, as { title, playing, linkTitle }; throws when it cannot load it in time.
export function chromeLoad(chrome, { ms = LOAD_MS } = {}) {
  return async (address, spec) => {
    const dir = mkdtempSync(join(tmpdir(), 'of-page-chrome-'));
    const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--autoplay-policy=no-user-gesture-required', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const end = Date.now() + ms, left = () => Math.max(1, end - Date.now());
    let ws;
    try {
      const url = await new Promise((ok, no) => {
        let seen = '';
        const t = setTimeout(() => no(new Error('Chrome did not start')), left());
        child.once('error', e => { clearTimeout(t); no(e); });
        child.once('exit', () => { clearTimeout(t); no(new Error('Chrome ended at once')); });
        child.stderr.on('data', d => { seen += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen); if (m) { clearTimeout(t); ok(m[1]); } });
      });
      ws = new WebSocket(url);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('no debugging connection')); });
      let n = 0;
      const waits = new Map(), events = [];
      ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } else if (m.method) events.push(m); };
      const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
        const id = ++n, t = setTimeout(() => no(new Error(`${method} timed out`)), left());
        waits.set(id, m => { clearTimeout(t); m.error ? no(new Error(m.error.message)) : ok(m.result); });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const run = async expression => (await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)).result?.value;
      const opened = async (to, wanted) => { // navigate, then wait for the page's title (or for the end of the time)
        await send('Page.navigate', { url: to }, sessionId);
        for (;;) {
          const t = await run('document.readyState === "complete" ? document.title : null').catch(() => null);
          if (t !== null && t !== undefined && (t !== '' || Date.now() > end - 1000 || wanted === '')) return t;
          if (Date.now() > end) throw new Error('the page did not finish loading');
          await sleep(100);
        }
      };
      await send('Page.enable', {}, sessionId);
      const got = { title: await opened(address, spec?.title ?? ''), playing: false, linkTitle: null };
      if (spec?.video) {
        for (; !got.playing && Date.now() < end - 500;) { got.playing = !!(await run('(() => { const v = document.querySelector("video"); if (!v) return false; v.muted = true; v.play().catch(() => {}); return !v.paused && v.currentTime > 0; })()')); if (!got.playing) await sleep(200); }
      }
      if (spec?.link) {
        const to = await run(`(() => { const a = [...document.querySelectorAll("a[href]")].find(a => a.getAttribute("href").split(/[?#]/)[0] === ${JSON.stringify(spec.link.href)}); return a ? a.href : null; })()`);
        got.linkTitle = to ? await opened(to, spec.link.title ?? '') : null;
      }
      return got;
    } finally {
      try { ws?.close(); } catch { /* closed */ }
      child.kill('SIGKILL');
      await new Promise(r => { if (child.exitCode !== null || child.signalCode) r(); else child.once('exit', r); });
      // A helper of Chrome can hold the error pipe after the browser ended: close this end, so no pipe outlives the load.
      if (!child.stderr.closed) await new Promise(r => { child.stderr.once('close', r); child.stderr.destroy(); });
      // A helper process of Chrome may still write into the profile folder: a folder left in the temp area never fails a load.
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left for the system's temp clean-up */ }
    }
  };
}

// A picture of a live page in a headless Chrome: { bytes } of a PNG at the window size, or { error } (src/live-follow.mjs).
export function chromeShot(chrome, { ms = 60_000 } = {}) {
  return async (address, size) => {
    const m = /^(\d+)x(\d+)$/.exec(String(size ?? ''));
    if (!/^https?:\/\//.test(String(address ?? ''))) return { error: 'the page has no full address to open' };
    if (!m) return { error: 'the window size is not given as width x height' };
    const dir = mkdtempSync(join(tmpdir(), 'of-live-shot-')), file = join(dir, 'live.png');
    try {
      await new Promise((ok, no) => execFile(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', `--user-data-dir=${join(dir, 'p')}`, `--window-size=${m[1]},${m[2]}`, '--virtual-time-budget=5000', `--screenshot=${file}`, address], { timeout: ms }, e => (e ? no(e) : ok())));
      return { bytes: readFileSync(file), ref: null };
    } catch (e) { return { error: `Chrome could not picture the page: ${String(e?.message ?? e).split('\n')[0].slice(0, 160)}` }; }
    finally { rmSync(dir, { recursive: true, force: true }); }
  };
}
