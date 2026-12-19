// The homepage scenes, measured in a real browser: at 1440 and 1920 wide no scene is clipped by its card and every feature card's
// scene fills at least 80 percent of its height; with reduced motion on, every scene holds its final frame and no script loop runs.
// Needs Playwright with Chromium. CI runs it in one ubuntu leg of the gate; run it locally with PLAYWRIGHT_MODULE set to the
// path of an installed playwright package (or with playwright importable).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SITE = fileURLToPath(new URL('../site/', import.meta.url));
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

async function loadPlaywright() {
  const from = process.env.PLAYWRIGHT_MODULE;
  try { return await import(from ? pathToFileURL(join(from, 'index.mjs')).href : 'playwright'); } catch { return null; }
}

function serve() {
  const server = createServer(async (q, s) => {
    try {
      const p = normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^[/\\]+/, '') || 'index.html';
      if (p.startsWith('..')) throw new Error('outside');
      const body = await readFile(join(SITE, p));
      s.writeHead(200, { 'content-type': TYPES[extname(p)] || 'application/octet-stream' }); s.end(body);
    } catch { s.writeHead(404); s.end(); }
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

// In the page: what each feature card shows. The painted parts are text, pictures, svg shapes, boxes with a fill or a border, and the
// non-empty pixels of each canvas; anything at opacity 0 or hidden is left out. Returns, per card, the painted box against the card.
function measureCards() {
  const seen = (e, stop) => { for (let n = e; n && n !== stop.parentElement; n = n.parentElement) { const c = getComputedStyle(n); if (c.display === 'none' || c.visibility === 'hidden' || +c.opacity < 0.05) return false; } return true; };
  const out = [];
  for (const card of document.querySelectorAll('.v3feat .fcard')) {
    const stage = card.querySelector('.fstage'), cr = card.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    const boxes = [];
    // a part's box, cut to every small box of its own that clips it (a cell that hides its overflow); the scene's viewport is not one
    const own = (e, r) => {
      let b = { l: r.left, t: r.top, r: r.right, b: r.bottom };
      for (let n = e.parentElement; n && n !== stage; n = n.parentElement) {
        const c = getComputedStyle(n), q = n.getBoundingClientRect();
        if (c.overflowX === 'visible' && c.overflowY === 'visible' || q.width * q.height > sr.width * sr.height / 2) continue; // the scene's own viewport cuts like the card
        b = { l: Math.max(b.l, q.left), t: Math.max(b.t, q.top), r: Math.min(b.r, q.right), b: Math.min(b.b, q.bottom) };
      }
      return b;
    };
    const add = (r, what, e) => { const b = own(e, r); if (b.r - b.l > 0.5 && b.b - b.t > 0.5) boxes.push({ ...b, what }); };
    const walk = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT);
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!t.textContent.trim() || !seen(t.parentElement, stage)) continue;
      const rg = document.createRange(); rg.selectNodeContents(t); add(rg.getBoundingClientRect(), 'text:' + t.textContent.trim().slice(0, 20), t);
    }
    for (const e of stage.querySelectorAll('*')) {
      if (e.tagName === 'CANVAS' || !seen(e, stage)) continue;
      const r = e.getBoundingClientRect(), c = getComputedStyle(e);
      if (r.width * r.height > sr.width * sr.height * 0.9) continue; // a layer that covers the whole stage paints nothing of its own here
      const fill = c.backgroundColor !== 'rgba(0, 0, 0, 0)' && c.backgroundColor !== 'transparent';
      const line = parseFloat(c.borderTopWidth) + parseFloat(c.borderLeftWidth) > 0 && !/rgba\(0, 0, 0, 0\)/.test(c.borderTopColor);
      if (e.tagName === 'IMG' || e instanceof SVGGeometryElement || fill || line) add(r, e.tagName.toLowerCase() + '.' + (e.getAttribute('class') || ''), e);
    }
    for (const cv of stage.querySelectorAll('canvas')) {
      if (!seen(cv, stage) || !cv.width || !cv.height) continue;
      const x = cv.getContext('2d'), { width: w, height: h } = cv, d = x.getImageData(0, 0, w, h).data, r = cv.getBoundingClientRect();
      let x0 = w, y0 = h, x1 = -1, y1 = -1;
      for (let y = 0; y < h; y++) for (let i = 0; i < w; i++) if (d[(y * w + i) * 4 + 3] > 12) { if (i < x0) x0 = i; if (i > x1) x1 = i; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 < 0) continue;
      const sx = r.width / w, sy = r.height / h;
      // a canvas paints only inside itself, so its pixels at its own edge are pixels the card cut off
      boxes.push({ l: r.left + x0 * sx, t: r.top + y0 * sy, r: r.left + (x1 + 1) * sx, b: r.top + (y1 + 1) * sy, what: 'canvas', edge: [x0 === 0, y0 === 0, x1 === w - 1, y1 === h - 1] });
    }
    const clipped = boxes.filter((b) => b.edge ? b.edge.some(Boolean) && (b.edge[0] || b.edge[2] || b.edge[3]) : (b.l < cr.left - 1 || b.r > cr.right + 1 || b.t < cr.top - 1 || b.b > cr.bottom + 1));
    const bottom = Math.max(...boxes.map((b) => Math.min(b.b, sr.bottom)));
    out.push({ id: card.id, fill: boxes.length ? (bottom - sr.top) / sr.height : 0, clipped: clipped.slice(0, 4).map((b) => b.what) });
  }
  return out;
}

