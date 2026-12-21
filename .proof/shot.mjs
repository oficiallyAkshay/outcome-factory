// Headless Chrome shot over the debugging protocol, read-only. Usage: node .proof/shot.mjs <url> <out.png> [selector] [waitMs]
// With a selector, the shot is cut to that element's box (with a small margin).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [url, out, sel, wait = '6000'] = process.argv.slice(2);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dir = mkdtempSync(join(tmpdir(), 'of-shot-'));
const port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn(CHROME, ['--headless=new', '--no-startup-window', `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`,
  '--hide-scrollbars', '--window-size=1500,1100', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = code => { try { proc.kill('SIGKILL'); } catch {} rmSync(dir, { recursive: true, force: true }); process.exit(code); };
setTimeout(() => { console.error('timed out'); done(2); }, 60000);
try {
  let target;
  for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(); } catch {} }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let id = 0; const wait4 = new Map();
  ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && wait4.has(m.id)) { wait4.get(m.id)(m); wait4.delete(m.id); } });
  const send = (method, params = {}) => new Promise(r => { const n = ++id; wait4.set(n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1100, deviceScaleFactor: 2, mobile: false });
  await send('Page.enable');
  await send('Page.navigate', { url });
  await sleep(Number(wait));
  let clip;
  if (sel) {
    // sel "card:<id>": the graph card of that outcome (open or done), hovered so a done card opens its lines.
    const find = sel.startsWith('card:') ? `[...document.querySelectorAll('.oc')].find(e => e.querySelector('.oc-id')?.textContent.trim() === ${JSON.stringify(sel.slice(5))})` : `document.querySelector(${JSON.stringify(sel)})`;
    const box = `(() => { const el = ${find}; if (!el) return null; const bs = [el, ...el.querySelectorAll('.oc-rows')].filter(e => e.offsetParent !== null).map(e => e.getBoundingClientRect()); const x0 = Math.min(...bs.map(b => b.left)), y0 = Math.min(...bs.map(b => b.top)), x1 = Math.max(...bs.map(b => b.right)), y1 = Math.max(...bs.map(b => b.bottom)); return { x: Math.max(0,x0-8), y: Math.max(0,y0-8), width: x1-x0+16, height: Math.min(y1-y0+16, 3000), scale: 1 }; })()`;
    await send('Runtime.evaluate', { expression: `(() => { const el = ${find}; el?.scrollIntoView({block:'center', inline:'center'}); })()` });
    await sleep(800);
    let r = await send('Runtime.evaluate', { returnByValue: true, expression: box });
    const b0 = r.result?.result?.value;
    if (b0) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b0.x + 30, y: b0.y + 20 }); await sleep(1500); r = await send('Runtime.evaluate', { returnByValue: true, expression: box }); }
    clip = r.result?.result?.value ?? undefined;
    if (!clip) console.error(`selector ${sel} not found: full page shot`);
    await sleep(500);
  }
  const s = await send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip, captureBeyondViewport: true } : {}) });
  writeFileSync(out, Buffer.from(s.result.data, 'base64'));
  console.log(`wrote ${out}`);
  done(0);
} catch (e) { console.error(String(e?.stack ?? e)); done(1); }
