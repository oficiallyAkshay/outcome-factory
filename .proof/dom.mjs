// Headless, read-only: what the live page shows (url hash, counts of card classes, sample ids). Usage: node .proof/dom.mjs <url>
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const [url] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'of-dom-')), port = 9300 + Math.floor(Math.random() * 500);
const proc = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', '--no-startup-window', `--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, '--window-size=1500,1100', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const done = c => { try { proc.kill('SIGKILL'); } catch {} try { rmSync(dir, { recursive: true, force: true }); } catch {} process.exit(c); };
setTimeout(() => done(2), 60000);
let target; for (let i = 0; i < 50 && !target; i++) { await sleep(200); try { target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(); } catch {} }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise(r => ws.addEventListener('open', r, { once: true }));
let n = 0; const w = new Map(); ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && w.has(m.id)) { w.get(m.id)(m); w.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const k = ++n; w.set(k, r); ws.send(JSON.stringify({ id: k, method, params })); });
await send('Page.enable'); await send('Page.navigate', { url }); await sleep(12000);
const r = await send('Runtime.evaluate', { returnByValue: true, expression: `({ href: location.href, oc: document.querySelectorAll('.oc').length, ids: [...document.querySelectorAll('.oc-id')].slice(0,30).map(e=>e.textContent.trim()), nav: [...document.querySelectorAll('nav a, [role=tab], button')].slice(0,40).map(e=>e.textContent.trim().slice(0,30)), body: document.body.innerText.slice(0,600) })` });
console.log(JSON.stringify(r.result?.result?.value ?? r, null, 1)); done(0);