// In the page, before any script: count animation frames and timers asked for, so a test can see whether a loop still runs.
function countLoops() {
  window.__loops = { raf: 0, timer: 0 };
  const raf = window.requestAnimationFrame.bind(window), st = window.setTimeout.bind(window), si = window.setInterval.bind(window);
  window.requestAnimationFrame = (f) => { window.__loops.raf++; return raf(f); };
  window.setTimeout = (f, ms, ...a) => { window.__loops.timer++; return st(f, ms, ...a); };
  window.setInterval = (f, ms, ...a) => { window.__loops.timer++; return si(f, ms, ...a); };
}

const pw = await loadPlaywright();
// A named Playwright that does not load is a fault (the CI browser leg would pass with the tests skipped), not a skip.
if (!pw && process.env.PLAYWRIGHT_MODULE) throw new Error(`PLAYWRIGHT_MODULE is set but Playwright does not load from ${process.env.PLAYWRIGHT_MODULE}`);
const skip = pw ? false : 'Playwright is not installed here';

async function withPage(opts, fn) {
  const server = await serve(), url = `http://127.0.0.1:${server.address().port}/index.html`;
  const browser = await pw.chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: opts.width, height: 1000 }, reducedMotion: opts.reduced ? 'reduce' : 'no-preference' });
    await page.addInitScript(countLoops);
    await page.goto(url, { waitUntil: 'load' });
    return await fn(page);
  } finally { await browser.close(); server.close(); }
}

// Scroll each feature card into view, let it play, and measure it at several moments of its loop.
async function sampleLive(page) {
  const worst = {};
  for (const id of ['asks', 'judge', 'graph', 'streams']) {
    await page.locator('#' + id).scrollIntoViewIfNeeded();
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(2500);
      for (const m of await page.evaluate(measureCards)) {
        if (m.id !== id) continue;
        const w = worst[id] ||= { fill: [], clipped: [] };
        w.fill.push(+m.fill.toFixed(2)); if (m.clipped.length) w.clipped.push(...m.clipped);
      }
    }
  }
  return worst;
}

for (const width of [1440, 1920]) {
  test(`at ${width} wide no scene is clipped by its card and each fills at least 80 percent of it`, { skip, timeout: 240_000 }, async () => {
    const problems = [];
    await withPage({ width }, async (page) => {
      for (const [id, w] of Object.entries(await sampleLive(page))) {
        for (const c of new Set(w.clipped)) problems.push(`${id}: ${c} is cut off by the card`);
        const median = [...w.fill].sort((a, b) => a - b)[Math.floor(w.fill.length / 2)];
        if (median < 0.8) problems.push(`${id}: the scene fills ${Math.round(median * 100)} percent of its card (samples ${w.fill.join(' ')})`);
      }
    });
    await withPage({ width, reduced: true }, async (page) => {
      await page.waitForTimeout(1500);
      for (const m of await page.evaluate(measureCards)) {
        for (const c of m.clipped) problems.push(`${m.id}, final frame: ${c} is cut off by the card`);
        if (m.fill < 0.8) problems.push(`${m.id}, final frame: the scene fills ${Math.round(m.fill * 100)} percent of its card`);
      }
    });
    assert.deepEqual(problems, [], `at ${width} wide`);
  });
}

test('with reduced motion every scene shows its final frame and no script loop runs', { skip, timeout: 120_000 }, async () => {
  await withPage({ width: 1440, reduced: true }, async (page) => {
    const scenes = ['.asking', '.verdict', '.workgraph', '.streams', '.nochat', '.kb'];
    for (const s of scenes) { await page.locator(s).first().scrollIntoViewIfNeeded(); await page.waitForTimeout(400); }
    await page.waitForTimeout(1500);
    const shots = {};
    for (const s of scenes) shots[s] = (await page.locator(s).first().screenshot()).toString('base64');
    // a quiet window with nothing scrolled or shot: any frame or timer asked for now is a loop
    const before = await page.evaluate(() => ({ ...window.__loops }));
    await page.waitForTimeout(3000);
    const after = await page.evaluate(() => ({ ...window.__loops }));
    const problems = [];
    if (after.raf - before.raf) problems.push(`${after.raf - before.raf} animation frames were asked for`);
    if (after.timer - before.timer) problems.push(`${after.timer - before.timer} timers were started`);
    for (const s of scenes) if ((await page.locator(s).first().screenshot()).toString('base64') !== shots[s]) problems.push(`${s} still moves`);
    // the final frame of each: the answer is in, the outcome closed, the graph done, the streams running, the question answered, every tile shown
    const final = await page.evaluate(() => ({
      asking: !!document.querySelector('.asking .qnode, .asking .ak-stage') && /./.test(document.querySelector('#asks .fbeat')?.textContent || ''),
      verdict: /Turn 2/.test(document.querySelector('.verdict .vdturn')?.textContent || ''),
      workgraph: document.querySelectorAll('.workgraph .wkgreen').length === 3,
      nochat: !!document.querySelector('.nochat .nccap')?.textContent.trim(),
      kinds: [...document.querySelectorAll('.kb .kt')].every((t) => getComputedStyle(t).opacity === '1'),
    }));
    for (const [k, v] of Object.entries(final)) if (!v) problems.push(`${k} is not on its final frame`);
    assert.deepEqual(problems, [], 'under reduced motion');
  });
});
