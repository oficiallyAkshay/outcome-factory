// Headless, read-only: open a graph address, hover the card of <id>, shoot the viewport, then cut to the card and its open rows.
// Usage: node .proof/shot2.mjs <url> <id> <out.png>
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [url, id, out] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'of-shot2-')), port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--no-startup-window', `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--hide-scrollbars', '--window-size=1600,1200', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = c => { try { proc.kill('SIGKILL'); } catch {} setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(c); }, 500); };
setTimeout(() => { console.error('timed out'); done(2); }, 70000);
let target; for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.addEventListener('open', r, { once: true }));
let n = 0; const w = new Map(); ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const k = ++n; w.set(k, r); ws.send(JSON.stringify({ id: k, method, params })); });
const ev = async x => (await send('Runtime.evaluate', { returnByValue: true, expression: x })).result?.result?.value;
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1200, deviceScaleFactor: 2, mobile: false });
await send('Page.enable'); await send('Page.navigate', { url }); await sleep(12000);
const find = `[...document.querySelectorAll('.oc')].find(e => e.querySelector('.oc-id')?.textContent.trim() === ${JSON.stringify(id)})`;
await ev(`${find}.scrollIntoView({block:'center',inline:'center'})`); await sleep(1000);
const top = async () => ev(`(() => { const r = ${find}.getBoundingClientRect(); return [r.left, r.top]; })()`);
for (let i = 0; i < 6; i++) {
  const [cx, cy] = await top(); const dy = 160 - cy, dx = 500 - cx; if (Math.abs(dy) < 40 && Math.abs(dx) < 300) break;
  // an empty canvas point to start the pan (no card, note or pane under it)
  const pt = await ev(`(() => { for (let y = 1150; y > 300; y -= 37) for (let x = 60; x < 1540; x += 41) { const e = document.elementFromPoint(x, y); if (e && !e.closest('.oc, button, a, input, textarea, aside, header, nav, [class*=pane]') && e.closest('svg, canvas, [class*=graph], [class*=canvas]')) return [x, y]; } return null; })()`);
  if (!pt) { console.error('no empty point'); break; }
  const sx = pt[0], sy = Math.min(pt[1], 1190 - Math.max(0, Math.min(dy, 800)));
  const ex = Math.max(5, Math.min(1595, sx + Math.max(-700, Math.min(700, dx)))), ey = Math.max(5, Math.min(1195, sy + Math.max(-800, Math.min(800, dy))));
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 });
  for (let k = 1; k <= 12; k++) { await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + (ex - sx) * k / 12, y: sy + (ey - sy) * k / 12, button: 'left', buttons: 1 }); await sleep(30); }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ex, y: ey, button: 'left', buttons: 0, clickCount: 1 }); await sleep(600);
}
const head = await ev(`(() => { const r = ${find}.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: head.x + 20, y: head.y + 12 }); await sleep(1500);
const box = await ev(`(() => { const el = ${find}; const bs = [el, ...el.querySelectorAll('.oc-row')].filter(e => e.offsetParent !== null).map(e => e.getBoundingClientRect()).filter(b => b.width);
  const x0 = Math.min(...bs.map(b => b.left)), y0 = Math.min(...bs.map(b => b.top)), x1 = Math.max(...bs.map(b => b.right)), y1 = Math.max(...bs.map(b => b.bottom));
  return { x0, y0, x1, y1, rows: bs.length - 1 }; })()`);
console.log(JSON.stringify({ head, box }));
const clip = { x: Math.max(0, box.x0 - 12), y: Math.max(0, box.y0 - 12), width: Math.min(1600, box.x1 + 12) - Math.max(0, box.x0 - 12), height: Math.min(1200, box.y1 + 12) - Math.max(0, box.y0 - 12), scale: 1 };
const s = await send('Page.captureScreenshot', { format: 'png', clip });
writeFileSync(out, Buffer.from(s.result.data, 'base64')); console.log('wrote', out); done(0);
