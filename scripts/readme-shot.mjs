import { writeFileSync } from 'node:fs';
import { chromePath } from './chrome.mjs';
import { launchChrome, pageLink } from '../src/cdp-link.mjs';
const [,, out, waitMs] = process.argv;
const ch = launchChrome(chromePath(), ['--window-size=1440,900','--hide-scrollbars',`--user-data-dir=${process.cwd()}/prof`,'about:blank'], 9333);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
try {
await sleep(1500);
const ws = await pageLink(9333);
const send = (method, params) => ws.send(method, params);
await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: 'http://localhost:4321/?shot2' });
await sleep(2500);
await send('Runtime.evaluate', { expression: "document.querySelector('.try').click()" });
await sleep(4000);
await send('Runtime.evaluate', { expression: "[...document.querySelectorAll('button')].find(b=>/^Start/.test(b.textContent.trim()))?.click()" });
await sleep(Number(waitMs));
if (process.argv[4]) await send('Runtime.evaluate', { expression: "[...document.querySelectorAll('button')].find(b=>/Skip to the end/.test(b.textContent))?.click()" }), await sleep(2500);
const r = await send('Runtime.evaluate', { expression: "JSON.stringify((()=>{const b=document.querySelector('.win').getBoundingClientRect();return {x:b.x,y:b.y,w:b.width,h:b.height}})())", returnByValue: true });
const b = JSON.parse(r.result.value);
const s = await send('Page.captureScreenshot', { format: 'png', clip: { x: b.x, y: b.y, width: b.w, height: Math.min(b.h, 900 - b.y), scale: 1 } });
writeFileSync(out, Buffer.from(s.data, 'base64'));
ws.close();
} finally { ch.kill(); }
