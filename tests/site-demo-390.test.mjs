// At 390 pixels the homepage demo shows one pane (the canvas) and the picker text sits inside it, with no overlap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, extname } from 'node:path';
import { chromePath } from '../scripts/chrome.mjs';

const SITE = fileURLToPath(new URL('../site/', import.meta.url));
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml' };

async function measure(chrome, port, width) {
  const dir = mkdtempSync(join(tmpdir(), 'of-demo-390-'));
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-background-timer-throttling', '--remote-debugging-port=0', `--user-data-dir=${dir}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
  try {
    const url = await new Promise((ok, no) => {
      let seen = ''; const t = setTimeout(() => no(new Error('Chrome did not start')), 20000);
      child.stderr.on('data', d => { seen += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(seen); if (m) { clearTimeout(t); ok(m[1]); } });
    });
    const ws = new WebSocket(url);
    await new Promise(ok => { ws.onopen = ok; });
    let n = 0; const waits = new Map();
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && waits.has(m.id)) { waits.get(m.id)(m); waits.delete(m.id); } };
    const send = (method, params = {}, sessionId) => new Promise((ok, no) => {
      const id = ++n; waits.set(id, m => (m.error ? no(new Error(m.error.message)) : ok(m.result)));
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false }, sessionId);
    // A tab that Chrome takes for a background one stops its animation frames, so the demo never plays: bring it to the front.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await send('Page.bringToFront', {}, sessionId);
    // A machine set to reduce motion shows the finished plan with no panel: the visitor this test stands for has motion on.
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, sessionId);
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` }, sessionId);
    const expr = `new Promise(ok => { const t0 = Date.now(); const go = () => { if (!document.querySelector('#story .appui-canvas') || !document.querySelector('#story .lpanel') || !document.querySelector('#story .pick h2')) { if (Date.now() - t0 < 30000) return setTimeout(go, 200); } setTimeout(look, 1000); };
    const look = () => {
      const vis = e => e && getComputedStyle(e).display !== 'none';
      const story = document.querySelector('#story');
      const canvas = story.querySelector('.appui-canvas'), panel = story.querySelector('.lpanel');
      const win = story.querySelector('.win').getBoundingClientRect();
      const c = canvas.getBoundingClientRect();
      const text = [...story.querySelectorAll('.pick h2, .pick .ph, .pick .psub, .pick *')].filter(e => e.children.length === 0 && e.textContent.trim());
      const out = text.filter(e => { const r = e.getBoundingClientRect(); return r.right > win.right + 1 || r.left < win.left - 1; }).length;
      const leaves = [...story.querySelectorAll('.win *')].filter(e => e.children.length === 0 && e.textContent.trim() && vis(e) && getComputedStyle(e).visibility !== 'hidden');
      const strays = leaves.filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > win.right + 1 || r.left < win.left - 1 || r.bottom > win.bottom + 1); }).map(e => e.textContent.trim().slice(0, 30));
      const top = (e, x, y) => { const hit = document.elementFromPoint(x, y); return !!hit && (hit === e || e.contains(hit)); };
      // A leaf with pointer-events none (the board's read-only cards) is never the answer of elementFromPoint, so it cannot be probed this way.
      const shown = [...story.querySelectorAll('.win *, .pick *')].filter(e => e.children.length === 0 && e.textContent.trim() && vis(e) && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).pointerEvents !== 'none');
      const covered = shown.filter(e => { const r = e.getBoundingClientRect(); if (!r.width || !r.height) return false; const y = r.top + r.height / 2; if (y < 0 || y > innerHeight || r.right < 0 || r.left > innerWidth) return false; const xs = [Math.max(r.left, 0) + Math.min(20, r.width / 2), r.left + r.width / 2].filter(x => x >= 0 && x <= innerWidth); return xs.some(x => !top(e, x, y)); }).map(e => e.textContent.trim().slice(0, 30));
      const comp = story.querySelector('.composer'), nw = story.querySelector('.composer .nw');
      const start = story.querySelector('.composer .btn, .composer button:not([disabled])');
      let composer = null;
      if (comp && nw && start && getComputedStyle(comp).opacity !== '0') {
        const cr = comp.getBoundingClientRect(), nr = nw.getBoundingClientRect(), sr = start.getBoundingClientRect();
        const inside = r => r.left >= win.left - 1 && r.right <= win.right + 1;
        const cl = [...comp.querySelectorAll('*')].filter(e => e.children.length === 0 && e.textContent.trim() && vis(e));
        start.scrollIntoView({ block: 'center', behavior: 'instant' }); const sr2 = start.getBoundingClientRect();
        const hit = document.elementFromPoint(sr2.left + sr2.width / 2, sr2.top + sr2.height / 2);
        composer = { width: Math.round(cr.width), nwInside: nr.width > 0 && inside(nr), textOutside: cl.filter(e => { const r = e.getBoundingClientRect(); return !inside(r); }).map(e => e.textContent.trim().slice(0, 30)), startIsTop: !!hit && (hit === start || start.contains(hit)) };
      }
      ok({ composer, strays, covered, panel: vis(panel), canvasWidth: Math.round(c.width), winWidth: Math.round(win.width), textOutside: out, pageOverflow: document.documentElement.scrollWidth > innerWidth + 20 });
    }; go(); })`;
    const run = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
    const picker = await run(expr);
    // The visitor picks the first story, then presses the demo's own Start.
    await run(`document.querySelector('#story .pcard').click()`);
    // The New outcome panel fades in on the demo's own clock: wait until it is shown, not for a fixed time.
    await run(`new Promise(ok => { const t0 = Date.now(); const w = () => { const c = document.querySelector('#story .composer'); if ((c && getComputedStyle(c).opacity === '1') || Date.now() - t0 > 20000) return setTimeout(ok, 300); setTimeout(w, 100); }; w(); })`);
    const board = await run(expr.replace('setTimeout(look, 1000)', 'look()'));
    await run(`document.querySelector('#story .composer .btn, #story .composer button:not([disabled])')?.click(); 0`);
    await run(`new Promise(ok => setTimeout(ok, 4000))`);
    const after = await run(expr.replace('setTimeout(look, 1000)', 'look()'));
    return { ...picker, board, after };
  } finally {
    // Chrome and its helper processes write to the profile folder until they exit: stop the whole group, then remove the folder.
    // A folder that stays is a temp-folder leftover, never a test failure.
    if (child.exitCode === null && child.signalCode === null) { const gone = new Promise(ok => child.once('exit', ok)); try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } await gone; }
    await new Promise(ok => setTimeout(ok, 500));
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); } catch { /* left in the temp folder */ }
  }
}

test('at 390 pixels the demo shows one pane: the side list is hidden, the canvas fills the window, no text leaves it', async t => {
  const chrome = chromePath(process.env);
  if (!chrome) return t.skip('no Chrome on this machine');
  const server = createServer(async (req, res) => {
    try { const p = join(SITE, decodeURIComponent(req.url.split('?')[0])); res.setHeader('content-type', TYPES[extname(p)] || 'application/octet-stream'); res.end(await readFile(p)); }
    catch { res.statusCode = 404; res.end(); }
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  try {
    const m = await measure(chrome, server.address().port, 390);
    assert.equal(m.panel, false, 'the side list is hidden');
    assert.ok(m.canvasWidth > m.winWidth * 0.9, `the canvas fills the window (${m.canvasWidth} of ${m.winWidth})`);
    assert.equal(m.textOutside, 0, 'no picker text leaves the window');
    const c = m.board.composer;
    assert.ok(c, 'the New outcome panel shows after a story is picked');
    assert.ok(c.width > m.winWidth * 0.8, `the panel has width inside the window (${c.width} of ${m.winWidth})`);
    assert.ok(c.nwInside, 'the goal grid sits inside the window');
    assert.deepEqual(c.textOutside, [], 'no panel text leaves the window');
    assert.ok(c.startIsTop, 'Start takes the tap: it is the element at its own centre');
    assert.deepEqual(m.board.strays, [], 'after a story is picked, nothing leaves the window');
    assert.deepEqual(m.after.strays, [], 'after the demo Start is pressed, nothing leaves the window');
    // One general check for all three states: no visible text of the window or the picker sits under another element.
    assert.deepEqual(m.covered, [], 'story list: no text is covered by another element');
    assert.deepEqual(m.board.covered, [], 'panel: no text is covered by another element');
    assert.deepEqual(m.after.covered, [], 'after Start: no text is covered by another element');
  } finally { server.close(); }
});
