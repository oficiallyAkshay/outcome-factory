// Headless, read-only: open a graph address, force :hover on the card of <id> (CDP, no mouse), cut the shot to the card and its open rows.
// Usage: node .proof/shot3.mjs <url> <id> <out.png>
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [url, id, out] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'of-shot3-')), port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--no-startup-window', `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--hide-scrollbars', '--window-size=1600,2400', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = c => { try { proc.kill('SIGKILL'); } catch {} setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(c); }, 500); };
setTimeout(() => { console.error('timed out'); done(2); }, 70000);
let target; for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.addEventListener('open', r, { once: true }));
let n = 0; const w = new Map(); ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const k = ++n; w.set(k, r); ws.send(JSON.stringify({ id: k, method, params })); });
const ev = async x => (await send('Runtime.evaluate', { returnByValue: true, expression: x })).result?.result?.value;
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 2400, deviceScaleFactor: 2, mobile: false });
await send('Page.enable'); await send('DOM.enable'); await send('CSS.enable'); await send('Page.navigate', { url }); await sleep(12000);
const find = `[...document.querySelectorAll('.oc')].find(e => e.querySelector('.oc-id')?.textContent.trim() === ${JSON.stringify(id)})`;
console.log('found', await ev(`(() => { const e = ${find}; if (!e) return false; e.setAttribute('data-proof-shot', '1'); e.scrollIntoView({ block: 'center', inline: 'center' }); return true; })()`));
// bring the card into view by moving the graph's own pan transform (this tab only)
console.log('moved', await ev(`(() => { const el = document.querySelector('[data-proof-shot]'); let wd = el.parentElement; while (wd && !wd.style.transform) wd = wd.parentElement; if (!wd) return 'no world';
  const r = el.getBoundingClientRect(); const m = wd.style.transform.match(/translate\\(([-\\d.]+)px,\\s*([-\\d.]+)px\\)\\s*(.*)/); if (!m) return wd.style.transform;
  wd.style.transform = 'translate(' + (+m[1] + 500 - r.left) + 'px,' + (+m[2] + 140 - r.top) + 'px) ' + m[3]; return wd.style.transform; })()`)); await sleep(600);
// hide whatever covers the card (the detail pane of the address), this tab only
console.log('hid', await ev(`(() => { const el = document.querySelector('[data-proof-shot]'); const r = el.getBoundingClientRect(); const hid = [];
  for (let y = r.top + 5; y < r.top + 600; y += 20) for (let x = r.left + 5; x < r.right; x += 40) { let e = document.elementFromPoint(x, y); if (!e || el.contains(e)) continue;
    while (e.parentElement && e.parentElement !== document.body && !e.parentElement.contains(el)) e = e.parentElement; if (!e.contains(el) && !e.querySelector('[data-proof-shot]') && getComputedStyle(e).position !== 'static' || e.tagName === 'ASIDE') { e.style.display = 'none'; hid.push(e.className || e.tagName); } }
  return hid; })()`)); await sleep(400);
const doc = await send('DOM.getDocument', { depth: 0 });
const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: '[data-proof-shot]' });
await send('CSS.forcePseudoState', { nodeId: q.result.nodeId, forcedPseudoClasses: ['hover'] }); await sleep(1200);
const box = await ev(`(() => { const el = document.querySelector('[data-proof-shot]'); const bs = [el, ...el.querySelectorAll('.oc-rows')].filter(e => e.offsetParent !== null).map(e => e.getBoundingClientRect()).filter(b => b.width);
  return { x0: Math.min(...bs.map(b => b.left)), y0: Math.min(...bs.map(b => b.top)), x1: Math.max(...bs.map(b => b.right)), y1: Math.max(...bs.map(b => b.bottom)), rows: el.querySelectorAll('.oc-row.tree').length, vis: [...el.querySelectorAll('.oc-row')].filter(r => r.offsetParent !== null).length }; })()`);
console.log(JSON.stringify(box));
const clip = { x: box.x0 - 12, y: box.y0 - 12, width: box.x1 - box.x0 + 24, height: box.y1 - box.y0 + 24, scale: 1 };
const s = await send('Page.captureScreenshot', { format: 'png', clip });
writeFileSync(out, Buffer.from(s.result.data, 'base64')); console.log('wrote', out); done(0);
